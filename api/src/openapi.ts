/**
 * OpenAPI 3.1 description of the bridge API, served at GET /openapi.json. The web console renders its
 * API reference from this document, and test/openapi.test.ts checks it against the routes in app.ts.
 */
import type { Config } from './config.js';

export type OpenApiOptions = Pick<Config, 'varaNetwork' | 'programId'>;

const SUBSCAN: Record<string, string> = {
  mainnet: 'https://vara.subscan.io',
  testnet: 'https://vara-testnet.subscan.io',
};

/** Link to the program's account page on Subscan, or null when the network has no Subscan (local). */
export function programExplorerUrl(network: string, programId: string): string | null {
  const base = SUBSCAN[network];
  return base ? `${base}/account/${programId}` : null;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const hex32 = { type: 'string', pattern: '^0x[0-9a-f]{64}$' } as const;
const plainHex32 = { type: 'string', pattern: '^[0-9a-f]{64}$' } as const;
const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] });

/** Example values: the spec section 10 event as recorded in the README's local end-to-end run. */
export const EXAMPLE_EVENT = {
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
const EX_EVENT_ID = '4f4a0764-4e59-47b6-8064-13085081af28';
const EX_HASH = '355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e';
const EX_BLOCK_HASH = '0x5fb3a10a3213c19c79d5d851aa68fa7e06c0471e4787f0fe3ee74058d6a98eba';
const EX_EXTRINSIC = '0x471f504b5bc1308e962d5027674f40eb769918eeaf8f51de8866379e521b3608';
const EX_PROGRAM = '0x08d5107905fbad76706993ccdc0f80474631c075ae1eff17712f00460af2405a';
const EX_EXPLORER = `https://vara.subscan.io/extrinsic/${EX_EXTRINSIC}`;
const EX_CHAIN = {
  block_number: 6,
  block_hash: EX_BLOCK_HASH,
  extrinsic_hash: EX_EXTRINSIC,
  message_id: '0x3a7a6df3d8c9d52544669dcdd32d7325bede819db74c2628bc04b01bff4f9099',
  program_id: EX_PROGRAM,
  explorer_url: EX_EXPLORER,
};

const errorExample = (code: string, message: string, retryable: boolean, extra: Record<string, unknown> = {}) => ({
  status: 'failed',
  code,
  message,
  retryable,
  ...extra,
});

/** Every error the API answers with: HTTP status, `code`, and when it happens. */
export const ERROR_RESPONSES = {
  invalid_payload: {
    http: 400,
    description: 'The body does not match the spec. `details` lists each problem. Do not retry.',
    example: errorExample('invalid_payload', 'payload does not match the saveevent schema', false, {
      details: ['occurred_at: must be an ISO-8601 UTC datetime ending in Z (e.g. 2026-12-02T15:04:12.000Z)'],
    }),
  },
  invalid_request: {
    http: 400,
    description: 'A query parameter is invalid. `details` lists each problem.',
    example: errorExample('invalid_request', 'invalid query parameters', false, {
      details: ['status must be pending, confirmed, finalized or failed'],
    }),
  },
  unauthorized: {
    http: 401,
    description: 'Missing or unknown bearer token.',
    example: errorExample('unauthorized', 'missing or invalid bearer token', false),
  },
  not_found: {
    http: 404,
    description: 'No such event.',
    example: errorExample('not_found', 'event not found', false),
  },
  idempotency_conflict: {
    http: 409,
    description:
      'The idempotency key was already used with a different payload. `payload_hash` is the stored one, `submitted_payload_hash` yours.',
    example: errorExample(
      'idempotency_conflict',
      'this idempotency_key was already used with a different payload',
      false,
      {
        event_id: EX_EVENT_ID,
        idempotency_key: EXAMPLE_EVENT.idempotency_key,
        payload_hash: EX_HASH,
        submitted_payload_hash: '0c5b0e3f9f1d6a7e2b4c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c',
      },
    ),
  },
  rate_limited: {
    http: 429,
    description: 'Too many requests. Wait for the `Retry-After` header (seconds).',
    example: errorExample('rate_limited', 'read rate limit exceeded; retry in 12s', true),
  },
  internal_error: {
    http: 500,
    description: 'Unexpected server error. Safe to retry.',
    example: errorExample('internal_error', 'internal error', true),
  },
  chain_submission_failed: {
    http: 502,
    description:
      'The chain write has not worked yet. The bridge keeps retrying; posting again is safe. `retryable: false` only if the program refused the event.',
    example: errorExample('chain_submission_failed', 'node unreachable', true, {
      event_id: EX_EVENT_ID,
      idempotency_key: EXAMPLE_EVENT.idempotency_key,
      poll_url: `/v1/events/${EX_EVENT_ID}`,
    }),
  },
  chain_query_failed: {
    http: 502,
    description: 'The program state could not be read from the Vara node. Safe to retry.',
    example: errorExample('chain_query_failed', 'could not read program state: node unreachable', true),
  },
  voucher_exhausted: {
    http: 503,
    description:
      'No VARA left to pay gas. Without an `event_id` nothing was stored; with one, the event is stored and will be retried. Posting again is safe.',
    example: errorExample('voucher_exhausted', 'gas funding is exhausted; the issuer wallet needs VARA', true),
  },
  bridge_starting: {
    http: 503,
    description: 'The bridge has just started and has no connection to the Vara node yet. Nothing was stored. Retry.',
    example: errorExample('bridge_starting', 'the bridge is still connecting to the Vara node', true),
  },
} as const;

type ErrorCode = keyof typeof ERROR_RESPONSES;

/** Responses keyed by HTTP status for a list of error codes; codes sharing a status become named examples. */
function errorResponses(codes: ErrorCode[]): Record<string, unknown> {
  const byStatus = new Map<number, ErrorCode[]>();
  for (const code of codes) {
    const http = ERROR_RESPONSES[code].http;
    byStatus.set(http, [...(byStatus.get(http) ?? []), code]);
  }
  const out: Record<string, unknown> = {};
  for (const [http, list] of byStatus) {
    out[String(http)] = {
      description: list.map((code) => `\`${code}\`: ${ERROR_RESPONSES[code].description}`).join('\n\n'),
      ...(http === 429 ? { headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'Seconds' } } } : {}),
      content: {
        'application/json': {
          schema: ref('Error'),
          examples: Object.fromEntries(
            list.map((code) => [code, { summary: code, value: ERROR_RESPONSES[code].example }]),
          ),
        },
      },
    };
  }
  return out;
}

const json = (schema: unknown, example: unknown) => ({ 'application/json': { schema, example } });

const eventIdParam = {
  name: 'event_id',
  in: 'path',
  required: true,
  description: 'The `event_id` returned by `POST /v1/saveevent`.',
  schema: { type: 'string', format: 'uuid' },
  example: EX_EVENT_ID,
};

export function openApiDocument(opts: OpenApiOptions) {
  const programUrl = programExplorerUrl(opts.varaNetwork, opts.programId);
  return {
    openapi: '3.1.0',
    info: {
      title: 'NorIA Vara attestation bridge',
      version: '0.1.0',
      summary: 'Anchors NorIA HR time events on the Vara network and verifies them against program state.',
      description:
        'NorIA posts each HR time event (clock-in, break, clock-out) to the bridge. The bridge hashes it ' +
        '(SHA-256 of RFC 8785 canonical JSON), stores it, and records the hash in a Gear program on Vara with ' +
        'a voucher-paid message. Responses carry the block, extrinsic and explorer link; `/verify` reads the ' +
        'record back from program state and compares hashes.\n\n' +
        'Every `/v1` route needs `Authorization: Bearer <token>`. Errors share one shape: ' +
        '`{ "status": "failed", "code", "message", "retryable" }`.',
    },
    servers: [{ url: '/', description: 'This bridge' }],
    'x-bridge': {
      vara_network: opts.varaNetwork,
      program_id: opts.programId,
      program_explorer_url: programUrl,
    },
    tags: [
      { name: 'Events', description: 'Record, list and read HR time events.' },
      { name: 'Verification', description: 'Check an event against the Vara program state.' },
      { name: 'Operations', description: 'Service health, chain head and gas funding.' },
    ],
    security: [{ bearerAuth: [] }],
    paths: {
      '/v1/saveevent': {
        post: {
          operationId: 'saveEvent',
          tags: ['Events'],
          summary: 'Record a time event',
          description:
            'Validates the event (spec section 3.1), stores it and anchors its hash on Vara. By default the call ' +
            'waits up to 30 s for the event to be in a block and final, then answers `200`. If the time runs out, ' +
            'or with `Prefer: respond-async`, it answers `202 pending` with a `poll_url`.\n\n' +
            'Idempotent: the same `idempotency_key` with the same payload returns the same event; with a different ' +
            'payload it returns `409`. Datetimes must be UTC with a `Z` suffix. Unknown extra fields are kept and hashed. ' +
            'Fields that look like biometric data are rejected.',
          parameters: [
            {
              name: 'Prefer',
              in: 'header',
              required: false,
              description: '`respond-async` answers `202 pending` at once instead of waiting for the chain.',
              schema: { type: 'string', enum: ['respond-async'] },
            },
          ],
          requestBody: {
            required: true,
            content: json(ref('SaveEventRequest'), EXAMPLE_EVENT),
          },
          responses: {
            '200': {
              description: 'Written on chain: `finalized`, or `confirmed` while finality is still pending.',
              content: json(ref('SavedEvent'), {
                status: 'finalized',
                network: 'vara',
                event_id: EX_EVENT_ID,
                idempotency_key: EXAMPLE_EVENT.idempotency_key,
                payload_hash: EX_HASH,
                submitted_at: '2026-12-02T08:16:31.659Z',
                confirmed_at: '2026-12-02T08:16:33.014Z',
                finalized_at: '2026-12-02T08:16:44.070Z',
                chain: EX_CHAIN,
                verification: { merkle_root: null, inclusion_proof: null },
              }),
            },
            '202': {
              description: 'Accepted and still being written. Poll `poll_url` (`GET /v1/events/{event_id}`).',
              content: json(ref('PendingEvent'), {
                status: 'pending',
                network: 'vara',
                event_id: '1d19a117-3730-459c-a517-ab2c0259da3c',
                idempotency_key: 'noria:hr:time_entry:99103:v1',
                payload_hash: '8c3c1a7e3f4b2d6a9e0f1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60',
                poll_url: '/v1/events/1d19a117-3730-459c-a517-ab2c0259da3c',
              }),
            },
            ...errorResponses([
              'invalid_payload',
              'unauthorized',
              'idempotency_conflict',
              'rate_limited',
              'internal_error',
              'chain_submission_failed',
              'voucher_exhausted',
              'bridge_starting',
            ]),
          },
        },
      },
      '/v1/events': {
        get: {
          operationId: 'listEvents',
          tags: ['Events'],
          summary: 'List events',
          description: 'Events from the bridge index, newest first, with the spec filters and cursor paging.',
          parameters: [
            {
              name: 'time_entry_id',
              in: 'query',
              description: 'NorIA `TimeEntry.id`.',
              schema: { type: 'integer', minimum: 0 },
            },
            { name: 'idempotency_key', in: 'query', description: 'Exact match.', schema: { type: 'string' } },
            {
              name: 'employee_user_id',
              in: 'query',
              description: 'NorIA employee `user_id`.',
              schema: { type: 'string' },
            },
            { name: 'tenant_id', in: 'query', description: 'Tenant.', schema: { type: 'string' } },
            {
              name: 'from',
              in: 'query',
              description: 'Earliest `occurred_at`: a date (`2026-12-02`) or a datetime with offset.',
              schema: { type: 'string' },
            },
            {
              name: 'to',
              in: 'query',
              description: 'Latest `occurred_at`. A date includes that whole day.',
              schema: { type: 'string' },
            },
            {
              name: 'status',
              in: 'query',
              description: 'Public event status.',
              schema: { type: 'string', enum: ['pending', 'confirmed', 'finalized', 'failed'] },
            },
            { name: 'network', in: 'query', description: 'Always `vara`.', schema: { type: 'string', enum: ['vara'] } },
            {
              name: 'limit',
              in: 'query',
              description: 'Page size.',
              schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
            },
            {
              name: 'cursor',
              in: 'query',
              description: 'The `next_cursor` of the previous page.',
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': {
              description: 'One page of events. `next_cursor` is null on the last page.',
              content: json(ref('EventList'), {
                results: [
                  {
                    event_id: EX_EVENT_ID,
                    status: 'finalized',
                    idempotency_key: EXAMPLE_EVENT.idempotency_key,
                    payload_hash: EX_HASH,
                    tenant_id: 'vann-sport-pueblito',
                    time_entry_id: 99102,
                    employee_user_id: '441',
                    event_kind: 'time_punch',
                    event_type: 'break_start',
                    occurred_at: '2026-12-02T15:04:12.000Z',
                    chain: { block_number: 6, extrinsic_hash: EX_EXTRINSIC, explorer_url: EX_EXPLORER },
                  },
                ],
                next_cursor: null,
              }),
            },
            ...errorResponses(['invalid_request', 'unauthorized', 'rate_limited', 'internal_error', 'bridge_starting']),
          },
        },
      },
      '/v1/events/{event_id}': {
        get: {
          operationId: 'getEvent',
          tags: ['Events'],
          summary: 'Get one event',
          description:
            'The stored event with its chain references, the on-chain fields, the original payload, the number of ' +
            'attempts and the last error. Use it as the `poll_url`.',
          parameters: [eventIdParam],
          responses: {
            '200': {
              description: 'The event.',
              content: json(ref('EventDetail'), {
                status: 'finalized',
                network: 'vara',
                vara_network: 'mainnet',
                event_id: EX_EVENT_ID,
                idempotency_key: EXAMPLE_EVENT.idempotency_key,
                payload_hash: EX_HASH,
                tenant_id: 'vann-sport-pueblito',
                time_entry_id: 99102,
                employee_user_id: '441',
                event_kind: 'time_punch',
                event_type: 'break_start',
                occurred_at: '2026-12-02T15:04:12.000Z',
                recorded_at: '2026-12-02T15:04:12.450Z',
                submitted_at: '2026-12-02T08:16:31.659Z',
                confirmed_at: '2026-12-02T08:16:33.014Z',
                finalized_at: '2026-12-02T08:16:44.070Z',
                chain: EX_CHAIN,
                onchain: {
                  seq: 1,
                  anchored_at_block: 6,
                  gear_block_height: 6,
                  employee_id_hash: 'bb86af1402155f7e449501fad4e236415051f804019dda4db630c2eda6659d5c',
                  event_type_code: 259,
                  occurred_at_unix: 1796223852,
                },
                verification: { merkle_root: null, inclusion_proof: null },
                attempts: 1,
                error: null,
                payload: EXAMPLE_EVENT,
              }),
            },
            ...errorResponses(['unauthorized', 'not_found', 'rate_limited', 'internal_error', 'bridge_starting']),
          },
        },
      },
      '/v1/events/{event_id}/verify': {
        get: {
          operationId: 'verifyEvent',
          tags: ['Verification'],
          summary: 'Verify an event on chain',
          description:
            'Reads the record from the program state (Sails query `Attest/GetRecord`) at the latest finalized block ' +
            'and compares it with a fresh hash of the stored payload. `valid` is `true` only when every check passes.',
          parameters: [eventIdParam],
          responses: {
            '200': {
              description: 'The verification result (also when `valid` is false).',
              content: json(ref('VerifyResult'), {
                valid: true,
                payload_hash_on_chain: EX_HASH,
                payload_hash_recomputed: EX_HASH,
                anchored_at_block: 6,
                program_state_root: '0xb88947968e2e37b34e17a071a5c8d818096a75d1d6baddf413863be36e4f46c9',
                gear_block_height: 6,
                notes: `Program ${EX_PROGRAM} read with the Sails query Attest/GetRecord at finalized block #6. The on-chain payload hash equals the SHA-256 recomputed from the stored payload (RFC 8785 canonical JSON).`,
                event_id: EX_EVENT_ID,
                idempotency_key: EXAMPLE_EVENT.idempotency_key,
                program_id: EX_PROGRAM,
                vara_network: 'mainnet',
                explorer_url: EX_EXPLORER,
                checked_at_block: { number: 6, hash: EX_BLOCK_HASH },
                checks: {
                  stored_hash_matches_payload: true,
                  onchain_record_found: true,
                  chain_hash_matches_payload: true,
                  employee_id_hash_matches: true,
                  event_type_code_matches: true,
                  occurred_at_matches: true,
                  anchored_block_matches_gear_height: true,
                },
                onchain_record: {
                  seq: 1,
                  payload_hash: `0x${EX_HASH}`,
                  occurred_at_unix: 1796223852,
                  employee_id_hash: '0xbb86af1402155f7e449501fad4e236415051f804019dda4db630c2eda6659d5c',
                  event_type_code: 259,
                  recorded_at_block: 6,
                  recorded_at_ms: 1796199393004,
                },
              }),
            },
            ...errorResponses([
              'unauthorized',
              'not_found',
              'rate_limited',
              'internal_error',
              'chain_query_failed',
              'bridge_starting',
            ]),
          },
        },
      },
      '/v1/status': {
        get: {
          operationId: 'getStatus',
          tags: ['Operations'],
          summary: 'Service and funding status',
          description:
            'Gas mode, the connection to the Vara node (`chain`), issuer and voucher balances, whether funding is ' +
            'low or exhausted, the queue by status, the latest and finalized block, and the number of records in ' +
            'the program. Point monitoring at it. It answers also while the bridge is starting or the node is ' +
            'unreachable: `chain.connected` is then `false` and the block and record fields are absent.',
          responses: {
            '200': {
              description: 'Current status.',
              content: json(ref('Status'), {
                service: 'noria-vara-attest',
                vara_network: 'mainnet',
                program_id: EX_PROGRAM,
                accepting_events: true,
                queue: { finalized: 1011 },
                gas_payment_mode: 'voucher',
                chain: {
                  connected: true,
                  last_ok_at: '2026-12-02T08:20:03.000Z',
                  unhealthy_since: null,
                  reconnects: 0,
                  last_error: null,
                },
                funding: {
                  mode: 'voucher',
                  issuer: 'kGkLEU3e3XXkJp2WK4eNpVmSab5xUNL9QtmLPh8QfCL2EgotW',
                  spender: 'kGh9rk6BFzcLZ7dBQ5JHyw8c8E4d5YxXhJk1z2iKqbo5HVfAJ',
                  issuer_balance_vara: '2400.5',
                  issuer_reserve_vara: '10',
                  voucher_id: '0x6c9a3b2e1f0d4c5b6a7980e1f2d3c4b5a69788e9f0a1b2c3d4e5f6a7b8c9d0e1',
                  voucher_balance_vara: '287.3',
                  voucher_expires_at_block: 412345,
                  current_block: 9145,
                  exhausted: false,
                  low_balance: false,
                  last_error: null,
                  checked_at: '2026-12-02T08:20:00.000Z',
                },
                inflight: 0,
                best_block: 9147,
                finalized_block: 9145,
                program_records: 1011,
              }),
            },
            ...errorResponses(['unauthorized', 'rate_limited', 'internal_error']),
          },
        },
      },
      '/health': {
        get: {
          operationId: 'getHealth',
          tags: ['Operations'],
          summary: 'Health check',
          description: 'Answers `200` when the database is reachable. Needs no token.',
          security: [],
          responses: {
            '200': { description: 'Healthy.', content: json(ref('Health'), { status: 'ok' }) },
            '503': {
              description: 'The database is unreachable.',
              content: json(ref('Health'), { status: 'degraded', database: 'unreachable' }),
            },
          },
        },
      },
      '/openapi.json': {
        get: {
          operationId: 'getOpenApi',
          tags: ['Operations'],
          summary: 'This OpenAPI document',
          description: 'The OpenAPI 3.1 description of this API. Needs no token.',
          security: [],
          responses: {
            '200': {
              description: 'The OpenAPI document.',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'One of the tokens in the bridge `API_TOKENS` setting.',
        },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['status', 'code', 'message', 'retryable'],
          properties: {
            status: { const: 'failed' },
            code: { type: 'string', enum: Object.keys(ERROR_RESPONSES) },
            message: { type: 'string' },
            retryable: { type: 'boolean' },
            details: { type: 'array', items: { type: 'string' } },
            event_id: { type: 'string', format: 'uuid' },
            idempotency_key: { type: 'string' },
            poll_url: { type: 'string' },
            payload_hash: plainHex32,
            submitted_payload_hash: plainHex32,
          },
        },
        SaveEventRequest: {
          type: 'object',
          description: 'Spec section 3.1. Extra fields are allowed, kept and hashed.',
          required: [
            'idempotency_key',
            'network',
            'event_kind',
            'occurred_at',
            'recorded_at',
            'tenant_id',
            'employee',
            'time_entry_id',
            'event_type',
            'source',
            'record_status',
            'is_void',
          ],
          additionalProperties: true,
          properties: {
            idempotency_key: { type: 'string', minLength: 1, description: 'At most 128 UTF-8 bytes.' },
            network: { const: 'vara' },
            event_kind: {
              type: 'string',
              enum: ['time_punch', 'time_punch_void', 'reader_access_mark', 'schedule_publish', 'schedule_amendment'],
            },
            occurred_at: { type: 'string', format: 'date-time', description: 'UTC, ending in `Z`.' },
            recorded_at: { type: 'string', format: 'date-time', description: 'UTC, ending in `Z`.' },
            tenant_id: { type: 'string', minLength: 1, maxLength: 256 },
            operating_unit_id: { type: ['integer', 'null'], minimum: 0 },
            employee: {
              type: 'object',
              required: ['user_id', 'display_name'],
              additionalProperties: true,
              properties: {
                user_id: {
                  anyOf: [
                    { type: 'integer', minimum: 0 },
                    { type: 'string', minLength: 1 },
                  ],
                },
                employee_number: { type: ['string', 'null'], maxLength: 256 },
                display_name: { type: 'string', maxLength: 512 },
              },
            },
            time_entry_id: { type: 'integer', minimum: 0 },
            event_type: {
              type: 'string',
              description:
                'For example `clock_in`, `clock_out`, `break_start`, `break_end`, `entrada`, `salida`, `salida_descanso`, `entrada_descanso`.',
            },
            source: { type: 'string', minLength: 1, maxLength: 256 },
            device: nullable({
              type: 'object',
              additionalProperties: true,
              properties: {
                device_id: { anyOf: [{ type: 'integer' }, { type: 'string' }, { type: 'null' }] },
                device_code: { type: ['string', 'null'] },
                device_name: { type: ['string', 'null'] },
              },
            }),
            record_status: { type: 'string', enum: ['active', 'replaced'] },
            is_void: { type: 'boolean' },
            void_reason: { type: ['string', 'null'] },
            replaces_time_entry_id: { type: ['integer', 'null'] },
            metadata: { type: ['object', 'null'] },
          },
        },
        ChainRef: {
          type: 'object',
          properties: {
            block_number: { type: ['integer', 'null'] },
            block_hash: nullable(hex32),
            extrinsic_hash: nullable(hex32),
            message_id: nullable(hex32),
            program_id: hex32,
            explorer_url: { type: ['string', 'null'], format: 'uri' },
          },
        },
        Verification: {
          type: 'object',
          description: 'Always null: each event is its own message, so there is no batch Merkle tree.',
          properties: { merkle_root: { type: 'null' }, inclusion_proof: { type: 'null' } },
        },
        SavedEvent: {
          type: 'object',
          required: ['status', 'event_id', 'idempotency_key', 'payload_hash', 'chain'],
          properties: {
            status: { type: 'string', enum: ['confirmed', 'finalized'] },
            network: { const: 'vara' },
            event_id: { type: 'string', format: 'uuid' },
            idempotency_key: { type: 'string' },
            payload_hash: plainHex32,
            submitted_at: { type: ['string', 'null'], format: 'date-time' },
            confirmed_at: { type: ['string', 'null'], format: 'date-time' },
            finalized_at: { type: ['string', 'null'], format: 'date-time' },
            chain: ref('ChainRef'),
            verification: ref('Verification'),
          },
        },
        PendingEvent: {
          type: 'object',
          required: ['status', 'event_id', 'poll_url'],
          properties: {
            status: { const: 'pending' },
            network: { const: 'vara' },
            event_id: { type: 'string', format: 'uuid' },
            idempotency_key: { type: 'string' },
            payload_hash: plainHex32,
            poll_url: { type: 'string' },
          },
        },
        EventListItem: {
          type: 'object',
          properties: {
            event_id: { type: 'string', format: 'uuid' },
            status: { type: 'string', enum: ['pending', 'confirmed', 'finalized', 'failed'] },
            idempotency_key: { type: 'string' },
            payload_hash: plainHex32,
            tenant_id: { type: 'string' },
            time_entry_id: { type: 'integer' },
            employee_user_id: { type: 'string' },
            event_kind: { type: 'string' },
            event_type: { type: 'string' },
            occurred_at: { type: 'string', format: 'date-time' },
            chain: {
              type: 'object',
              properties: {
                block_number: { type: ['integer', 'null'] },
                extrinsic_hash: nullable(hex32),
                explorer_url: { type: ['string', 'null'] },
              },
            },
          },
        },
        EventList: {
          type: 'object',
          required: ['results', 'next_cursor'],
          properties: {
            results: { type: 'array', items: ref('EventListItem') },
            next_cursor: { type: ['string', 'null'] },
          },
        },
        EventDetail: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['pending', 'confirmed', 'finalized', 'failed'] },
            network: { const: 'vara' },
            vara_network: { type: 'string', enum: ['local', 'testnet', 'mainnet'] },
            event_id: { type: 'string', format: 'uuid' },
            idempotency_key: { type: 'string' },
            payload_hash: plainHex32,
            tenant_id: { type: 'string' },
            time_entry_id: { type: 'integer' },
            employee_user_id: { type: 'string' },
            event_kind: { type: 'string' },
            event_type: { type: 'string' },
            occurred_at: { type: 'string', format: 'date-time' },
            recorded_at: { type: 'string', format: 'date-time' },
            submitted_at: { type: ['string', 'null'], format: 'date-time' },
            confirmed_at: { type: ['string', 'null'], format: 'date-time' },
            finalized_at: { type: ['string', 'null'], format: 'date-time' },
            chain: ref('ChainRef'),
            onchain: {
              type: 'object',
              properties: {
                seq: { type: ['integer', 'null'] },
                anchored_at_block: {
                  type: ['integer', 'null'],
                  description: 'Block number the record was written in.',
                },
                gear_block_height: { type: ['integer', 'null'], description: "Gear's block counter at that block." },
                employee_id_hash: plainHex32,
                event_type_code: { type: 'integer' },
                occurred_at_unix: { type: 'integer' },
              },
            },
            verification: ref('Verification'),
            attempts: { type: 'integer' },
            error: nullable({
              type: 'object',
              properties: { code: { type: 'string' }, message: { type: ['string', 'null'] } },
            }),
            payload: ref('SaveEventRequest'),
          },
        },
        VerifyResult: {
          type: 'object',
          required: ['valid', 'checks'],
          properties: {
            valid: { type: 'boolean' },
            payload_hash_on_chain: nullable(plainHex32),
            payload_hash_recomputed: plainHex32,
            anchored_at_block: { type: ['integer', 'null'] },
            program_state_root: nullable(hex32),
            gear_block_height: { type: ['integer', 'null'] },
            notes: { type: 'string' },
            event_id: { type: 'string', format: 'uuid' },
            idempotency_key: { type: 'string' },
            program_id: hex32,
            vara_network: { type: 'string' },
            explorer_url: { type: ['string', 'null'] },
            checked_at_block: {
              type: 'object',
              properties: { number: { type: 'integer' }, hash: hex32 },
            },
            checks: {
              type: 'object',
              additionalProperties: { type: 'boolean' },
              properties: {
                stored_hash_matches_payload: { type: 'boolean' },
                onchain_record_found: { type: 'boolean' },
                chain_hash_matches_payload: { type: 'boolean' },
                employee_id_hash_matches: { type: 'boolean' },
                event_type_code_matches: { type: 'boolean' },
                occurred_at_matches: { type: 'boolean' },
                anchored_block_matches_gear_height: { type: 'boolean' },
              },
            },
            onchain_record: nullable({
              type: 'object',
              properties: {
                seq: { type: 'integer' },
                payload_hash: hex32,
                occurred_at_unix: { type: 'integer' },
                employee_id_hash: hex32,
                event_type_code: { type: 'integer' },
                recorded_at_block: { type: 'integer' },
                recorded_at_ms: { type: 'integer' },
              },
            }),
          },
        },
        Status: {
          type: 'object',
          properties: {
            service: { const: 'noria-vara-attest' },
            vara_network: { type: 'string' },
            program_id: hex32,
            accepting_events: { type: 'boolean' },
            queue: {
              type: 'object',
              description: 'Events by internal status: queued, submitting, confirmed, finalized, failed.',
              additionalProperties: { type: 'integer' },
            },
            gas_payment_mode: { type: 'string', enum: ['voucher', 'direct'] },
            chain: {
              type: 'object',
              description: 'The connection to the Vara node. Absent only together with `status_error`.',
              properties: {
                connected: { type: 'boolean', description: 'False while the node does not answer.' },
                last_ok_at: {
                  type: ['string', 'null'],
                  format: 'date-time',
                  description: 'Last time the node answered a probe; null before the first connection.',
                },
                unhealthy_since: {
                  type: ['string', 'null'],
                  format: 'date-time',
                  description: 'Since when the node has not answered; null while connected.',
                },
                reconnects: {
                  type: 'integer',
                  description: 'How many times the connection was rebuilt since the process started.',
                },
                last_error: {
                  type: ['string', 'null'],
                  description:
                    'A fixed text while the node does not answer, else null. The cause is only in the bridge log.',
                },
              },
            },
            funding: {
              type: 'object',
              description:
                'Absent until the first connection to the node. While the node is unreachable these are the last ' +
                'values read and are stale: `last_error` is set and `checked_at` is the time of the last attempt.',
              properties: {
                mode: { type: 'string', enum: ['voucher', 'direct'] },
                issuer: { type: 'string' },
                spender: { type: 'string' },
                issuer_balance_vara: { type: ['string', 'null'] },
                issuer_reserve_vara: {
                  type: 'string',
                  description: 'VARA the issuer always keeps; only its balance above this pays for events.',
                },
                voucher_id: { type: ['string', 'null'] },
                voucher_balance_vara: { type: ['string', 'null'] },
                voucher_expires_at_block: { type: ['integer', 'null'] },
                current_block: { type: ['integer', 'null'] },
                exhausted: { type: 'boolean' },
                low_balance: { type: 'boolean' },
                last_error: { type: ['string', 'null'] },
                checked_at: { type: ['string', 'null'], format: 'date-time' },
              },
            },
            inflight: { type: 'integer', description: 'Absent until the first connection to the node.' },
            best_block: { type: 'integer', description: 'Absent while `chain.connected` is false.' },
            finalized_block: { type: 'integer', description: 'Absent while `chain.connected` is false.' },
            program_records: { type: 'integer', description: 'Absent while `chain.connected` is false.' },
            status_error: {
              type: 'string',
              description:
                'A fixed text, set when reading the status details failed; `gas_payment_mode`, `chain`, ' +
                '`funding`, `inflight` and the block and record fields are then absent. The cause is only in ' +
                'the bridge log.',
            },
          },
        },
        Health: {
          type: 'object',
          properties: { status: { type: 'string', enum: ['ok', 'degraded'] }, database: { type: 'string' } },
        },
      },
    },
  };
}
