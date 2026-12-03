/**
 * Reconnect check: cuts the bridge's connection to the Vara node for longer than the provider's own
 * retry window and checks that the bridge recovers by itself, with no restart. Run by
 * scripts/e2e-local.sh, with the bridge connected through scripts/rpc-proxy.ts.
 *
 * For each outage mode (refuse, then blackhole) it:
 *   1. sends event A and cuts the connection while A is being submitted;
 *   2. checks that /v1/status reports the outage while /health (liveness) still answers 200;
 *   3. sends event B during the outage: it must wait in the queue, not use up its attempts;
 *   4. restores the connection and checks that /v1/status reports the chain connected again
 *      without a restart, and that funding was re-read after the outage. After `refuse` the connection must have been rebuilt:
 *      the provider cannot recover by itself. After `blackhole` the old sockets are reset when the
 *      link returns, so the provider may recover on its own before a rebuild;
 *   5. checks that A and B finalize, verify on chain, and add exactly two program records.
 *
 * Environment: API_URL, API_TOKEN, PROXY_CONTROL_URL, OUTAGE_SECONDS (default 45),
 *   OUTAGE_MODES (default "refuse,blackhole"), E2E_REPORT (optional JSON output path).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const API_URL = process.env['API_URL'] ?? 'http://127.0.0.1:8080';
const TOKEN = process.env['API_TOKEN'] ?? '';
const PROXY = process.env['PROXY_CONTROL_URL'] ?? 'http://127.0.0.1:9951';
const OUTAGE_SECONDS = Number(process.env['OUTAGE_SECONDS'] ?? 45);
const MODES = (process.env['OUTAGE_MODES'] ?? 'refuse,blackhole').split(',').map((m) => m.trim());

type Json = Record<string, any>;
const report: Json = { started_at: new Date().toISOString(), outage_seconds: OUTAGE_SECONDS, outages: [] as Json[] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string, detail: Json = {}) =>
  console.log(`${new Date().toISOString()} ${msg}${Object.keys(detail).length ? ' ' + JSON.stringify(detail) : ''}`);

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : {} };
}

async function healthStatus(): Promise<number> {
  return (await fetch(`${API_URL}/health`, { signal: AbortSignal.timeout(10_000) })).status;
}

async function setProxy(mode: string) {
  const res = await fetch(`${PROXY}/mode/${mode}`, { method: 'POST' });
  assert.equal(res.status, 200, `proxy control answered ${res.status}`);
}

async function waitFor<T>(label: string, timeoutMs: number, probe: () => Promise<T | null | false>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
    await sleep(1_000);
  }
}

let counter = 0;
function event(tag: string) {
  counter += 1;
  const id = 990_000 + Math.floor(Math.random() * 9_000) * 10 + counter;
  const now = new Date().toISOString();
  return {
    idempotency_key: `noria:hr:time_entry:${id}:reconnect-${tag}-${randomUUID().slice(0, 8)}:v1`,
    network: 'vara',
    event_kind: 'time_punch',
    occurred_at: now,
    recorded_at: now,
    tenant_id: 'reconnect-check',
    operating_unit_id: 3,
    employee: { user_id: 441, employee_number: '1042', display_name: 'Reconnect Check' },
    time_entry_id: id,
    event_type: 'clock_in',
    source: 'digitalpersona',
    record_status: 'active',
    is_void: false,
  };
}

/** Sends an event without waiting for the chain (202 with its event id). */
async function send(tag: string): Promise<string> {
  const res = await call('POST', '/v1/saveevent', event(tag), { Prefer: 'respond-async' });
  assert.ok([200, 202].includes(res.status), `saveevent answered ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body['event_id'] as string;
}

async function outage(mode: string) {
  const entry: Json = { mode };
  const before = await call('GET', '/v1/status');
  assert.equal(before.status, 200);
  assert.equal(
    before.body['chain']?.['connected'],
    true,
    `chain not connected before the outage: ${JSON.stringify(before.body)}`,
  );
  const recordsBefore = before.body['program_records'] as number;
  const reconnectsBefore = before.body['chain']['reconnects'] as number;

  // 1. Event A is being submitted when the connection drops.
  const a = await send(`${mode}-a`);
  await sleep(150);
  await setProxy(mode);
  const cutAt = Date.now();
  log(`outage started (${mode})`, { event_a: a });

  // 2. The outage shows on /v1/status; /health is liveness only and stays 200.
  const during = await waitFor('/v1/status to report the chain unreachable', 60_000, async () => {
    const s = await call('GET', '/v1/status');
    return s.status === 200 && s.body['chain']?.['connected'] === false ? s : null;
  });
  entry['detected_after_s'] = Math.round((Date.now() - cutAt) / 1000);
  log('chain reported unreachable', { after_s: entry['detected_after_s'], chain: during.body['chain'] });
  assert.ok(during.body['chain']['unhealthy_since']);
  assert.equal(await healthStatus(), 200, '/health stays 200 while only the chain is unreachable');
  assert.ok(during.body['funding'], 'last known funding is still reported');

  // 3. Event B arrives during the outage and waits in the queue.
  const b = await send(`${mode}-b`);
  const remaining = cutAt + OUTAGE_SECONDS * 1000 - Date.now();
  if (remaining > 0) await sleep(remaining);
  const bDuring = await call('GET', `/v1/events/${b}`);
  assert.equal(bDuring.body['status'], 'pending', `event B during the outage: ${JSON.stringify(bDuring.body)}`);
  const stillDown = await call('GET', '/v1/status');
  assert.equal(stillDown.body['chain']?.['connected'], false, 'still unreachable at the end of the outage');

  // 4. The connection comes back; the bridge recovers without a restart.
  await setProxy('forward');
  const restoredAt = Date.now();
  log('outage ended', { lasted_s: Math.round((restoredAt - cutAt) / 1000) });
  await waitFor('/v1/status to report the chain connected again', 180_000, async () => {
    const s = await call('GET', '/v1/status');
    return s.body['chain']?.['connected'] === true;
  });
  entry['recovered_after_s'] = Math.round((Date.now() - restoredAt) / 1000);
  const after = await call('GET', '/v1/status');
  assert.equal(after.body['chain']['connected'], true);
  entry['rebuilt'] = after.body['chain']['reconnects'] > reconnectsBefore;
  if (mode === 'refuse') {
    // The polkadot provider never recovers from failed reconnect attempts on its own (Node's
    // WebSocket reports no close event for them): only a rebuilt connection brings the bridge back.
    assert.ok(entry['rebuilt'], `expected a rebuilt connection: ${JSON.stringify(after.body['chain'])}`);
  }
  const checkedAt = Date.parse(after.body['funding']['checked_at']);
  assert.ok(
    checkedAt >= restoredAt,
    `funding re-read after the outage (checked_at ${after.body['funding']['checked_at']})`,
  );
  assert.doesNotMatch(
    String(after.body['funding']['last_error']),
    /funding check failed/,
    `the funding re-read after the outage succeeded: ${JSON.stringify(after.body['funding'])}`,
  );
  log('recovered', { after_s: entry['recovered_after_s'], chain: after.body['chain'] });

  // 5. Both events finalize and verify; the program holds exactly two more records.
  for (const [name, id] of [
    ['a', a],
    ['b', b],
  ] as const) {
    const row = await waitFor(`event ${name.toUpperCase()} to finalize`, 300_000, async () => {
      const res = await call('GET', `/v1/events/${id}`);
      return ['finalized', 'failed'].includes(res.body['status']) ? res.body : null;
    });
    assert.equal(row['status'], 'finalized', `event ${name} did not finalize: ${JSON.stringify(row)}`);
    const verify = await call('GET', `/v1/events/${id}/verify`);
    assert.equal(verify.body['valid'], true, JSON.stringify(verify.body));
    entry[`event_${name}`] = {
      event_id: id,
      block_number: row['chain']['block_number'],
      attempts: row['attempts'] ?? null,
      finalized_after_restore_s: Math.round((Date.now() - restoredAt) / 1000),
    };
    log(`event ${name.toUpperCase()} finalized and verified`, entry[`event_${name}`]);
  }
  const final = await call('GET', '/v1/status');
  assert.equal(final.body['program_records'], recordsBefore + 2, 'each event recorded exactly once');
  entry['program_records'] = { before: recordsBefore, after: final.body['program_records'] };
  entry['reconnects'] = final.body['chain']['reconnects'];
  report['outages'].push(entry);
  log(`ok - outage (${mode}) recovered`, entry);
}

async function main() {
  assert.ok(TOKEN, 'API_TOKEN is required');
  assert.ok(OUTAGE_SECONDS >= 35, 'OUTAGE_SECONDS must exceed the 30 s reconnect window');
  try {
    for (const mode of MODES) await outage(mode);
  } finally {
    await setProxy('forward').catch(() => undefined);
  }
  report['finished_at'] = new Date().toISOString();
  report['ok'] = true;
  if (process.env['E2E_REPORT']) writeFileSync(process.env['E2E_REPORT'], JSON.stringify(report, null, 2));
  log('reconnect check passed');
}

main().catch((err) => {
  console.error(`not ok - ${err instanceof Error ? err.message : String(err)}`);
  report['ok'] = false;
  report['error'] = err instanceof Error ? err.message : String(err);
  if (process.env['E2E_REPORT']) writeFileSync(process.env['E2E_REPORT'], JSON.stringify(report, null, 2));
  process.exit(1);
});
