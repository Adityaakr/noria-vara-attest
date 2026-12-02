/**
 * The OpenAPI document (GET /openapi.json) must describe exactly the routes app.ts serves, with the
 * error codes app.ts answers, and the web console must be served from this origin only.
 * Needs no database: the routes checked here never touch it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createApp, type AppDeps } from '../src/app.js';
import { payloadHash } from '../src/canonical.js';
import { CONSOLE_CSP, loadConsoleFiles } from '../src/console.js';
import { EXAMPLE_EVENT, ERROR_RESPONSES, openApiDocument, programExplorerUrl } from '../src/openapi.js';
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

function makeApp(withConsole = true) {
  return createApp({
    config: CONFIG,
    store: {
      pool: { query: async () => ({ rows: [] }) },
      countByStatus: async () => ({}),
    } as unknown as AppDeps['store'],
    dispatcher: { kick: () => undefined, waitForOutcome: unused } as unknown as AppDeps['dispatcher'],
    funding: { canAccept: () => true },
    verifier: { readRecord: unused, blockAt: unused },
    ...(withConsole ? { consoleFiles: loadConsoleFiles(packagePath('web')) } : {}),
  });
}

const doc = openApiDocument(CONFIG);
type Operation = {
  operationId: string;
  security?: unknown[];
  responses: Record<string, { content?: Record<string, { schema?: unknown; example?: unknown; examples?: unknown }> }>;
};
const operations = Object.entries(doc.paths).flatMap(([path, item]) =>
  Object.entries(item as Record<string, Operation>).map(([method, op]) => ({ path, method: method.toUpperCase(), op })),
);
/** `/v1/events/:id` and `/v1/events/{event_id}` both become `/v1/events/{}`. */
const normalize = (path: string) => path.replace(/:\w+/g, '{}').replace(/\{\w+\}/g, '{}');

describe('OpenAPI document', () => {
  it('lists exactly the API routes the app serves', () => {
    const app = makeApp(false);
    const served = new Set(
      app.routes
        .filter((r) => r.method !== 'ALL')
        .map((r) => `${r.method} ${normalize(r.path)}`)
        .filter((r) => r !== 'GET /' && r !== 'GET /index.html' && r !== 'GET /assets/*'),
    );
    const documented = new Set(operations.map((o) => `${o.method} ${normalize(o.path)}`));
    assert.deepEqual([...documented].sort(), [...served].sort());
  });

  it('documents every error code app.ts answers, with its HTTP status', () => {
    const source = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
    const errorCodes: Record<string, string> = {
      chainSubmissionFailed: 'chain_submission_failed',
      voucherExhausted: 'voucher_exhausted',
      idempotencyConflict: 'idempotency_conflict',
    };
    const used = [...source.matchAll(/fail\(\s*c,\s*(\d{3}),\s*(?:'([a-z_]+)'|ErrorCodes\.(\w+))/g)].map((m) => ({
      http: Number(m[1]),
      code: m[2] ?? errorCodes[m[3]!]!,
    }));
    assert.ok(used.length >= 10, `found only ${used.length} fail() calls`);
    for (const { http, code } of used) {
      const documented = ERROR_RESPONSES[code as keyof typeof ERROR_RESPONSES];
      assert.ok(documented, `error code ${code} is not in ERROR_RESPONSES`);
      assert.equal(documented.http, http, `${code} is answered with ${http}`);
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
      explorer_url_template: CONFIG.explorerUrlTemplate,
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
    assert.equal(res.headers.get('content-security-policy'), CONSOLE_CSP);
    assert.match(CONSOLE_CSP, /connect-src 'self'/);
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

  it('loads every console file from this origin and embeds no token', () => {
    const files = loadConsoleFiles(packagePath('web'));
    assert.ok(files.has('/assets/js/main.js'));
    for (const [path, file] of files) {
      const text = Buffer.from(file.body).toString('utf8');
      assert.doesNotMatch(text, /(src|href)="https?:\/\//, `${path} loads from another origin`);
      assert.doesNotMatch(text, /\bimport\b[^;\n]*['"]https?:/, `${path} imports from another origin`);
      assert.doesNotMatch(text, /Bearer [A-Za-z0-9-]{16,}/, `${path} embeds a token`);
    }
  });
});
