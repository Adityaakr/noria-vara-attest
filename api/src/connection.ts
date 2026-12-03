import { errorMessage, log } from './log.js';

/** What the connection needs from an RPC client: a way to close it. */
export interface Closeable {
  disconnect(): Promise<void>;
}

/** Chain connection health, as shown by GET /v1/status. */
export interface ChainHealth {
  connected: boolean;
  /** Last time the chain answered a probe. */
  last_ok_at: string | null;
  /** Set while the chain does not answer: when the first failed probe happened. */
  unhealthy_since: string | null;
  /** How many times the connection was rebuilt since the process started. */
  reconnects: number;
  /** `CHAIN_UNREACHABLE` while the chain does not answer; the cause is in the process log only. */
  last_error: string | null;
}

/** The only chain error text shown to API clients: causes can name the RPC endpoint. */
export const CHAIN_UNREACHABLE = 'chain node unreachable';

export interface ConnectionOptions {
  /** Time between health probes. */
  probeIntervalMs: number;
  /** A probe that takes longer than this counts as failed. */
  probeTimeoutMs: number;
  /**
   * How long the chain may stay unreachable before the connection is rebuilt. Longer than the
   * provider's own retry delay (2.5 s), so a short blip is left to the provider.
   */
  reconnectAfterMs: number;
  /** A new connection must be ready within this time, or the attempt counts as failed. */
  openTimeoutMs: number;
  /** Delay before the second rebuild attempt; doubles per failed attempt up to `backoffMaxMs`. */
  backoffMinMs: number;
  backoffMaxMs: number;
}

export const DEFAULT_CONNECTION_OPTIONS: ConnectionOptions = {
  probeIntervalMs: 5_000,
  probeTimeoutMs: 10_000,
  reconnectAfterMs: 30_000,
  openTimeoutMs: 20_000,
  backoffMinMs: 2_000,
  backoffMaxMs: 60_000,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rejects with `message` when `promise` has not settled within `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The chain node could not be reached (DNS failure, refused or closed socket, open timeout). */
export class ChainUnreachableError extends Error {}

/**
 * Calls `open` until it succeeds, waiting between attempts with capped backoff. Only a
 * ChainUnreachableError is retried; any other error goes to the caller.
 */
export async function openWithRetry<T>(
  open: () => Promise<T>,
  backoff: Pick<ConnectionOptions, 'backoffMinMs' | 'backoffMaxMs'> = DEFAULT_CONNECTION_OPTIONS,
): Promise<T> {
  let delay = backoff.backoffMinMs;
  for (;;) {
    try {
      return await open();
    } catch (err) {
      if (!(err instanceof ChainUnreachableError)) throw err;
      log.warn('chain connection failed; retrying', { error: describeError(err), retry_in_ms: delay });
      await sleep(delay);
      delay = Math.min(backoff.backoffMaxMs, delay * 2);
    }
  }
}

/**
 * Keeps one RPC client alive: probes it, and replaces it when the chain has not answered for
 * `reconnectAfterMs`.
 *
 * The polkadot WsProvider retries on its own only after its socket reports `close`. With Node's
 * built-in WebSocket, a reconnect attempt that fails (DNS error, refused connection) reports
 * `error` but never `close`, so the provider stays "not connected" forever even after the RPC is
 * back. Rebuilding the client does not depend on that.
 */
export class ChainConnection<A extends Closeable> {
  private current: A;
  private readonly opts: ConnectionOptions;
  private lastOkAt: number | null;
  private unhealthySince: number | null = null;
  private lastError: string | null = null;
  private reconnects = 0;
  private stopped = true;
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private readonly reconnectListeners: ((api: A) => void)[] = [];
  private readonly recoverListeners: (() => void)[] = [];

  private constructor(
    first: A,
    private readonly open: () => Promise<A>,
    private readonly probe: (api: A) => Promise<unknown>,
    opts: Partial<ConnectionOptions>,
  ) {
    this.current = first;
    this.opts = { ...DEFAULT_CONNECTION_OPTIONS, ...opts };
    this.lastOkAt = Date.now();
  }

  /** Opens the first client: one attempt, whose failure goes to the caller. */
  static async create<A extends Closeable>(
    open: () => Promise<A>,
    probe: (api: A) => Promise<unknown>,
    opts: Partial<ConnectionOptions> = {},
  ): Promise<ChainConnection<A>> {
    return new ChainConnection(await open(), open, probe, opts);
  }

  get api(): A {
    return this.current;
  }

  /** Called with the new client after each rebuild. */
  onReconnect(fn: (api: A) => void): void {
    this.reconnectListeners.push(fn);
  }

  /** Called when the chain answers again after an outage, whether or not the client was rebuilt. */
  onRecover(fn: () => void): void {
    this.recoverListeners.push(fn);
  }

  health(): ChainHealth {
    return {
      connected: this.unhealthySince === null,
      last_ok_at: this.lastOkAt === null ? null : new Date(this.lastOkAt).toISOString(),
      unhealthy_since: this.unhealthySince === null ? null : new Date(this.unhealthySince).toISOString(),
      reconnects: this.reconnects,
      last_error: this.unhealthySince === null ? null : CHAIN_UNREACHABLE,
    };
  }

  /** Starts the probe loop (idempotent). */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.loop = this.run();
  }

  /** Stops the probe loop and closes the client. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    // A probe or rebuild in progress is bounded by its own timeout; do not hold shutdown for it.
    await Promise.race([this.loop, sleep(1_000)]);
    await this.current.disconnect().catch(() => undefined);
  }

  private async run(): Promise<void> {
    let nextAttemptAt = 0;
    let delay = this.opts.backoffMinMs;
    while (!this.stopped) {
      const ok = await this.check();
      if (ok) {
        delay = this.opts.backoffMinMs;
        nextAttemptAt = 0;
      } else {
        const now = Date.now();
        const down = now - (this.unhealthySince ?? now);
        if (down >= this.opts.reconnectAfterMs && now >= nextAttemptAt && !this.stopped) {
          const rebuilt = await this.rebuild();
          nextAttemptAt = Date.now() + delay;
          delay = Math.min(this.opts.backoffMaxMs, delay * 2);
          if (rebuilt) continue; // probe the new client right away
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.opts.probeIntervalMs);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  /** Probes the current client and updates the health fields. */
  private async check(): Promise<boolean> {
    try {
      await withTimeout(this.probe(this.current), this.opts.probeTimeoutMs, 'chain probe timed out');
      const recovered = this.unhealthySince !== null;
      if (recovered) {
        log.info('chain connection healthy again', {
          down_ms: Date.now() - this.unhealthySince!,
          reconnects: this.reconnects,
        });
      }
      this.lastOkAt = Date.now();
      this.unhealthySince = null;
      this.lastError = null;
      if (recovered) notify(this.recoverListeners, undefined);
      return true;
    } catch (err) {
      this.lastError = describeError(err);
      if (this.unhealthySince === null) {
        this.unhealthySince = Date.now();
        log.warn('chain connection unhealthy', { error: this.lastError });
      }
      return false;
    }
  }

  /** Opens a new client and swaps it in; the old one is closed. False when the attempt failed. */
  private async rebuild(): Promise<boolean> {
    log.warn('rebuilding the chain connection', {
      unhealthy_for_ms: Date.now() - (this.unhealthySince ?? Date.now()),
      error: this.lastError,
    });
    let fresh: A;
    try {
      fresh = await this.open();
    } catch (err) {
      this.lastError = `reconnect failed: ${describeError(err)}`;
      log.warn('chain reconnect attempt failed', { error: describeError(err) });
      return false;
    }
    if (this.stopped) {
      await fresh.disconnect().catch(() => undefined);
      return false;
    }
    const old = this.current;
    this.current = fresh;
    this.reconnects += 1;
    log.info('chain connection rebuilt', { reconnects: this.reconnects });
    notify(this.reconnectListeners, fresh);
    void old.disconnect().catch(() => undefined);
    return true;
  }
}

function notify<T>(listeners: ((value: T) => void)[], value: T): void {
  for (const fn of listeners) {
    try {
      fn(value);
    } catch (err) {
      log.error('connection listener failed', { error: errorMessage(err) });
    }
  }
}

/** A readable message for what a WebSocket or RPC client rejected with (an ErrorEvent is not an Error). */
export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; error?: unknown; type?: unknown };
    if (e.error instanceof Error && e.error.message) return e.error.message;
    if (typeof e.message === 'string' && e.message) return e.message;
    if (typeof e.type === 'string') return `websocket ${e.type}`;
  }
  return String(err);
}
