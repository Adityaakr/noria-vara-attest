import type { KeyringPair } from '@polkadot/keyring/types';
import { accountHex, type SignerQueue, type VaraChain } from './chain.js';
import { formatVara, VARA, type Config } from './config.js';
import { errorMessage, log } from './log.js';

/** Raised when neither the voucher nor the issuer wallet can pay for another message. */
export class FundingExhaustedError extends Error {}

export interface FundingStatus {
  mode: 'voucher' | 'direct';
  issuer: string;
  spender: string;
  issuer_balance_vara: string | null;
  voucher_id: string | null;
  voucher_balance_vara: string | null;
  voucher_expires_at_block: number | null;
  current_block: number | null;
  exhausted: boolean;
  low_balance: boolean;
  last_error: string | null;
  checked_at: string | null;
}

/**
 * Budget for one RecordTimeEvent while it is in flight: the transaction fee plus the gas held until
 * the unused part is refunded. A dev node measures about 0.24 VARA actually spent per event; the
 * budget is set higher so that local spend tracking errs on the safe side.
 */
const MESSAGE_COST = VARA / 2n;
const REFRESH_INTERVAL_MS = 15_000;
/** Shortest gap between balance checks triggered by local spend tracking. */
const MIN_REFRESH_GAP_MS = 2_000;

/**
 * Keeps the gas payment working.
 *
 * Voucher mode: the issuer (project wallet) issues a voucher to the spender (service account),
 * scoped to the program. Before submissions it tops the voucher up when its balance falls below
 * the minimum, prolongs it before it expires, and issues a new one if it is gone.
 *
 * Direct mode: the issuer pays for messages itself; only its balance is watched.
 */
export class Funding {
  private voucherId: string | null = null;
  private voucherBalance: bigint | null = null;
  private voucherExpiry: number | null = null;
  private issuerBalance: bigint | null = null;
  private currentBlock: number | null = null;
  private exhausted = false;
  private lowBalance = false;
  private lastError: string | null = null;
  private checkedAt = 0;
  private refreshing: Promise<void> | null = null;
  private readonly messageCost = MESSAGE_COST;
  /** Budget counted for messages prepared since the last on-chain balance check. */
  private spentSinceCheck = 0n;

  constructor(
    private readonly chain: VaraChain,
    private readonly config: Config,
    private readonly issuerQueue: SignerQueue,
    private readonly spender: KeyringPair,
  ) {}

  get mode(): 'voucher' | 'direct' {
    return this.config.gasPaymentMode;
  }

  /**
   * Synchronous check used by the HTTP layer to answer 503 before storing anything. While funding is
   * exhausted, each call also starts a balance check (at most every 2 s), so the bridge notices a
   * refilled wallet on the next request.
   */
  canAccept(): boolean {
    if (this.exhausted && Date.now() - this.checkedAt > MIN_REFRESH_GAP_MS) void this.refresh();
    return !this.exhausted;
  }

  /**
   * Called before each submission. Returns the voucher id to use (null in direct mode).
   * Counts each message against the last known balance, so a burst of messages triggers a check
   * (and a voucher top-up) before the balance actually runs out, not 15 seconds later.
   */
  async prepare(): Promise<string | null> {
    const age = Date.now() - this.checkedAt;
    if (age > REFRESH_INTERVAL_MS || this.exhausted) {
      await this.refresh();
    } else if (this.available() < this.config.voucherMinBalance && age > MIN_REFRESH_GAP_MS) {
      const refreshing = this.refresh();
      if (this.available() < this.messageCost * 8n) await refreshing;
    }
    if (this.exhausted) throw new FundingExhaustedError(this.lastError ?? 'gas funding exhausted');
    this.spentSinceCheck += this.messageCost;
    return this.mode === 'voucher' ? this.voucherId : null;
  }

  /** Balance left for messages: last checked balance minus the budget counted since then. */
  private available(): bigint {
    const balance = this.mode === 'voucher' ? (this.voucherBalance ?? 0n) : this.spendable();
    return balance - this.spentSinceCheck;
  }

  /** Forces a refresh on the next prepare() (for example after a fee payment failure). */
  invalidate(): void {
    this.checkedAt = 0;
  }

  /** Refreshes balances when the last check is older than `maxAgeMs` (used by GET /v1/status). */
  async refreshIfStale(maxAgeMs: number): Promise<void> {
    if (Date.now() - this.checkedAt > maxAgeMs) await this.refresh();
  }

  refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const counted = this.spentSinceCheck;
    try {
      this.currentBlock = await this.chain.bestNumber();
      this.issuerBalance = await this.chain.freeBalance(this.issuerQueue.address);
      if (this.mode === 'direct') {
        const spendable = this.issuerBalance - this.config.issuerReserve;
        this.exhausted = spendable < this.messageCost;
        this.lowBalance = spendable < this.config.voucherMinBalance;
        this.lastError = this.exhausted
          ? `issuer balance ${formatVara(this.issuerBalance)} VARA is below the reserve plus one message`
          : null;
      } else {
        await this.refreshVoucher(counted);
      }
      this.spentSinceCheck -= counted;
      this.checkedAt = Date.now();
      if (this.exhausted || this.lowBalance) log.warn('gas funding low', { ...this.status() });
    } catch (err) {
      this.lastError = `funding check failed: ${errorMessage(err)}`;
      log.error('funding check failed', { error: errorMessage(err) });
      this.checkedAt = Date.now() - REFRESH_INTERVAL_MS + 3_000; // retry soon
    }
  }

  private spendable(): bigint {
    return (this.issuerBalance ?? 0n) - this.config.issuerReserve;
  }

  /** `counted`: budget of messages sent since the last check, some of which the balance may not show yet. */
  private async refreshVoucher(counted: bigint): Promise<void> {
    const now = this.currentBlock ?? (await this.chain.bestNumber());
    if (!this.voucherId) this.voucherId = await this.findVoucher(now);
    if (this.voucherId) {
      const vouchers = await this.chain.api.voucher.getAllForAccount(this.spender.address, this.config.programId);
      const details = vouchers[this.voucherId];
      if (!details || details.expiry <= now) {
        log.warn('voucher missing or expired; a new one will be issued', { voucher_id: this.voucherId });
        this.voucherId = null;
      } else {
        this.voucherExpiry = details.expiry;
      }
    }

    if (!this.voucherId) {
      if (this.spendable() < this.config.voucherTargetBalance) {
        this.markExhausted(
          `issuer balance ${formatVara(this.issuerBalance ?? 0n)} VARA cannot fund a new voucher of ` +
            `${formatVara(this.config.voucherTargetBalance)} VARA plus the ${formatVara(this.config.issuerReserve)} VARA reserve`,
        );
        return;
      }
      await this.issueVoucher();
      return;
    }

    this.voucherBalance = await this.chain.freeBalance(this.voucherId);
    const blocksLeft = (this.voucherExpiry ?? 0) - now;
    if (blocksLeft < this.config.voucherRenewBeforeBlocks) {
      await this.prolong(blocksLeft);
    }
    // Errs on the early side: messages counted since the last check may not be in the balance yet.
    if (this.voucherBalance - counted < this.config.voucherMinBalance) {
      const topUp = this.config.voucherTargetBalance - this.voucherBalance;
      if (this.spendable() >= topUp) {
        await this.topUp(topUp);
      } else if (this.spendable() > this.messageCost) {
        await this.topUp(this.spendable());
      }
    }

    this.lowBalance = this.voucherBalance < this.config.voucherMinBalance;
    if (this.voucherBalance < this.messageCost) {
      this.markExhausted(
        `voucher balance ${formatVara(this.voucherBalance)} VARA is below one message and the issuer ` +
          `(${formatVara(this.issuerBalance ?? 0n)} VARA) cannot top it up`,
      );
    } else {
      this.exhausted = false;
      this.lastError = this.lowBalance
        ? `voucher balance ${formatVara(this.voucherBalance)} VARA is below VOUCHER_MIN_BALANCE_VARA and the issuer cannot top it up`
        : null;
    }
  }

  private markExhausted(reason: string): void {
    this.exhausted = true;
    this.lowBalance = true;
    this.lastError = reason;
  }

  /** Finds a live voucher the issuer gave the spender for this program; revokes expired ones. */
  private async findVoucher(now: number): Promise<string | null> {
    const vouchers = await this.chain.api.voucher.getAllForAccount(this.spender.address, this.config.programId);
    const issuer = accountHex(this.issuerQueue.address).toLowerCase();
    let best: { id: string; expiry: number } | null = null;
    for (const [id, details] of Object.entries(vouchers)) {
      if (details.owner.toLowerCase() !== issuer) continue;
      if (details.expiry <= now) {
        this.revoke(id);
        continue;
      }
      if (!best || details.expiry > best.expiry) best = { id, expiry: details.expiry };
    }
    if (best) log.info('using existing voucher', { voucher_id: best.id, expires_at_block: best.expiry });
    return best?.id ?? null;
  }

  private async issueVoucher(): Promise<void> {
    const duration = Math.min(this.config.voucherDurationBlocks, this.chain.api.voucher.maxDuration);
    const { extrinsic } = await this.chain.api.voucher.issue(
      accountHex(this.spender.address) as `0x${string}`,
      this.config.voucherTargetBalance,
      duration,
      [this.config.programId],
      false,
    );
    const inclusion = await (await this.issuerQueue.submit(extrinsic)).included;
    if (inclusion.dispatchError) throw new Error(`voucher issue failed: ${inclusion.dispatchError}`);
    const events = await this.chain.api.query.system.events.at(inclusion.blockHash);
    const issued = events.find(
      ({ event, phase }) =>
        event.section === 'gearVoucher' &&
        event.method === 'VoucherIssued' &&
        phase.isApplyExtrinsic &&
        (event.data as unknown as { spender: { toHex(): string } }).spender.toHex() ===
          accountHex(this.spender.address),
    );
    if (!issued) throw new Error('VoucherIssued event not found');
    this.voucherId = (issued.event.data as unknown as { voucherId: { toHex(): string } }).voucherId.toHex();
    this.voucherBalance = this.config.voucherTargetBalance;
    this.voucherExpiry = inclusion.blockNumber + duration;
    this.exhausted = false;
    this.lowBalance = false;
    this.lastError = null;
    // The issue moved funds out of the issuer wallet. Best effort: the voucher exists either way.
    this.issuerBalance = await this.chain.freeBalance(this.issuerQueue.address).catch(() => this.issuerBalance);
    log.info('voucher issued', {
      voucher_id: this.voucherId,
      balance_vara: formatVara(this.config.voucherTargetBalance),
      expires_at_block: this.voucherExpiry,
    });
  }

  private async topUp(amount: bigint): Promise<void> {
    const tx = this.chain.api.voucher.update(this.spender.address, this.voucherId!, { balanceTopUp: amount });
    const inclusion = await (await this.issuerQueue.submit(tx)).included;
    if (inclusion.dispatchError) throw new Error(`voucher top-up failed: ${inclusion.dispatchError}`);
    this.voucherBalance = await this.chain.freeBalance(this.voucherId!);
    this.issuerBalance = await this.chain.freeBalance(this.issuerQueue.address);
    log.info('voucher topped up', {
      voucher_id: this.voucherId,
      added_vara: formatVara(amount),
      balance_vara: formatVara(this.voucherBalance),
    });
  }

  private async prolong(blocksLeft: number): Promise<void> {
    const max = this.chain.api.voucher.maxDuration;
    const by = Math.min(this.config.voucherDurationBlocks, max - Math.max(blocksLeft, 0));
    if (by <= 0) return;
    const tx = this.chain.api.voucher.update(this.spender.address, this.voucherId!, { prolongDuration: by });
    const inclusion = await (await this.issuerQueue.submit(tx)).included;
    if (inclusion.dispatchError) throw new Error(`voucher prolong failed: ${inclusion.dispatchError}`);
    this.voucherExpiry = (this.voucherExpiry ?? inclusion.blockNumber) + by;
    log.info('voucher prolonged', { voucher_id: this.voucherId, expires_at_block: this.voucherExpiry });
  }

  /** Best effort: return the unspent balance of an expired voucher to the issuer. */
  private revoke(voucherId: string): void {
    const tx = this.chain.api.voucher.revoke(this.spender.address, voucherId);
    this.issuerQueue
      .submit(tx)
      .then(({ included }) => included)
      .then(() => log.info('expired voucher revoked', { voucher_id: voucherId }))
      .catch((err) => log.warn('voucher revoke failed', { voucher_id: voucherId, error: errorMessage(err) }));
  }

  status(): FundingStatus {
    return {
      mode: this.mode,
      issuer: this.issuerQueue.address,
      spender: this.spender.address,
      issuer_balance_vara: this.issuerBalance === null ? null : formatVara(this.issuerBalance),
      voucher_id: this.mode === 'voucher' ? this.voucherId : null,
      voucher_balance_vara:
        this.mode === 'voucher' && this.voucherBalance !== null ? formatVara(this.voucherBalance) : null,
      voucher_expires_at_block: this.mode === 'voucher' ? this.voucherExpiry : null,
      current_block: this.currentBlock,
      exhausted: this.exhausted,
      low_balance: this.lowBalance,
      last_error: this.lastError,
      checked_at: this.checkedAt ? new Date(this.checkedAt).toISOString() : null,
    };
  }
}
