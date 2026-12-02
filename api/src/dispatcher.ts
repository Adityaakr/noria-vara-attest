import { EventEmitter } from 'node:events';
import { SubmissionError, locateAnchorBlock, type SignerQueue, type VaraChain } from './chain.js';
import { unixSeconds } from './canonical.js';
import type { Config } from './config.js';
import type { EventRow, EventStore } from './db.js';
import { FundingExhaustedError, type Funding } from './funding.js';
import { errorMessage, log } from './log.js';

/** What the HTTP layer needs from the background dispatcher. */
export interface DispatcherLike {
  /** Wake the worker: new events are queued. */
  kick(): void;
  /**
   * Resolves when the event is finalized or failed, when a submission attempt fails,
   * or after `timeoutMs`, whichever comes first.
   */
  waitForOutcome(eventId: string, timeoutMs: number): Promise<void>;
}

type Signal = 'finalized' | 'failed' | 'attempt_failed' | 'exhausted' | 'confirmed';

/** Error codes stored on events (and used for API error responses). */
export const ErrorCodes = {
  chainSubmissionFailed: 'chain_submission_failed',
  voucherExhausted: 'voucher_exhausted',
  idempotencyConflict: 'idempotency_conflict',
  programRejected: 'program_rejected',
  signerUnauthorized: 'signer_unauthorized',
} as const;

class PermanentError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

class RetryableError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Moves queued events onto the chain.
 *
 * - Picks due events from Postgres (status `queued`), at most `MAX_INFLIGHT` at a time.
 * - Submits each through the signer's serialized queue (one nonce sequence per signer).
 * - Waits for the block, reads the program reply, and stores the chain references.
 * - Retries transient failures with exponential backoff; the program is idempotent, so a
 *   resubmission of an already anchored event only returns the original record.
 * - A separate loop marks events `finalized` once their block is finalized, and re-queues
 *   events whose block was dropped by a fork.
 * - While the chain connection is down, neither loop touches events: queued events keep their
 *   attempts for when the chain is back, however long the outage lasts.
 */
export class Dispatcher implements DispatcherLike {
  private readonly bus = new EventEmitter();
  private readonly inflight = new Set<string>();
  private wake: (() => void) | null = null;
  private stopped = false;
  private loops: Promise<void>[] = [];

  constructor(
    private readonly store: EventStore,
    private readonly chain: VaraChain,
    private readonly funding: Funding,
    private readonly sender: SignerQueue,
    private readonly config: Config,
  ) {
    this.bus.setMaxListeners(0);
  }

  start(): void {
    this.loops = [this.submitLoop(), this.finalityLoop()];
  }

  async stop(graceMs = 10_000): Promise<void> {
    this.stopped = true;
    this.wake?.();
    const deadline = Date.now() + graceMs;
    while (this.inflight.size > 0 && Date.now() < deadline) await sleep(200);
    await Promise.race([Promise.all(this.loops), sleep(1_000)]);
  }

  kick(): void {
    this.wake?.();
  }

  get inflightCount(): number {
    return this.inflight.size;
  }

  waitForOutcome(eventId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const onSignal = (signal: Signal) => {
        // Keep waiting for finality, and through retries the dispatcher makes on its own, until the
        // timeout. Funding exhaustion ends the wait so the caller gets 503 right away.
        if (signal === 'confirmed' || signal === 'attempt_failed') return;
        done();
      };
      const timer = setTimeout(() => done(), timeoutMs);
      const done = () => {
        clearTimeout(timer);
        this.bus.off(eventId, onSignal);
        resolve();
      };
      this.bus.on(eventId, onSignal);
    });
  }

  private signal(eventId: string, signal: Signal): void {
    this.bus.emit(eventId, signal);
  }

  private async submitLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        const free = this.config.maxInflight - this.inflight.size;
        if (free > 0 && this.chain.health().connected) {
          const rows = await this.store.claimDue(free);
          for (const row of rows) {
            this.inflight.add(row.event_id);
            void this.process(row).finally(() => {
              this.inflight.delete(row.event_id);
              this.wake?.();
            });
          }
        }
      } catch (err) {
        log.error('dispatcher loop error', { error: errorMessage(err) });
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        this.wake = () => {
          clearTimeout(timer);
          this.wake = null;
          resolve();
        };
      });
    }
  }

  private async process(row: EventRow): Promise<void> {
    // The gas budget prepare() counts for this message is released once it is in a block or failed.
    let budgeted: bigint | null = null;
    const settle = () => {
      if (budgeted !== null) this.funding.settle(budgeted);
      budgeted = null;
    };
    try {
      const payload = this.chain.encodeRecordTimeEvent(row.program_id, {
        idempotencyKey: row.idempotency_key,
        payloadHash: row.payload_hash,
        occurredAtUnix: unixSeconds(row.occurred_at.toISOString()),
        employeeIdHash: row.employee_id_hash,
        eventTypeCode: row.event_type_code,
      });
      // 2x the estimate on the first attempt, 4x on the second, 8x after that (unused gas is refunded).
      const gasMultiplier = 2n ** BigInt(Math.min(Math.max(row.attempts, 1), 3));
      const gasLimit = await this.chain
        .estimateGas(this.sender.address, row.program_id, payload, gasMultiplier)
        .catch((err) => {
          throw new RetryableError(ErrorCodes.chainSubmissionFailed, `gas estimation failed: ${errorMessage(err)}`);
        });
      const budget = this.funding.messageBudget(gasLimit);
      const voucherId = await this.funding.prepare(budget).catch((err) => {
        if (err instanceof FundingExhaustedError) {
          throw new RetryableError(ErrorCodes.voucherExhausted, err.message);
        }
        throw err;
      });
      budgeted = budget;
      const tx = this.chain.messageTx(row.program_id, payload, gasLimit, voucherId);

      let submitted;
      try {
        submitted = await this.sender.submit(tx);
      } catch (err) {
        if (err instanceof SubmissionError && err.insufficientFunds) {
          this.funding.invalidate();
          throw new RetryableError(ErrorCodes.voucherExhausted, err.message);
        }
        throw new RetryableError(ErrorCodes.chainSubmissionFailed, errorMessage(err));
      }
      await this.store.markSent(row.event_id, {
        extrinsicHash: submitted.txHash,
        signer: this.sender.address,
        voucherId,
      });

      const inclusion = await submitted.included
        .catch((err) => {
          throw new RetryableError(ErrorCodes.chainSubmissionFailed, errorMessage(err));
        })
        .finally(settle);
      if (inclusion.dispatchError || !inclusion.messageId) {
        if (inclusion.dispatchError && /voucher|balance|funds/i.test(inclusion.dispatchError)) {
          this.funding.invalidate();
          throw new RetryableError(ErrorCodes.voucherExhausted, `extrinsic failed: ${inclusion.dispatchError}`);
        }
        throw new RetryableError(
          ErrorCodes.chainSubmissionFailed,
          `extrinsic failed: ${inclusion.dispatchError ?? 'no MessageQueued event'}`,
        );
      }

      const reply = await this.chain.waitForReply(inclusion.messageId, inclusion.blockNumber).catch((err) => {
        throw new RetryableError(ErrorCodes.chainSubmissionFailed, errorMessage(err));
      });
      const decoded = this.chain.decodeRecordReply(row.program_id, reply);
      if (!decoded.ok) {
        if (!decoded.programError) {
          // Not a program decision (for example "ran out of gas"): the program state was rolled back,
          // so sending again is safe and records the event once.
          throw new RetryableError(ErrorCodes.chainSubmissionFailed, decoded.reason);
        }
        const kind = decoded.programError.kind;
        if (kind === 'hashMismatch') {
          throw new PermanentError(
            ErrorCodes.idempotencyConflict,
            `the program already holds this idempotency key with payload hash ${decoded.programError.existingPayloadHash}`,
          );
        }
        if (kind === 'unauthorized') {
          // Configuration problem (signer not registered as a writer); retry after ops fix it.
          throw new RetryableError(
            ErrorCodes.signerUnauthorized,
            `signer ${this.sender.address} is not a writer of program ${row.program_id}`,
          );
        }
        throw new PermanentError(ErrorCodes.programRejected, decoded.reason);
      }

      // The program reports Gear's block counter, not the block number: find the block it means.
      const gearBlockHeight = decoded.outcome.recorded_at_block;
      const anchor = await locateAnchorBlock(this.chain, reply.block, gearBlockHeight).catch((err) => {
        log.warn('could not look up the anchoring block', { event_id: row.event_id, error: errorMessage(err) });
        return null;
      });
      if (!anchor) {
        log.warn('anchoring block not found from the Gear block height; using the reply block', {
          event_id: row.event_id,
          gear_block_height: gearBlockHeight,
          reply_block: reply.block.number,
          already_recorded: decoded.outcome.already_recorded,
        });
      }

      await this.store.markConfirmed(row.event_id, {
        extrinsicHash: inclusion.extrinsicHash,
        blockNumber: inclusion.blockNumber,
        blockHash: inclusion.blockHash,
        messageId: inclusion.messageId,
        onchainSeq: decoded.outcome.seq,
        anchoredBlock: (anchor ?? reply.block).number,
        gearBlockHeight,
      });
      this.signal(row.event_id, 'confirmed');
    } catch (err) {
      await this.handleFailure(row, err);
    } finally {
      settle();
    }
  }

  private async handleFailure(row: EventRow, err: unknown): Promise<void> {
    const message = errorMessage(err);
    try {
      if (err instanceof PermanentError) {
        await this.store.markFailed(row.event_id, err.code, message);
        log.error('event failed', { event_id: row.event_id, code: err.code, error: message });
        this.signal(row.event_id, 'failed');
        return;
      }
      const code = err instanceof RetryableError ? err.code : ErrorCodes.chainSubmissionFailed;
      if (row.attempts >= this.config.maxAttempts) {
        await this.store.markFailed(row.event_id, code, `gave up after ${row.attempts} attempts: ${message}`);
        log.error('event failed after retries', { event_id: row.event_id, code, error: message });
        this.signal(row.event_id, 'failed');
        return;
      }
      const delay = Math.min(this.config.retryMaxMs, this.config.retryBaseMs * 2 ** Math.max(row.attempts - 1, 0));
      const jittered = Math.round(delay * (0.8 + Math.random() * 0.4));
      await this.store.markRetry(row.event_id, code, message, new Date(Date.now() + jittered));
      log.warn('event attempt failed; will retry', {
        event_id: row.event_id,
        attempt: row.attempts,
        retry_in_ms: jittered,
        code,
        error: message,
      });
      this.signal(row.event_id, code === ErrorCodes.voucherExhausted ? 'exhausted' : 'attempt_failed');
    } catch (storeErr) {
      log.error('could not record event failure', { event_id: row.event_id, error: errorMessage(storeErr) });
    }
  }

  private async finalityLoop(): Promise<void> {
    let lastFinalized = -1;
    while (!this.stopped) {
      if (!this.chain.health().connected) {
        await sleep(2_000); // the connection watchdog reports and repairs it
        continue;
      }
      try {
        const finalized = await this.chain.finalizedHead();
        if (finalized.number !== lastFinalized) {
          lastFinalized = finalized.number;
          await this.finalizeUpTo(finalized.number);
        }
      } catch (err) {
        log.error('finality loop error', { error: errorMessage(err) });
      }
      await sleep(2_000);
    }
  }

  private async finalizeUpTo(finalizedNumber: number): Promise<void> {
    const rows = await this.store.confirmedUpTo(finalizedNumber);
    const byBlock = new Map<number, EventRow[]>();
    for (const row of rows) {
      const list = byBlock.get(row.block_number!) ?? [];
      list.push(row);
      byBlock.set(row.block_number!, list);
    }
    for (const [blockNumber, blockRows] of byBlock) {
      const canonical = await this.chain.blockHashAt(blockNumber);
      const finalized = blockRows.filter((r) => r.block_hash === canonical).map((r) => r.event_id);
      const reorged = blockRows.filter((r) => r.block_hash !== canonical).map((r) => r.event_id);
      await this.store.markFinalized(finalized);
      finalized.forEach((id) => this.signal(id, 'finalized'));
      if (reorged.length > 0) {
        await this.store.requeueReorged(reorged);
        log.warn('events were in a non-finalized block; resubmitting', { block_number: blockNumber, events: reorged });
        this.kick();
      }
    }
  }
}
