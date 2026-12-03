/**
 * The OpenAPI document (GET /openapi.json) must describe exactly the routes app.ts serves, with the
 * errors those routes answer, and the web console must be served from this origin only.
 * Needs no database: the store is a stub.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp, type AppDeps } from '../src/app.js';
import { payloadHash } from '../src/canonical.js';
import { loadConsoleFiles } from '../src/console.js';
import type { EventRow } from '../src/db.js';
import { EXAMPLE_EVENT, openApiDocument, programExplorerUrl } from '../src/openapi.js';
import { packagePath } from '../src/paths.js';
import { parseSaveEvent } from '../src/validation.js';
import { SPEC_EXAMPLE, SPEC_EXAMPLE_HASH } from './fixtures.js';

const TOKEN = 'test-token-0123456789abcdef';
const PROGRAM_ID = `0x${'ab'.repeat(32)}` as const;
const CONFIG: AppDeps['config'] = {
  apiTokens: [TOKEN],
  varaNetwork: 'mainnet',
  programId: PROGRAM_ID,
  explorerUrlTemplate: 'https://vara.subscan.io/extrinsic/{extrinsic_hash}',
  employeeIdHashSecret: 'test-employee-secret-0123456789abcdef',
  saveWaitTimeoutMs: 50,
  rateLimitWritesPerMinute: 1000,
  rateLimitReadsPerMinute: 1000,
};

const unused = () => {
  throw new Error('not used in these tests');
};

/** An app over an empty store; `store` and the other overrides replace the stubs. */
function makeApp({
  withConsole = true,
  store = {},
  ...overrides
}: Partial<Omit<AppDeps, 'store'>> & { withConsole?: boolean; store?: Record<string, unknown> } = {}) {
  return createApp({
    config: CONFIG,
    store: {
      pool: { query: async () => ({ rows: [] }) },
      countByStatus: async () => ({}),
      getById: async () => null,
      getByKey: async () => null,
      list: async () => [],
      ...store,
    } as unknown as AppDeps['store'],
    dispatcher: { kick: () => undefined, waitForOutcome: unused } as unknown as AppDeps['dispatcher'],
    funding: { canAccept: () => true },
    verifier: { readRecord: unused, blockAt: unused },
    ...(withConsole ? { consoleFiles: loadConsoleFiles(packagePath('web')) } : {}),
    ...overrides,
  });
}

const doc = openApiDocument(CONFIG);
type Operation = {
  operationId: string;
  security?: unknown[];
  responses: Record<
    string,
    { content?: Record<string, { schema?: unknown; example?: unknown; examples?: Record<string, unknown> }> }
  >;
};
const operations = Object.entries(doc.paths).flatMap(([path, item]) =>
  Object.entries(item as Record<string, Operation>).map(([method, op]) => ({ path, method: method.toUpperCase(), op })),
);
/** `/v1/events/:id` and `/v1/events/{event_id}` both become `/v1/events/{}`. */
const normalize = (path: string) => path.replace(/:\w+/g, '{}').replace(/\{\w+\}/g, '{}');

describe('OpenAPI document', () => {
  it('lists exactly the API routes the app serves', () => {
    const app = makeApp({ withConsole: false });
    const served = new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${normalize(r.path)}`));
    const documented = new Set(operations.map((o) => `${o.method} ${normalize(o.path)}`));
    assert.deepEqual([...documented].sort(), [...served].sort());
  });

  it('documents, under each operation, the status and code the app answers its errors with', async () => {
    const EVENT_ID = '4f4a0764-4e59-47b6-8064-13085081af28';
    const auth = { Authorization: `Bearer ${TOKEN}` };
    const post = (body: string) => ({ method: 'POST', headers: auth, body });
    const spec = JSON.stringify(SPEC_EXAMPLE);
    const row = {
      event_id: EVENT_ID,
      idempotency_key: SPEC_EXAMPLE.idempotency_key,
      tenant_id: SPEC_EXAMPLE.tenant_id,
      employee_user_id: String(SPEC_EXAMPLE.employee.user_id),
      event_kind: SPEC_EXAMPLE.event_kind,
      event_type: SPEC_EXAMPLE.event_type,
      occurred_at: new Date(SPEC_EXAMPLE.occurred_at),
      payload: SPEC_EXAMPLE,
      payload_hash: SPEC_EXAMPLE_HASH,
      program_id: PROGRAM_ID,
      status: 'failed',
      error_code: 'program_rejected',
      last_error: 'the program refused the event',
    } as unknown as EventRow;
    const limited = (kind: 'rateLimitReadsPerMinute' | 'rateLimitWritesPerMinute') =>
      makeApp({ config: { ...CONFIG, [kind]: 1 }, funding: { canAccept: () => false } });
    const twice = async (app: ReturnType<typeof makeApp>, path: string, init: RequestInit) => {
      await app.request(path, init);
      return app.request(path, init);
    };
    const app = makeApp();
    const down = () => Promise.reject(new Error('database down'));
    const pathOf = (operationId: string) =>
      operations.find((o) => o.op.operationId === operationId)!.path.replace('{event_id}', EVENT_ID);

    // What each request must be answered with comes from the bridge spec (sections 5 to 7), not from the document.
    const cases: Array<[operationId: string, http: number, code: string, res: Response | Promise<Response>]> = [
      ...operations
        .filter((o) => o.path.startsWith('/v1/'))
        .map(
          (o) =>
            [o.op.operationId, 401, 'unauthorized', app.request(pathOf(o.op.operationId), { method: o.method })] as [
              string,
              number,
              string,
              Promise<Response>,
            ],
        ),
      ['saveEvent', 400, 'invalid_payload', app.request('/v1/saveevent', post('not json'))],
      ['saveEvent', 400, 'invalid_payload', app.request('/v1/saveevent', post('{}'))],
      [
        'saveEvent',
        409,
        'idempotency_conflict',
        makeApp({ store: { getByKey: async () => ({ ...row, payload_hash: '0'.repeat(64) }) } }).request(
          '/v1/saveevent',
          post(spec),
        ),
      ],
      ['saveEvent', 429, 'rate_limited', twice(limited('rateLimitWritesPerMinute'), '/v1/saveevent', post(spec))],
      ['saveEvent', 500, 'internal_error', makeApp({ store: { getByKey: down } }).request('/v1/saveevent', post(spec))],
      [
        'saveEvent',
        502,
        'chain_submission_failed',
        makeApp({ store: { getByKey: async () => row } }).request('/v1/saveevent', post(spec)),
      ],
      [
        'saveEvent',
        503,
        'voucher_exhausted',
        makeApp({ funding: { canAccept: () => false } }).request('/v1/saveevent', post(spec)),
      ],
      ...operations
        .filter((o) => o.path.startsWith('/v1/') && o.path !== '/v1/status')
        .map(
          (o) =>
            [
              o.op.operationId,
              503,
              'bridge_starting',
              makeApp({ ready: () => false }).request(pathOf(o.op.operationId), {
                ...(o.method === 'POST' ? post(spec) : { headers: auth }),
              }),
            ] as [string, number, string, Promise<Response>],
        ),
      ['listEvents', 400, 'invalid_request', app.request('/v1/events?status=bogus', { headers: auth })],
      ['getEvent', 404, 'not_found', app.request(pathOf('getEvent'), { headers: auth })],
      ['verifyEvent', 404, 'not_found', app.request(pathOf('verifyEvent'), { headers: auth })],
      [
        'verifyEvent',
        502,
        'chain_query_failed',
        makeApp({
          store: { getById: async () => row },
          verifier: { readRecord: () => Promise.reject(new Error('node unreachable')), blockAt: unused },
        }).request(pathOf('verifyEvent'), { headers: auth }),
      ],
      ...operations
        .filter((o) => o.path.startsWith('/v1/') && o.method === 'GET')
        .map(
          (o) =>
            [
              o.op.operationId,
              500,
              'internal_error',
              makeApp({ store: { list: down, getById: down, countByStatus: down } }).request(pathOf(o.op.operationId), {
                headers: auth,
              }),
            ] as [string, number, string, Promise<Response>],
        ),
      ...operations
        .filter((o) => o.path.startsWith('/v1/') && o.method === 'GET')
        .map(
          (o) =>
            [
              o.op.operationId,
              429,
              'rate_limited',
              twice(limited('rateLimitReadsPerMinute'), pathOf(o.op.operationId), { headers: auth }),
            ] as [string, number, string, Promise<Response>],
        ),
    ];

    for (const [operationId, http, code, pending] of cases) {
      const res = await pending;
      const body = (await res.json()) as { status: string; code: string };
      const label = `${operationId} ${http} ${code}`;
      assert.deepEqual([res.status, body.status, body.code], [http, 'failed', code], label);
      const documented = operations.find((o) => o.op.operationId === operationId)!.op.responses[String(res.status)];
      assert.ok(documented, `${label}: status is not documented`);
      const codes = Object.keys(documented.content?.['application/json']?.examples ?? {});
      assert.ok(codes.includes(body.code), `${label}: documented codes for ${res.status} are ${codes.join(', ')}`);
    }
  });

  it('marks /v1 routes as needing the bearer token and the rest as public', () => {
    assert.deepEqual(doc.security, [{ bearerAuth: [] }]);
    for (const { path, method, op } of operations) {
      const isPublic = Array.isArray(op.security) && op.security.length === 0;
      assert.equal(isPublic, !path.startsWith('/v1/'), `${method} ${path}`);
      if (!isPublic) assert.ok(op.responses['401'], `${method} ${path} documents 401`);
      assert.ok(op.responses['200'], `${method} ${path} documents 200`);
    }
  });

  it('documents the spec status codes for saveevent', () => {
    const save = operations.find((o) => o.op.operationId === 'saveEvent')!;
    assert.deepEqual(Object.keys(save.op.responses).sort(), [
      '200',
      '202',
      '400',
      '401',
      '409',
      '429',
      '500',
      '502',
      '503',
    ]);
  });

  it('resolves every $ref and gives every operation a unique id', () => {
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/(\w+)"/g)].map((m) => m[1]!);
    assert.ok(refs.length > 10);
    for (const name of refs) assert.ok(name in doc.components.schemas, `missing schema ${name}`);
    const ids = operations.map((o) => o.op.operationId);
    assert.equal(new Set(ids).size, ids.length);
  });

  it('uses the spec section 10 example as the saveevent example, with its published hash', () => {
    assert.deepEqual(EXAMPLE_EVENT, SPEC_EXAMPLE);
    assert.doesNotThrow(() => parseSaveEvent(EXAMPLE_EVENT));
    assert.equal(payloadHash(EXAMPLE_EVENT), SPEC_EXAMPLE_HASH);
    const save = operations.find((o) => o.op.operationId === 'saveEvent')!;
    const ok = save.op.responses['200']!.content!['application/json']!.example as { payload_hash: string };
    assert.equal(ok.payload_hash, SPEC_EXAMPLE_HASH);
  });

  it('carries the network and program for the console', () => {
    assert.deepEqual(doc['x-bridge'], {
      vara_network: 'mainnet',
      program_id: PROGRAM_ID,
      program_explorer_url: `https://vara.subscan.io/account/${PROGRAM_ID}`,
    });
    assert.equal(programExplorerUrl('testnet', PROGRAM_ID), `https://vara-testnet.subscan.io/account/${PROGRAM_ID}`);
    assert.equal(programExplorerUrl('local', PROGRAM_ID), null);
  });
});

describe('web console and /openapi.json over HTTP', () => {
  const app = makeApp();

  it('serves /openapi.json without a token', async () => {
    const res = await app.request('/openapi.json');
    assert.equal(res.status, 200);
    const body = (await res.json()) as typeof doc;
    assert.equal(body.openapi, '3.1.0');
    assert.equal(body['x-bridge'].program_id, PROGRAM_ID);
  });

  it('serves the console at / with a same-origin content security policy', async () => {
    const res = await app.request('/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    const directives = Object.fromEntries(
      (res.headers.get('content-security-policy') ?? '').split(';').map((d) => {
        const [name, ...values] = d.trim().split(/\s+/);
        return [name, values.join(' ')];
      }),
    );
    assert.deepEqual(directives, {
      'default-src': "'none'",
      'script-src': "'self'",
      'style-src': "'self'",
      'img-src': "'self' data:",
      'connect-src': "'self'",
      'font-src': "'self'",
      'manifest-src': "'self'",
      'base-uri': "'none'",
      'form-action': "'none'",
      'frame-ancestors': "'none'",
    });
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const html = await res.text();
    assert.match(html, /<script type="module" src="\/assets\/js\/main.js"><\/script>/);
  });

  it('serves the console assets and nothing outside the web folder', async () => {
    const js = await app.request('/assets/js/main.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.equal((await app.request('/assets/styles.css')).headers.get('content-type'), 'text/css; charset=utf-8');
    for (const path of ['/assets/../../src/app.ts', '/assets/%2e%2e/%2e%2e/package.json', '/assets/missing.js']) {
      const res = await app.request(path);
      assert.equal(res.status, 404, path);
      assert.equal(((await res.json()) as { code: string }).code, 'not_found');
    }
  });

  it('still requires the token on /v1 routes', async () => {
    const res = await app.request('/v1/status');
    assert.equal(res.status, 401);
    const ok = await app.request('/v1/status', { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(ok.status, 200);
  });
});
