/**
 * HTTP API tests against a real Postgres with a fake chain.
 * Set TEST_DATABASE_URL (for example postgres://postgres@127.0.0.1:5432/attest_test) to run them.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { createApp, type Verifier } from '../src/app.js';
import type { OnchainRecord } from '../src/chain.js';
import { EventStore, migrate } from '../src/db.js';
import type { DispatcherLike } from '../src/dispatcher.js';
import { SPEC_EXAMPLE, SPEC_EXAMPLE_HASH, punch } from './fixtures.js';

const DB_URL = process.env['TEST_DATABASE_URL'];
const TOKEN = 'test-token-0123456789abcdef';
const SECRET = 'test-employee-secret-0123456789abcdef';
const PROGRAM_ID = `0x${'ab'.repeat(32)}` as const;

/**
 * On-chain fields of the spec example, computed outside the bridge:
 * employee_id_hash with openssl (HMAC-SHA256(HMAC-SHA256(SECRET, "noria-vara-attest/employee-id/v1/vann-sport-pueblito"), "441")),
 * occurred_at_unix with `date -u` for 2026-12-02T15:04:12Z, event_type_code (time_punch=1, break_start=3) as recorded in the README e2e run.
 */
const SPEC_EXAMPLE_ONCHAIN = {
  employee_id_hash: '0xea8e64ad0d73216544964b373f3c3cfc52ae36a4d80409a0aff0ea444dbc7815',
  occurred_at_unix: 1796223852,
  event_type_code: 259,
} as const;

type Mode = 'finalize' | 'pending' | 'transient' | 'exhausted' | 'conflict';

/** Plays the role of the chain worker: settles queued events according to `mode`. */
class FakeDispatcher implements DispatcherLike {
  mode: Mode = 'finalize';
  block = 100;
  constructor(private readonly store: EventStore) {}
  kick(): void {}
  async waitForOutcome(): Promise<void> {
    for (const row of await this.store.claimDue(100)) {
      const id = row.event_id;
      if (this.mode === 'finalize') {
        this.block += 1;
        await this.store.markSent(id, { extrinsicHash: `0x${'e1'.repeat(32)}`, signer: 'spender', voucherId: '0xv' });
        await this.store.markConfirmed(id, {
          extrinsicHash: `0x${this.block.toString(16).padStart(64, '0')}`,
          blockNumber: this.block,
          blockHash: `0x${'b0'.repeat(31)}${(this.block % 256).toString(16).padStart(2, '0')}`,
          messageId: `0x${'4d'.repeat(32)}`,
          onchainSeq: this.block,
          anchoredBlock: this.block,
        });
        await this.store.markFinalized([id]);
      } else if (this.mode === 'transient') {
        await this.store.markRetry(id, 'chain_submission_failed', 'node unreachable', new Date(Date.now() + 60_000));
      } else if (this.mode === 'exhausted') {
        await this.store.markRetry(id, 'voucher_exhausted', 'voucher empty', new Date(Date.now() + 60_000));
      } else if (this.mode === 'conflict') {
        await this.store.markFailed(id, 'idempotency_conflict', 'program holds another hash');
      }
      // 'pending': leave the event in flight
    }
  }
}

describe('HTTP API', { skip: DB_URL ? false : 'TEST_DATABASE_URL not set' }, () => {
  const schema = `t_${randomBytes(4).toString('hex')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let store: EventStore;
  let dispatcher: FakeDispatcher;
  let accepting = true;
  let tamper = false;
  let app: ReturnType<typeof createApp>;

  const verifier: Verifier = {
    async readRecord(_programId, key) {
      const row = await store.getByKey(key);
      const block = { number: 999, hash: `0x${'f0'.repeat(32)}` };
      if (!row || row.anchored_block === null) return { record: null, block };
      const record: OnchainRecord = {
        seq: row.onchain_seq!,
        payload_hash: `0x${tamper ? 'de'.repeat(32) : row.payload_hash}`,
        ...SPEC_EXAMPLE_ONCHAIN,
        recorded_at_block: row.anchored_block,
        recorded_at_ms: 0,
      };
      return { record, block };
    },
    async stateRootAt() {
      return `0x${'5e'.repeat(32)}`;
    },
  };

  function makeApp(overrides: { writes?: number } = {}) {
    return createApp({
      config: {
        apiTokens: [TOKEN],
        varaNetwork: 'testnet',
        programId: PROGRAM_ID,
        explorerUrlTemplate: 'https://vara-testnet.subscan.io/extrinsic/{extrinsic_hash}',
        employeeIdHashSecret: SECRET,
        saveWaitTimeoutMs: 50,
        rateLimitWritesPerMinute: overrides.writes ?? 10_000,
        rateLimitReadsPerMinute: 10_000,
      },
      store,
      dispatcher,
      funding: { canAccept: () => accepting },
      verifier,
    });
  }

  const auth = { Authorization: `Bearer ${TOKEN}` };
  const post = (body: unknown, a = app) =>
    a.request('/v1/saveevent', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const get = (path: string) => app.request(path, { headers: auth });

  before(async () => {
    admin = new pg.Pool({ connectionString: DB_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: DB_URL, options: `-c search_path=${schema}` });
    await migrate(pool);
    store = new EventStore(pool);
    dispatcher = new FakeDispatcher(store);
    app = makeApp();
  });

  after(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('anchors the spec example and returns the spec 5.1 shape', async () => {
    dispatcher.mode = 'finalize';
    const res = await post(SPEC_EXAMPLE);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body['status'], 'finalized');
    assert.equal(body['network'], 'vara');
    assert.equal(body['payload_hash'], SPEC_EXAMPLE_HASH);
    assert.match(body['event_id'], /^[0-9a-f-]{36}$/);
    assert.match(body['chain']['extrinsic_hash'], /^0x[0-9a-f]{64}$/);
    assert.equal(body['chain']['program_id'], PROGRAM_ID);
    assert.equal(
      body['chain']['explorer_url'],
      `https://vara-testnet.subscan.io/extrinsic/${body['chain']['extrinsic_hash']}`,
    );
    assert.deepEqual(body['verification'], { merkle_root: null, inclusion_proof: null });
  });

  it('is idempotent: the same body returns the same event', async () => {
    const first = (await (await post(punch(2001))).json()) as Record<string, any>;
    const again = await post(punch(2001));
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as Record<string, any>)['event_id'], first['event_id']);
    const listed = (await (await get('/v1/events?idempotency_key=noria:hr:time_entry:2001:v1')).json()) as any;
    assert.equal(listed.results.length, 1);
  });

  it('answers 409 when the key is reused with another payload', async () => {
    await post(punch(2002));
    const res = await post(punch(2002, { event_type: 'clock_out' }));
    assert.equal(res.status, 409);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body['code'], 'idempotency_conflict');
    assert.equal(body['retryable'], false);
    assert.notEqual(body['payload_hash'], body['submitted_payload_hash']);
  });

  it('answers 202 with a poll_url while the event is pending', async () => {
    dispatcher.mode = 'pending';
    const res = await post(punch(2003));
    assert.equal(res.status, 202);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body['status'], 'pending');
    assert.equal(body['poll_url'], `/v1/events/${body['event_id']}`);
    const polled = (await (await get(body['poll_url'])).json()) as Record<string, any>;
    assert.equal(polled['status'], 'pending');
    dispatcher.mode = 'finalize';
  });

  it('answers 502 (retryable) when the chain submission failed, and recovers on retry', async () => {
    dispatcher.mode = 'transient';
    const res = await post(punch(2004));
    assert.equal(res.status, 502);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body['code'], 'chain_submission_failed');
    assert.equal(body['retryable'], true);
    // Background retry succeeds later.
    await pool.query(`UPDATE events SET next_attempt_at = now() WHERE event_id = $1`, [body['event_id']]);
    dispatcher.mode = 'finalize';
    const retried = await post(punch(2004));
    assert.equal(retried.status, 200);
    assert.equal(((await retried.json()) as Record<string, any>)['event_id'], body['event_id']);
  });

  it('answers 503 voucher_exhausted when funding is gone', async () => {
    accepting = false;
    const res = await post(punch(2005));
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as Record<string, any>)['code'], 'voucher_exhausted');
    assert.equal(await store.getByKey('noria:hr:time_entry:2005:v1'), null, 'nothing stored');
    accepting = true;

    dispatcher.mode = 'exhausted';
    const queued = await post(punch(2006));
    assert.equal(queued.status, 503);
    const queuedBody = (await queued.json()) as Record<string, any>;
    assert.match(queuedBody['event_id'], /^[0-9a-f-]{36}$/);
    dispatcher.mode = 'finalize';

    await store.markFailed(queuedBody['event_id'], 'chain_submission_failed', 'gave up after retries');
    accepting = false;
    const stillFailed = await post(punch(2006));
    accepting = true;
    assert.equal(stillFailed.status, 503);
    const stillFailedBody = (await stillFailed.json()) as Record<string, any>;
    assert.equal(stillFailedBody['code'], 'voucher_exhausted');
    assert.equal(stillFailedBody['event_id'], queuedBody['event_id']);
    assert.equal((await store.getByKey('noria:hr:time_entry:2006:v1'))?.status, 'failed');

    const revived = await post(punch(2006));
    assert.equal(revived.status, 200);
    assert.equal(((await revived.json()) as Record<string, any>)['event_id'], queuedBody['event_id']);
  });

  it('answers 409 when the program already holds another hash for the key', async () => {
    dispatcher.mode = 'conflict';
    const res = await post(punch(2007));
    assert.equal(res.status, 409);
    dispatcher.mode = 'finalize';
  });

  it('rejects bad requests with 400 invalid_payload', async () => {
    const notJson = await post('{not json');
    assert.equal(notJson.status, 400);
    assert.equal(((await notJson.json()) as Record<string, any>)['code'], 'invalid_payload');
    const bad = await post(punch(2008, { occurred_at: 'yesterday' }));
    assert.equal(bad.status, 400);
    assert.ok(((await bad.json()) as Record<string, any>)['details'].length > 0);
  });

  it('requires a bearer token', async () => {
    const res = await app.request('/v1/events');
    assert.equal(res.status, 401);
    const health = await app.request('/health');
    assert.equal(health.status, 200);
  });

  it('rate limits writes per tenant', async () => {
    const limited = makeApp({ writes: 2 });
    assert.equal((await post(punch(3001, { tenant_id: 'rl-a' }), limited)).status, 200);
    assert.equal((await post(punch(3002, { tenant_id: 'rl-a' }), limited)).status, 200);
    const third = await post(punch(3003, { tenant_id: 'rl-a' }), limited);
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) > 0);
    assert.equal((await post(punch(3004, { tenant_id: 'rl-b' }), limited)).status, 200);
  });

  it('lists events with filters and cursor pagination', async () => {
    for (let i = 0; i < 5; i++) {
      await post(
        punch(4000 + i, {
          employee: { user_id: 777, display_name: 'Test User' },
          occurred_at: `2026-11-0${i + 1}T08:00:00.000Z`,
        }),
      );
    }
    const page1 = (await (await get('/v1/events?employee_user_id=777&limit=2')).json()) as any;
    assert.equal(page1.results.length, 2);
    assert.ok(page1.next_cursor);
    const page2 = (await (
      await get(`/v1/events?employee_user_id=777&limit=2&cursor=${page1.next_cursor}`)
    ).json()) as any;
    const page3 = (await (
      await get(`/v1/events?employee_user_id=777&limit=2&cursor=${page2.next_cursor}`)
    ).json()) as any;
    const ids = [...page1.results, ...page2.results, ...page3.results].map((r: any) => r.time_entry_id);
    assert.deepEqual(ids, [4004, 4003, 4002, 4001, 4000]);
    assert.equal(page3.next_cursor, null);

    const range = (await (await get('/v1/events?employee_user_id=777&from=2026-11-02&to=2026-11-03')).json()) as any;
    assert.deepEqual(
      range.results.map((r: any) => r.time_entry_id),
      [4002, 4001],
    );
    const byEntry = (await (await get('/v1/events?time_entry_id=4003&network=vara')).json()) as any;
    assert.equal(byEntry.results.length, 1);
    assert.equal(byEntry.results[0].event_type, 'break_start');
    assert.ok(byEntry.results[0].chain.extrinsic_hash);

    const invalid = await get('/v1/events?limit=0&from=nope');
    assert.equal(invalid.status, 400);
    assert.equal((await get('/v1/events?from=2026-02-30')).status, 400);
    assert.equal((await get('/v1/events?to=2026-04-31T08:00:00Z')).status, 400);
    assert.equal((await get('/v1/events?from=2028-02-29')).status, 200);
  });

  it('returns one event and 404 for unknown ids', async () => {
    const saved = (await (await post(punch(5001))).json()) as Record<string, any>;
    const detail = (await (await get(`/v1/events/${saved['event_id']}`)).json()) as Record<string, any>;
    assert.equal(detail['status'], 'finalized');
    assert.equal(detail['payload_hash'], saved['payload_hash']);
    assert.equal(detail['payload']['time_entry_id'], 5001);
    assert.equal(detail['onchain']['event_type_code'], 0x0103);
    assert.equal((await get('/v1/events/00000000-0000-0000-0000-000000000000')).status, 404);
    assert.equal((await get('/v1/events/not-a-uuid')).status, 404);
  });

  it('verifies against the program record', async () => {
    const saved = (await (await post(punch(6001))).json()) as Record<string, any>;
    const res = (await (await get(`/v1/events/${saved['event_id']}/verify`)).json()) as Record<string, any>;
    assert.equal(res['valid'], true);
    assert.equal(res['payload_hash_on_chain'], saved['payload_hash']);
    assert.equal(res['payload_hash_recomputed'], saved['payload_hash']);
    assert.equal(typeof res['anchored_at_block'], 'number');
    assert.match(res['program_state_root'], /^0x[0-9a-f]{64}$/);
    assert.ok(res['notes'].length > 0);

    tamper = true;
    const bad = (await (await get(`/v1/events/${saved['event_id']}/verify`)).json()) as Record<string, any>;
    tamper = false;
    assert.equal(bad['valid'], false);
    assert.equal(bad['checks']['chain_hash_matches_payload'], false);

    await pool.query(`UPDATE events SET payload = jsonb_set(payload, '{is_void}', 'true') WHERE event_id = $1`, [
      saved['event_id'],
    ]);
    const edited = (await (await get(`/v1/events/${saved['event_id']}/verify`)).json()) as Record<string, any>;
    assert.equal(edited['valid'], false);
    assert.equal(edited['checks']['stored_hash_matches_payload'], false);
  });
});
