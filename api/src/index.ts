import { serve } from '@hono/node-server';
import pg from 'pg';
import { createApp, type Verifier } from './app.js';
import { SignerQueue, VaraChain, accountHex, keyringPair, parseIdl } from './chain.js';
import { ConfigError, loadConfig } from './config.js';
import { loadConsoleFiles } from './console.js';
import { CHAIN_UNREACHABLE, openWithRetry, type ChainHealth } from './connection.js';
import { EventStore, migrate } from './db.js';
import { Dispatcher } from './dispatcher.js';
import { Funding } from './funding.js';
import { errorMessage, log } from './log.js';
import { packagePath } from './paths.js';

/** Only one bridge process may sign for a wallet: two would reuse nonces. */
const SINGLETON_LOCK = 7342002;

async function main(): Promise<void> {
  const config = loadConfig();
  const idl = await parseIdl();
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
  pool.on('error', (err) => log.error('idle database connection failed', { error: errorMessage(err) }));
  const applied = await migrate(pool);
  if (applied.length) log.info('migrations applied', { applied });

  const lockClient = await pool.connect();
  lockClient.on('error', (err) => {
    log.error('database connection holding the singleton lock failed; exiting', { error: errorMessage(err) });
    process.exit(1);
  });
  const lock = await lockClient.query('SELECT pg_try_advisory_lock($1) AS ok', [SINGLETON_LOCK]);
  if (!lock.rows[0]?.ok) {
    throw new Error('another bridge instance already holds the database lock; run exactly one instance');
  }

  const store = new EventStore(pool);
  const startedAt = new Date().toISOString();
  /** Set once the bridge has its first Vara connection and passed the startup checks. */
  let bridge: {
    chain: VaraChain;
    dispatcher: Dispatcher;
    funding: Funding;
    fundingTimer: NodeJS.Timeout;
  } | null = null;
  const started = () => {
    if (!bridge) throw new Error('the bridge is still connecting to the Vara node');
    return bridge;
  };

  const verifier: Verifier = {
    async readRecord(programId, key) {
      const { chain } = started();
      const block = await chain.finalizedHead();
      return { record: await chain.getRecord(programId, key, block.hash), block };
    },
    async blockAt(n) {
      const { chain } = started();
      const hash = await chain.blockHashAt(n);
      const [stateRoot, gearBlockHeight] = await Promise.all([chain.stateRootOf(hash), chain.gearBlockHeightAt(hash)]);
      return { hash, state_root: stateRoot, gear_block_height: gearBlockHeight };
    },
  };

  const app = createApp({
    config,
    store,
    dispatcher: {
      kick: () => started().dispatcher.kick(),
      waitForOutcome: (eventId, timeoutMs) => started().dispatcher.waitForOutcome(eventId, timeoutMs),
    },
    funding: { canAccept: () => bridge?.funding.canAccept() ?? false },
    verifier,
    consoleFiles: loadConsoleFiles(packagePath('web')),
    ready: () => bridge !== null,
    statusInfo: async () => {
      if (!bridge) {
        const chain: ChainHealth = {
          connected: false,
          last_ok_at: null,
          unhealthy_since: startedAt,
          reconnects: 0,
          last_error: CHAIN_UNREACHABLE,
        };
        return { gas_payment_mode: config.gasPaymentMode, chain };
      }
      const { chain, funding, dispatcher } = bridge;
      const health = chain.health();
      if (!health.connected) {
        // Chain reads would only fail: report the outage and the last known funding. Its checked_at is
        // the time of the last check attempt; last_error and chain.connected mark it as stale.
        return {
          gas_payment_mode: config.gasPaymentMode,
          chain: health,
          funding: funding.status(),
          inflight: dispatcher.inflightCount,
        };
      }
      await funding.refreshIfStale(5_000);
      return {
        gas_payment_mode: config.gasPaymentMode,
        chain: health,
        funding: funding.status(),
        inflight: dispatcher.inflightCount,
        best_block: await chain.bestNumber(),
        finalized_block: (await chain.finalizedHead()).number,
        program_records: (await chain.info(config.programId)).total_records,
      };
    },
  });

  // Listen before the chain is connected: /health and /v1/status answer while the bridge waits for
  // the Vara node. Only an unreachable node is waited for; any other startup error exits.
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (addr) =>
    log.info('listening', { host: addr.address, port: addr.port }),
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal });
    server.close();
    if (bridge) {
      clearInterval(bridge.fundingTimer);
      await bridge.dispatcher.stop();
      await bridge.chain.disconnect().catch(() => undefined);
    }
    lockClient.release();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const chain = await openWithRetry(() => VaraChain.connect(config.rpcUrl, idl));
  log.info('connected to Vara', {
    rpc: config.rpcUrl,
    network: config.varaNetwork,
    spec_version: chain.api.specVersion,
  });
  if (!(await chain.programExists(config.programId))) {
    throw new Error(`program ${config.programId} does not exist on ${config.varaNetwork}`);
  }

  const issuer = keyringPair(config.issuerSeed);
  const spender = config.gasPaymentMode === 'voucher' ? keyringPair(config.spenderSeed!) : issuer;
  const issuerQueue = new SignerQueue(chain, issuer);
  const senderQueue = config.gasPaymentMode === 'voucher' ? new SignerQueue(chain, spender) : issuerQueue;

  const info = await chain.info(config.programId);
  const senderHex = accountHex(spender.address).toLowerCase();
  if (info.admin !== senderHex && !info.writers.includes(senderHex)) {
    throw new Error(
      `${spender.address} (${senderHex}) is not the admin or a writer of program ${config.programId}; ` +
        'add it with: npm run admin -- add-writer <address>',
    );
  }

  const funding = new Funding(chain, config, issuerQueue, spender);
  await funding.refresh();
  log.info('gas funding', { ...funding.status() });

  const requeued = await store.requeueInterrupted();
  if (requeued) log.warn('re-queued events interrupted by a restart', { count: requeued });

  const dispatcher = new Dispatcher(store, chain, funding, senderQueue, config);

  // Rebuild the Vara connection when it stops answering (for example after a network outage).
  // Transactions still waiting on the old client are retried; after any outage the funding data
  // is re-read and queued events go out at once.
  chain.onReconnect(() => {
    issuerQueue.abandonStale();
    senderQueue.abandonStale();
    funding.dropInflight();
  });
  chain.onRecover(() => {
    funding.invalidate();
    void funding.refresh();
    dispatcher.kick();
  });

  if (stopping) return;
  bridge = { chain, dispatcher, funding, fundingTimer: setInterval(() => void funding.refresh(), 60_000) };
  dispatcher.start();
  chain.startWatchdog();
  log.info('bridge ready');
}

main().catch((err) => {
  log.error(err instanceof ConfigError ? 'invalid configuration' : 'startup failed', { error: errorMessage(err) });
  process.exit(1);
});
