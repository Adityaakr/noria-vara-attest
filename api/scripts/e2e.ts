/**
 * End-to-end check against a running bridge and Vara node (see scripts/e2e-local.sh at the repo root).
 *
 * Environment:
 *   API_URL (default http://127.0.0.1:8080), API_TOKEN, VARA_RPC_URL,
 *   STEADY_EVENTS (default 10, sent one at a time and waited for, like NorIA in production),
 *   LOAD_EVENTS (default 1000), LOAD_CONCURRENCY (default 50), E2E_REPORT (optional JSON output path).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { GearApi } from '@gear-js/api';
import { payloadHash } from '../src/canonical.js';
import { formatVara } from '../src/config.js';

const API_URL = process.env['API_URL'] ?? 'http://127.0.0.1:8080';
const TOKEN = process.env['API_TOKEN'] ?? '';
const RPC = process.env['VARA_RPC_URL'] ?? 'ws://127.0.0.1:9944';
const STEADY_EVENTS = Number(process.env['STEADY_EVENTS'] ?? 10);
const LOAD_EVENTS = Number(process.env['LOAD_EVENTS'] ?? 1000);
const CONCURRENCY = Number(process.env['LOAD_CONCURRENCY'] ?? 50);

const SPEC_EXAMPLE = {
  idempotency_key: 'noria:hr:time_entry:99102:v1',
  network: 'vara',
  event_kind: 'time_punch',
  occurred_at: '2026-12-02T15:04:12.000Z',
  recorded_at: '2026-12-02T15:04:12.450Z',
  tenant_id: 'vann-sport-pueblito',
  operating_unit_id: 3,
  employee: { user_id: 441, employee_number: '1042', display_name: 'María López' },
  time_entry_id: 99102,
  event_type: 'break_start',
  source: 'digitalpersona',
  device: { device_id: 7, device_code: 'CHEC-PB-01' },
  record_status: 'active',
  is_void: false,
  metadata: { branch_auto_day: false },
};

type Json = Record<string, any>;
const report: Json = { started_at: new Date().toISOString(), api_url: API_URL, rpc: RPC, checks: [] as Json[] };

function check(name: string, detail: Json = {}) {
  report['checks'].push({ name, ok: true, ...detail });
  console.log(`ok - ${name}${Object.keys(detail).length ? ' ' + JSON.stringify(detail) : ''}`);
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const started = performance.now();
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : {}, ms: performance.now() - started };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(1000);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0);
}

async function main() {
  assert.ok(TOKEN, 'API_TOKEN is required');
  const api = await GearApi.create({ providerAddress: RPC, noInitWarn: true });
  const balance = async (address: string | null) => (address ? (await api.balance.findOut(address)).toBigInt() : 0n);

  // --- 0. service status ---------------------------------------------------------------
  const health = await fetch(`${API_URL}/health`);
  assert.equal(health.status, 200);
  const status = await call('GET', '/v1/status');
  assert.equal(status.status, 200);
  const funding = status.body['funding'];
  report['program_id'] = status.body['program_id'];
  report['gas_payment_mode'] = status.body['gas_payment_mode'];
  report['voucher_id'] = funding['voucher_id'];
  check('status endpoint reports funding', {
    mode: funding['mode'],
    voucher_id: funding['voucher_id'],
    voucher_balance_vara: funding['voucher_balance_vara'],
    issuer_balance_vara: funding['issuer_balance_vara'],
  });

  // --- 1. spec section 10 example ----------------------------------------------------------
  const expectedHash = payloadHash(SPEC_EXAMPLE);
  const first = await call('POST', '/v1/saveevent', SPEC_EXAMPLE);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(['finalized', 'confirmed'].includes(first.body['status']), first.body['status']);
  assert.equal(first.body['payload_hash'], expectedHash);
  assert.match(first.body['chain']['extrinsic_hash'], /^0x[0-9a-f]{64}$/);
  const eventId = first.body['event_id'] as string;
  report['spec_example_response'] = first.body;
  check('POST /v1/saveevent (spec section 10 example)', {
    http: first.status,
    status: first.body['status'],
    latency_ms: Math.round(first.ms),
    payload_hash: expectedHash,
    block_number: first.body['chain']['block_number'],
  });

  // --- 2. idempotency -----------------------------------------------------------------------
  const again = await call('POST', '/v1/saveevent', SPEC_EXAMPLE);
  assert.equal(again.status, 200);
  assert.equal(again.body['event_id'], eventId);
  check('same idempotency_key + same payload returns the same event', { http: again.status, event_id: eventId });

  const changed = await call('POST', '/v1/saveevent', { ...SPEC_EXAMPLE, event_type: 'break_end' });
  assert.equal(changed.status, 409);
  assert.equal(changed.body['code'], 'idempotency_conflict');
  check('same idempotency_key + different payload returns 409', { http: changed.status, code: changed.body['code'] });

  // --- 3. errors ----------------------------------------------------------------------------
  const invalid = await call('POST', '/v1/saveevent', { ...SPEC_EXAMPLE, occurred_at: '2026-12-02 15:04' });
  assert.equal(invalid.status, 400);
  const biometric = await call('POST', '/v1/saveevent', {
    ...SPEC_EXAMPLE,
    idempotency_key: 'e2e:biometric',
    employee: { ...SPEC_EXAMPLE.employee, fingerprint_template: 'AAAA' },
  });
  assert.equal(biometric.status, 400);
  const noAuth = await fetch(`${API_URL}/v1/events`);
  assert.equal(noAuth.status, 401);
  check('invalid payload 400, biometric field 400, missing token 401');

  // --- 4. queries ---------------------------------------------------------------------------
  await waitFor(
    async () => (await call('GET', `/v1/events/${eventId}`)).body['status'] === 'finalized',
    60_000,
    'finality',
  );
  const detail = await call('GET', `/v1/events/${eventId}`);
  assert.equal(detail.body['status'], 'finalized');
  check('GET /v1/events/{id}', { status: detail.body['status'], explorer_url: detail.body['chain']['explorer_url'] });

  for (const query of [
    'time_entry_id=99102',
    `idempotency_key=${encodeURIComponent(SPEC_EXAMPLE.idempotency_key)}`,
    'employee_user_id=441&from=2026-12-02&to=2026-12-02&network=vara',
  ]) {
    const list = await call('GET', `/v1/events?${query}`);
    assert.equal(list.status, 200);
    assert.ok(
      list.body['results'].some((r: Json) => r['event_id'] === eventId),
      query,
    );
  }
  check('GET /v1/events filters (time_entry_id, idempotency_key, employee_user_id + from/to)');

  const verify = await call('GET', `/v1/events/${eventId}/verify`);
  assert.equal(verify.status, 200);
  assert.equal(verify.body['valid'], true, JSON.stringify(verify.body));
  // anchored_at_block is a block number (the message's block or the later one it ran in), while the
  // program's recorded_at_block is Gear's block counter; the two are equal only on a dev node.
  assert.equal(verify.body['anchored_at_block'], detail.body['onchain']['anchored_at_block']);
  assert.ok(verify.body['anchored_at_block'] >= detail.body['chain']['block_number']);
  assert.equal(verify.body['gear_block_height'], verify.body['onchain_record']['recorded_at_block']);
  assert.equal(verify.body['gear_block_height'], detail.body['onchain']['gear_block_height']);
  assert.equal(verify.body['checks']['anchored_block_matches_gear_height'], true);
  report['verify_response'] = verify.body;
  check('GET /v1/events/{id}/verify', {
    valid: verify.body['valid'],
    anchored_at_block: verify.body['anchored_at_block'],
    gear_block_height: verify.body['gear_block_height'],
    program_state_root: verify.body['program_state_root'],
  });

  const issuer = funding['issuer'] as string;
  const voucher = funding['voucher_id'] as string | null;
  // What the project spent: issuer plus voucher (top-ups only move funds between the two).
  const projectFunds = async () => {
    const current = (await call('GET', '/v1/status')).body['funding']['voucher_id'] as string | null;
    assert.equal(current, voucher, 'the voucher was not replaced during the run');
    return (await balance(issuer)) + (await balance(voucher));
  };
  // Substrate's fee multiplier (FixedU128, 1.0 = no congestion surcharge).
  const feeMultiplier = async () =>
    (Number((await api.query.transactionPayment.nextFeeMultiplier()).toBigInt()) / 1e18).toFixed(6);

  // --- 5. steady traffic: one synchronous POST at a time ------------------------------------
  if (STEADY_EVENTS > 0) {
    const run = randomUUID().slice(0, 8);
    const fundsBefore = await projectFunds();
    const multiplierBefore = await feeMultiplier();
    const latencies: number[] = [];
    for (let i = 0; i < STEADY_EVENTS; i++) {
      const res = await call('POST', '/v1/saveevent', {
        ...SPEC_EXAMPLE,
        idempotency_key: `e2e:${run}:steady:${i}:v1`,
        time_entry_id: 2_000_000 + i,
        event_type: i % 2 ? 'clock_out' : 'clock_in',
        occurred_at: new Date(Date.UTC(2026, 11, 2, 9) + i * 60_000).toISOString(),
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      latencies.push(res.ms);
    }
    await sleep(3000);
    const spent = fundsBefore - (await projectFunds());
    const perEvent = spent / BigInt(STEADY_EVENTS);
    report['steady_test'] = {
      events: STEADY_EVENTS,
      mode: 'one synchronous POST at a time (waits for finality)',
      save_latency_ms: { p50: percentile(latencies, 50), max: percentile(latencies, 100) },
      fee_multiplier: { before: multiplierBefore, after: await feeMultiplier() },
      vara_per_event: formatVara(perEvent),
      vara_per_1000_events: formatVara(perEvent * 1000n),
    };
    check('steady traffic', report['steady_test']);
  }

  // --- 6. load test -------------------------------------------------------------------------
  if (LOAD_EVENTS > 0) {
    const run = randomUUID().slice(0, 8);
    const fundsBefore = await projectFunds();
    const multiplierBefore = await feeMultiplier();
    const recordsBefore = (await call('GET', '/v1/status')).body['program_records'] as number;
    const bestBefore = (await api.rpc.chain.getHeader()).number.toNumber();

    const latencies: number[] = [];
    const codes: Record<number, number> = {};
    const started = performance.now();
    let next = 0;
    const worker = async () => {
      while (next < LOAD_EVENTS) {
        const i = next++;
        const body = {
          ...SPEC_EXAMPLE,
          idempotency_key: `e2e:${run}:time_entry:${i}:v1`,
          tenant_id: `load-tenant-${i % 5}`,
          time_entry_id: 1_000_000 + i,
          employee: { user_id: 1000 + (i % 200), display_name: `Employee ${i % 200}` },
          event_type: ['clock_in', 'break_start', 'break_end', 'clock_out'][i % 4],
          occurred_at: new Date(Date.UTC(2026, 11, 2, 8) + i * 1000).toISOString(),
        };
        const res = await call('POST', '/v1/saveevent', body, { Prefer: 'respond-async' });
        latencies.push(res.ms);
        codes[res.status] = (codes[res.status] ?? 0) + 1;
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    const acceptedMs = performance.now() - started;

    const target = recordsBefore + LOAD_EVENTS;
    let confirmedMs = 0;
    await waitFor(
      async () => {
        const s = await call('GET', '/v1/status');
        if (!confirmedMs && (s.body['program_records'] as number) >= target) confirmedMs = performance.now() - started;
        const q = s.body['queue'] as Record<string, number>;
        return !q['queued'] && !q['submitting'] && !q['confirmed'];
      },
      30 * 60_000,
      'all load events to finalize',
    );
    const finalizedMs = performance.now() - started;
    const final = await call('GET', '/v1/status');
    const queue = final.body['queue'] as Record<string, number>;
    const bestAfter = (await api.rpc.chain.getHeader()).number.toNumber();

    await sleep(3000);
    const spent = fundsBefore - (await projectFunds());
    const perEvent = spent / BigInt(LOAD_EVENTS);

    // Sample verification of load events.
    const sample = await call('GET', `/v1/events?tenant_id=load-tenant-0&limit=5`);
    for (const row of sample.body['results'] as Json[]) {
      const v = await call('GET', `/v1/events/${row['event_id']}/verify`);
      assert.equal(v.body['valid'], true, JSON.stringify(v.body));
    }

    report['load_test'] = {
      events: LOAD_EVENTS,
      concurrency: CONCURRENCY,
      http_status_counts: codes,
      accept_seconds: +(acceptedMs / 1000).toFixed(2),
      accept_rate_per_second: +(LOAD_EVENTS / (acceptedMs / 1000)).toFixed(1),
      accept_latency_ms: {
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
        max: percentile(latencies, 100),
      },
      all_confirmed_seconds: +(confirmedMs / 1000).toFixed(2),
      all_finalized_seconds: +(finalizedMs / 1000).toFixed(2),
      chain_throughput_events_per_second: +(LOAD_EVENTS / (confirmedMs / 1000)).toFixed(2),
      blocks_used: bestAfter - bestBefore,
      final_queue: queue,
      fee_multiplier: { before: multiplierBefore, after: await feeMultiplier() },
      vara_spent_total: formatVara(spent),
      vara_per_event: formatVara(perEvent),
      vara_per_1000_events: formatVara(perEvent * 1000n),
      sample_verified: (sample.body['results'] as Json[]).length,
    };
    assert.equal(queue['failed'] ?? 0, 0, 'no failed events');
    check('load test', report['load_test']);
  }

  report['finished_at'] = new Date().toISOString();
  if (process.env['E2E_REPORT']) writeFileSync(process.env['E2E_REPORT'], JSON.stringify(report, null, 2));
  await api.disconnect();
  console.log('\nE2E PASSED');
}

main().catch((err) => {
  console.error('E2E FAILED:', err instanceof Error ? err.stack : err);
  if (process.env['E2E_REPORT']) {
    report['error'] = String(err);
    writeFileSync(process.env['E2E_REPORT'], JSON.stringify(report, null, 2));
  }
  process.exit(1);
});
