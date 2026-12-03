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
  /** What the issuer always keeps (see issuerReserve()); only the balance above it pays for events. */
  issuer_reserve_vara: string;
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
 * Smallest budget for one RecordTimeEvent while it is in flight. A dev node measures about 0.24 VARA
 * actually spent per event; the budget is set higher so that local spend tracking errs on the safe side.
 */
const MIN_MESSAGE_COST = VARA / 2n;
/** Allowance for the transaction fee (about 0.15 VARA measured), on top of the gas the chain holds. */
const FEE_ALLOWANCE = VARA / 5n;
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
  /** Rises when the chain client is replaced; a check started before that no longer writes state. */
  private generation = 0;
  private readonly messageCost = MIN_MESSAGE_COST;
  /** Balance the chain keeps in every account (voucher and issuer alike); it cannot pay for gas. */
  private readonly existentialDeposit: bigint;
  /** Value the chain holds for each unit of gas limit until the unused part is refunded. */
  private readonly valuePerGas: bigint;
  /** Budget of messages handed out by prepare() that are not in a block yet. */
  private inflightBudget = 0n;
  /** Budget of messages that reached a block (or failed) since the last on-chain balance check. */
  private settledSinceCheck = 0n;
  /** Wakes prepare() calls waiting for in-flight messages to settle. */
  private settleWaiters: (() => void)[] = [];

  constructor(
    private readonly chain: VaraChain,
    private readonly config: Config,
    private readonly issuerQueue: SignerQueue,
    private readonly spender: KeyringPair,
  ) {
    this.existentialDeposit = chain.existentialDeposit();
    this.valuePerGas = chain.valuePerGas();
  }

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
   * What the chain holds for a message with this gas limit while it is in flight: the fee plus the
   * gas limit at the chain's value per gas, and never less than the minimal message budget.
   */
  messageBudget(gasLimit: bigint): bigint {
    const budget = FEE_ALLOWANCE + gasLimit * this.valuePerGas;
    return budget > this.messageCost ? budget : this.messageCost;
  }

  /**
   * Called before each submission with the message's messageBudget(). Returns the voucher id to use
   * (null in direct mode). Counts each message against the last known balance, so a burst of messages
   * triggers a check (and a voucher top-up) before the balance actually runs out, not 15 seconds
   * later. When the rest of the balance is held by messages still in flight, it waits for them
   * instead of sending a message that would fail in its block and still pay the transaction fee.
   * With nothing in flight and a balance that still cannot hold the budget after a fresh check, it
   * throws FundingExhaustedError for this message only.
   * Every successful call must be paired with one settle() call with the same budget.
   */
  async prepare(budget: bigint): Promise<string | null> {
    let rechecked = false;
    for (;;) {
      const age = Date.now() - this.checkedAt;
      if (age > REFRESH_INTERVAL_MS || this.exhausted) {
        await this.refresh();
      } else if (this.available() < this.config.voucherMinBalance && age > MIN_REFRESH_GAP_MS) {
        const refreshing = this.refresh();
        if (this.available() < budget * 8n) await refreshing;
      }
      if (this.exhausted) throw new FundingExhaustedError(this.lastError ?? 'gas funding exhausted');
      if (this.available() >= budget) break;
      if (this.inflightBudget === 0n) {
        if (!rechecked) {
          rechecked = true;
          await this.refresh();
          continue;
        }
        throw new FundingExhaustedError(
          `usable balance ${formatVara(this.available())} VARA cannot hold this message's ${formatVara(budget)} VARA gas budget`,
        );
      }
      await this.nextSettle();
    }
    this.inflightBudget += budget;
    return this.mode === 'voucher' ? this.voucherId : null;
  }

  /** Called once per prepare(), with its budget, when that message is in a block, failed, or was never sent. */
  settle(budget: bigint): void {
    this.inflightBudget -= budget;
    this.settledSinceCheck += budget;
    const waiters = this.settleWaiters;
    this.settleWaiters = [];
    for (const wake of waiters) wake();
  }

  /** Resolves on the next settle(), or after a second so balance checks keep running. */
  private nextSettle(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      this.settleWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Balance left for new messages: last checked usable balance minus the budget counted since then. */
  private available(): bigint {
    const balance = this.mode === 'voucher' ? this.voucherUsable() : this.spendable();
    return balance - this.inflightBudget - this.settledSinceCheck;
  }

  /** Voucher balance that can pay for messages: the existential deposit always stays behind. */
  private voucherUsable(): bigint {
    return (this.voucherBalance ?? 0n) - this.existentialDeposit;
  }

  /**
   * What the issuer always keeps: ISSUER_RESERVE_VARA, and never less than the existential deposit
   * plus one message budget, so the issuer can still pay the fee of its own voucher transactions.
   */
  private issuerReserve(): bigint {
    const floor = this.existentialDeposit + this.messageCost;
    return this.config.issuerReserve > floor ? this.config.issuerReserve : floor;
  }

  /** Forces a refresh on the next prepare() (for example after a fee payment failure). */
  invalidate(): void {
    this.checkedAt = 0;
  }

  /** Refreshes balances when the last check is older than `maxAgeMs` (used by GET /v1/status). */
  async refreshIfStale(maxAgeMs: number): Promise<void> {
    if (Date.now() - this.checkedAt > maxAgeMs) await this.refresh();
  }

  /**
   * Drops a check that is waiting on a chain client that was replaced: its requests may never be
   * answered. The next refresh() starts a new check on the current client.
   */
  dropInflight(): void {
    this.generation += 1;
    this.refreshing = null;
  }

  refresh(): Promise<void> {
    if (!this.refreshing) {
      const run: Promise<void> = this.doRefresh().finally(() => {
        if (this.refreshing === run) this.refreshing = null;
      });
      this.refreshing = run;
    }
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const counted = this.settledSinceCheck;
    const generation = this.generation;
    try {
      const currentBlock = await this.chain.bestNumber();
      const issuerBalance = await this.chain.freeBalance(this.issuerQueue.address);
      if (generation !== this.generation) return;
      this.currentBlock = currentBlock;
      this.issuerBalance = issuerBalance;
      if (this.mode === 'direct') {
        const spendable = this.spendable();
        this.exhausted = spendable < this.messageCost;
        this.lowBalance = spendable < this.config.voucherMinBalance;
        this.lastError = this.exhausted
          ? `issuer balance ${formatVara(this.issuerBalance)} VARA is below the ${formatVara(this.issuerReserve())} VARA reserve plus one message`
          : null;
      } else {
        await this.refreshVoucher(counted);
      }
      this.settledSinceCheck -= counted;
      this.checkedAt = Date.now();
      if (this.exhausted || this.lowBalance) log.warn('gas funding low', { ...this.status() });
    } catch (err) {
      if (generation !== this.generation) return;
      this.lastError = 'funding check failed (the cause is in the bridge log)';
      log.error('funding check failed', { error: errorMessage(err) });
      this.checkedAt = Date.now() - REFRESH_INTERVAL_MS + 3_000; // retry soon
    }
  }

  private spendable(): bigint {
    return (this.issuerBalance ?? 0n) - this.issuerReserve();
  }

  /** `counted`: budget of messages settled since the last check, some of which the balance may not show yet. */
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
            `${formatVara(this.config.voucherTargetBalance)} VARA plus the ${formatVara(this.issuerReserve())} VARA reserve`,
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
    // Errs on the early side: settled and in-flight messages may not be in the balance yet.
    if (this.voucherBalance - counted - this.inflightBudget < this.config.voucherMinBalance) {
      const topUp = this.config.voucherTargetBalance - this.voucherBalance;
      if (topUp <= 0n) {
        // Already at the target on chain; in-flight messages have not reached a block yet.
      } else if (this.spendable() >= topUp) {
        await this.topUp(topUp);
      } else if (this.spendable() > this.messageCost) {
        await this.topUp(this.spendable());
      }
    }

    this.lowBalance = this.voucherBalance < this.config.voucherMinBalance;
    if (this.voucherUsable() < this.messageCost) {
      this.markExhausted(
        `voucher balance ${formatVara(this.voucherBalance)} VARA cannot pay one more message on top of the ` +
          `${formatVara(this.existentialDeposit)} VARA existential deposit, and the issuer ` +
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
      issuer_reserve_vara: formatVara(this.issuerReserve()),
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
