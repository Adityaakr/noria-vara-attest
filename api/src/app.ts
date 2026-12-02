import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { employeeIdHash, eventTypeCode, payloadHash, unixSeconds } from './canonical.js';
import type { OnchainRecord } from './chain.js';
import type { Config } from './config.js';
import { mountConsole, type ConsoleFile } from './console.js';
import type { DbStatus, EventRow, EventStore, ListFilters } from './db.js';
import { ErrorCodes, type DispatcherLike } from './dispatcher.js';
import { RateLimiter, decodeCursor, encodeCursor, matchToken } from './http-util.js';
import { errorMessage, log } from './log.js';
import { openApiDocument } from './openapi.js';
import { ValidationError, isCalendarDatetime, parseSaveEvent } from './validation.js';

/** Reads program state for /verify. */
export interface Verifier {
  readRecord(
    programId: string,
    idempotencyKey: string,
  ): Promise<{ record: OnchainRecord | null; block: { number: number; hash: string } }>;
  /** Hash, state root and Gear block counter (pallet-gear `BlockNumber`) of block `blockNumber`. */
  blockAt(blockNumber: number): Promise<{ hash: string; state_root: string; gear_block_height: number }>;
}

export interface FundingLike {
  canAccept(): boolean;
}

export interface AppDeps {
  config: Pick<
    Config,
    | 'apiTokens'
    | 'varaNetwork'
    | 'programId'
    | 'explorerUrlTemplate'
    | 'employeeIdHashSecret'
    | 'saveWaitTimeoutMs'
    | 'rateLimitWritesPerMinute'
    | 'rateLimitReadsPerMinute'
  >;
  store: EventStore;
  dispatcher: DispatcherLike;
  funding: FundingLike;
  verifier: Verifier;
  /** Extra operational data for GET /v1/status. */
  statusInfo?: () => Promise<Record<string, unknown>>;
  /** Web console files (see console.ts), served at `/`. Omitted: no console. */
  consoleFiles?: Map<string, ConsoleFile>;
  /**
   * False until the bridge has its first Vara connection. Until then every /v1 route except
   * /v1/status answers 503 `bridge_starting`.
   */
  ready?: () => boolean;
}

type Env = { Variables: { client: string } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export function publicStatus(status: DbStatus): 'pending' | 'confirmed' | 'finalized' | 'failed' {
  return status === 'queued' || status === 'submitting' ? 'pending' : status;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function explorerUrl(
  template: string | null,
  row: Pick<EventRow, 'extrinsic_hash' | 'block_hash' | 'block_number'>,
): string | null {
  if (!template || !row.block_hash || !row.extrinsic_hash) return null;
  return template
    .replaceAll('{extrinsic_hash}', row.extrinsic_hash)
    .replaceAll('{block_hash}', row.block_hash)
    .replaceAll('{block_number}', String(row.block_number));
}

function chainRef(row: EventRow, template: string | null) {
  return {
    block_number: row.block_number,
    block_hash: row.block_hash,
    extrinsic_hash: row.block_hash ? row.extrinsic_hash : null,
    message_id: row.message_id,
    program_id: row.program_id,
    explorer_url: explorerUrl(template, row),
  };
}

/** Response body for a saved event (spec section 5.1 / 5.2). */
export function presentSaved(row: EventRow, template: string | null) {
  const status = publicStatus(row.status);
  if (status === 'pending') {
    return {
      status,
      network: row.network,
      event_id: row.event_id,
      idempotency_key: row.idempotency_key,
      payload_hash: row.payload_hash,
      poll_url: `/v1/events/${row.event_id}`,
    };
  }
  return {
    status,
    network: row.network,
    event_id: row.event_id,
    idempotency_key: row.idempotency_key,
    payload_hash: row.payload_hash,
    submitted_at: iso(row.submitted_at),
    confirmed_at: iso(row.confirmed_at),
    finalized_at: iso(row.finalized_at),
    chain: chainRef(row, template),
    verification: { merkle_root: null, inclusion_proof: null },
  };
}

/** Full representation for GET /v1/events/{id}. */
export function presentDetail(row: EventRow, template: string | null) {
  return {
    status: publicStatus(row.status),
    network: row.network,
    vara_network: row.vara_network,
    event_id: row.event_id,
    idempotency_key: row.idempotency_key,
    payload_hash: row.payload_hash,
    tenant_id: row.tenant_id,
    time_entry_id: row.time_entry_id,
    employee_user_id: row.employee_user_id,
    event_kind: row.event_kind,
    event_type: row.event_type,
    occurred_at: iso(row.occurred_at),
    recorded_at: iso(row.recorded_at),
    submitted_at: iso(row.submitted_at),
    confirmed_at: iso(row.confirmed_at),
    finalized_at: iso(row.finalized_at),
    chain: chainRef(row, template),
    onchain: {
      seq: row.onchain_seq,
      anchored_at_block: row.anchored_block,
      gear_block_height: row.gear_block_height,
      employee_id_hash: row.employee_id_hash,
      event_type_code: row.event_type_code,
      occurred_at_unix: unixSeconds(row.occurred_at.toISOString()),
    },
    verification: { merkle_root: null, inclusion_proof: null },
    attempts: row.attempts,
    error: row.error_code ? { code: row.error_code, message: row.last_error } : null,
    payload: row.payload,
  };
}

/** Compact representation for GET /v1/events (spec section 6.2). */
export function presentListItem(row: EventRow, template: string | null) {
  return {
    event_id: row.event_id,
    status: publicStatus(row.status),
    idempotency_key: row.idempotency_key,
    payload_hash: row.payload_hash,
    tenant_id: row.tenant_id,
    time_entry_id: row.time_entry_id,
    employee_user_id: row.employee_user_id,
    event_kind: row.event_kind,
    event_type: row.event_type,
    occurred_at: iso(row.occurred_at),
    chain: {
      block_number: row.block_number,
      extrinsic_hash: row.block_hash ? row.extrinsic_hash : null,
      explorer_url: explorerUrl(template, row),
    },
  };
}

function fail(
  c: Context,
  http: ContentfulStatusCode,
  code: string,
  message: string,
  retryable: boolean,
  extra: Record<string, unknown> = {},
) {
  return c.json({ status: 'failed', code, message, retryable, ...extra }, http);
}

export function createApp(deps: AppDeps): Hono<Env> {
  const { config, store, dispatcher, funding, verifier } = deps;
  const writeLimiter = new RateLimiter(config.rateLimitWritesPerMinute);
  const readLimiter = new RateLimiter(config.rateLimitReadsPerMinute);
  const template = config.explorerUrlTemplate;
  const app = new Hono<Env>();

  app.onError((err, c) => {
    log.error('unhandled request error', { path: c.req.path, error: errorMessage(err) });
    return fail(c, 500, 'internal_error', 'internal error', true);
  });
  app.notFound((c) => fail(c, 404, 'not_found', 'route not found', false));

  app.get('/health', async (c) => {
    try {
      await store.pool.query('SELECT 1');
      return c.json({ status: 'ok' });
    } catch {
      return c.json({ status: 'degraded', database: 'unreachable' }, 503);
    }
  });

  const openApi = openApiDocument(config);
  app.get('/openapi.json', (c) => c.json(openApi));
  if (deps.consoleFiles) mountConsole(app, deps.consoleFiles);

  app.use('/v1/*', async (c, next) => {
    const client = matchToken(c.req.header('authorization'), config.apiTokens);
    if (!client) return fail(c, 401, 'unauthorized', 'missing or invalid bearer token', false);
    c.set('client', client);
    if (deps.ready && !deps.ready() && c.req.path !== '/v1/status') {
      return fail(c, 503, 'bridge_starting', 'the bridge is still connecting to the Vara node', true);
    }
    if (c.req.method === 'GET') {
      const wait = readLimiter.take(client);
      if (wait > 0) {
        c.header('Retry-After', String(wait));
        return fail(c, 429, 'rate_limited', `read rate limit exceeded; retry in ${wait}s`, true);
      }
    }
    await next();
  });

  /**
   * Waits for the event to settle (or the timeout), then answers with its current state.
   * `Prefer: respond-async` (RFC 7240) skips the wait and answers 202 right away.
   */
  async function settle(c: Context, row: EventRow) {
    const async = /\brespond-async\b/i.test(c.req.header('prefer') ?? '');
    const waiting = dispatcher.waitForOutcome(row.event_id, async ? 0 : config.saveWaitTimeoutMs);
    dispatcher.kick();
    await waiting;
    return respondState(c, (await store.getById(row.event_id)) ?? row);
  }

  function respondState(c: Context, row: EventRow) {
    const ref = {
      event_id: row.event_id,
      idempotency_key: row.idempotency_key,
      poll_url: `/v1/events/${row.event_id}`,
    };
    if (row.status === 'confirmed' || row.status === 'finalized') return c.json(presentSaved(row, template), 200);
    if (row.status === 'failed') {
      if (row.error_code === ErrorCodes.idempotencyConflict) {
        return fail(c, 409, ErrorCodes.idempotencyConflict, row.last_error ?? 'idempotency conflict', false, ref);
      }
      return fail(
        c,
        502,
        ErrorCodes.chainSubmissionFailed,
        row.last_error ?? 'chain submission failed',
        row.error_code !== ErrorCodes.programRejected,
        ref,
      );
    }
    if (row.status === 'queued' && row.error_code === ErrorCodes.voucherExhausted) {
      return fail(c, 503, ErrorCodes.voucherExhausted, row.last_error ?? 'gas voucher exhausted', true, ref);
    }
    if (row.status === 'queued' && row.error_code && row.error_code !== 'reorg') {
      return fail(c, 502, ErrorCodes.chainSubmissionFailed, row.last_error ?? 'chain submission failed', true, ref);
    }
    return c.json(presentSaved(row, template), 202);
  }

  app.post(
    '/v1/saveevent',
    bodyLimit({
      maxSize: 256 * 1024,
      onError: (c) => fail(c, 400, 'invalid_payload', 'body is larger than 256 KiB', false),
    }),
    async (c) => {
      let body: unknown;
      try {
        body = JSON.parse(await c.req.text());
      } catch {
        return fail(c, 400, 'invalid_payload', 'body is not valid JSON', false);
      }
      let event;
      try {
        event = parseSaveEvent(body);
      } catch (err) {
        if (err instanceof ValidationError) {
          return fail(c, 400, 'invalid_payload', err.message, false, { details: err.details });
        }
        throw err;
      }

      const wait = writeLimiter.take(`tenant:${event.tenant_id}`);
      if (wait > 0) {
        c.header('Retry-After', String(wait));
        return fail(
          c,
          429,
          'rate_limited',
          `rate limit for tenant ${event.tenant_id} exceeded; retry in ${wait}s`,
          true,
        );
      }

      const hash = payloadHash(body);
      const existing = await store.getByKey(event.idempotency_key);
      if (existing) return respondExisting(c, existing, hash);

      if (!funding.canAccept()) {
        return fail(
          c,
          503,
          ErrorCodes.voucherExhausted,
          'gas funding is exhausted; the issuer wallet needs VARA',
          true,
        );
      }

      const { created, row } = await store.insertOrGet({
        event_id: randomUUID(),
        idempotency_key: event.idempotency_key,
        tenant_id: event.tenant_id,
        network: event.network,
        vara_network: config.varaNetwork,
        event_kind: event.event_kind,
        event_type: event.event_type,
        event_type_code: eventTypeCode(event.event_kind, event.event_type),
        time_entry_id: event.time_entry_id,
        employee_user_id: String(event.employee.user_id),
        employee_id_hash: employeeIdHash(config.employeeIdHashSecret, event.tenant_id, event.employee.user_id),
        occurred_at: new Date(event.occurred_at),
        recorded_at: new Date(event.recorded_at),
        payload: body as Record<string, unknown>,
        payload_hash: hash,
        program_id: config.programId,
      });
      if (!created) return respondExisting(c, row, hash);
      log.info('event accepted', {
        event_id: row.event_id,
        idempotency_key: row.idempotency_key,
        tenant_id: row.tenant_id,
      });
      return settle(c, row);
    },
  );

  async function respondExisting(c: Context, row: EventRow, hash: string) {
    if (row.payload_hash !== hash) {
      return fail(
        c,
        409,
        ErrorCodes.idempotencyConflict,
        'this idempotency_key was already used with a different payload',
        false,
        {
          event_id: row.event_id,
          idempotency_key: row.idempotency_key,
          payload_hash: row.payload_hash,
          submitted_payload_hash: hash,
        },
      );
    }
    if (row.status === 'confirmed' || row.status === 'finalized') return c.json(presentSaved(row, template), 200);
    if (row.status === 'failed') {
      // Conflicts and program rejections are final; other failures ran out of retries and can be revived.
      if (row.error_code === ErrorCodes.idempotencyConflict || row.error_code === ErrorCodes.programRejected) {
        return respondState(c, row);
      }
      if (!funding.canAccept()) {
        return fail(
          c,
          503,
          ErrorCodes.voucherExhausted,
          'gas funding is exhausted; the issuer wallet needs VARA',
          true,
          {
            event_id: row.event_id,
            idempotency_key: row.idempotency_key,
            poll_url: `/v1/events/${row.event_id}`,
          },
        );
      }
      await store.revive(row.event_id);
    }
    return settle(c, row);
  }

  app.get('/v1/events', async (c) => {
    const q = c.req.query();
    const filters: ListFilters = { limit: 50 };
    const problems: string[] = [];

    if (q['limit'] !== undefined) {
      const limit = Number(q['limit']);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) problems.push('limit must be an integer from 1 to 200');
      else filters.limit = limit;
    }
    if (q['cursor'] !== undefined) {
      const seq = decodeCursor(q['cursor']);
      if (seq === null) problems.push('cursor is invalid');
      else filters.beforeSeq = seq;
    }
    if (q['time_entry_id'] !== undefined) {
      const id = Number(q['time_entry_id']);
      if (!Number.isSafeInteger(id) || id < 0) problems.push('time_entry_id must be a non-negative integer');
      else filters.time_entry_id = id;
    }
    for (const key of ['idempotency_key', 'employee_user_id', 'tenant_id', 'network'] as const) {
      if (q[key] !== undefined) filters[key] = q[key];
    }
    if (q['status'] !== undefined) {
      const map: Record<string, DbStatus[]> = {
        pending: ['queued', 'submitting'],
        confirmed: ['confirmed'],
        finalized: ['finalized'],
        failed: ['failed'],
      };
      const statuses = map[q['status']];
      if (!statuses) problems.push('status must be pending, confirmed, finalized or failed');
      else filters.statuses = statuses;
    }
    for (const bound of ['from', 'to'] as const) {
      const raw = q[bound];
      if (raw === undefined) continue;
      if (!DATE_ONLY.test(raw) && !DATETIME.test(raw)) {
        problems.push(`${bound} must be an ISO date (2026-12-02) or datetime (2026-12-02T15:04:12Z)`);
        continue;
      }
      const date = new Date(DATE_ONLY.test(raw) ? `${raw}T00:00:00Z` : raw);
      if (!isCalendarDatetime(raw) || Number.isNaN(date.getTime())) {
        problems.push(`${bound} is not a valid date`);
        continue;
      }
      if (bound === 'from') filters.from = date;
      else if (DATE_ONLY.test(raw)) {
        filters.to = new Date(date.getTime() + 86_400_000); // whole day included
        filters.toExclusive = true;
      } else filters.to = date;
    }
    if (problems.length > 0) {
      return fail(c, 400, 'invalid_request', 'invalid query parameters', false, { details: problems });
    }

    const rows = await store.list(filters);
    const last = rows[rows.length - 1];
    return c.json({
      results: rows.map((r) => presentListItem(r, template)),
      next_cursor: rows.length === filters.limit && last ? encodeCursor(last.seq) : null,
    });
  });

  app.get('/v1/events/:id', async (c) => {
    const id = c.req.param('id');
    const row = UUID.test(id) ? await store.getById(id) : null;
    if (!row) return fail(c, 404, 'not_found', 'event not found', false);
    return c.json(presentDetail(row, template));
  });

  app.get('/v1/events/:id/verify', async (c) => {
    const id = c.req.param('id');
    const row = UUID.test(id) ? await store.getById(id) : null;
    if (!row) return fail(c, 404, 'not_found', 'event not found', false);

    const recomputed = payloadHash(row.payload);
    const expected = {
      payload_hash: `0x${recomputed}`,
      employee_id_hash: `0x${employeeIdHash(config.employeeIdHashSecret, row.tenant_id, row.employee_user_id)}`,
      event_type_code: eventTypeCode(row.event_kind, row.event_type),
      occurred_at_unix: unixSeconds(row.occurred_at.toISOString()),
    };

    let read;
    try {
      read = await verifier.readRecord(row.program_id, row.idempotency_key);
    } catch (err) {
      return fail(c, 502, 'chain_query_failed', `could not read program state: ${errorMessage(err)}`, true);
    }
    const record = read.record;
    // The program's recorded_at_block is Gear's block counter, not the block number (they differ on
    // mainnet), so the anchoring block comes from the bridge. Check that it agrees with the program.
    const anchoredBlock = record ? row.anchored_block : null;
    let anchor = null;
    if (anchoredBlock !== null) {
      try {
        anchor = await verifier.blockAt(anchoredBlock);
      } catch (err) {
        return fail(c, 502, 'chain_query_failed', `could not read block #${anchoredBlock}: ${errorMessage(err)}`, true);
      }
    }
    const checks = {
      stored_hash_matches_payload: recomputed === row.payload_hash,
      onchain_record_found: record !== null,
      chain_hash_matches_payload: record ? record.payload_hash === expected.payload_hash : false,
      employee_id_hash_matches: record ? record.employee_id_hash === expected.employee_id_hash : false,
      event_type_code_matches: record ? record.event_type_code === expected.event_type_code : false,
      occurred_at_matches: record ? record.occurred_at_unix === expected.occurred_at_unix : false,
      anchored_block_matches_gear_height:
        record !== null && anchor !== null && anchor.gear_block_height === record.recorded_at_block,
    };
    const valid = Object.values(checks).every(Boolean);

    const source = `Program ${row.program_id} read with the Sails query Attest/GetRecord (Gear RPC gear_calculateReplyForHandle) at finalized block #${read.block.number} (${read.block.hash})`;
    let notes: string;
    if (!record) {
      notes = `${source}: no record for this idempotency key yet. Event status: ${publicStatus(row.status)}.`;
    } else if (valid) {
      notes = `${source}. The on-chain payload hash equals the SHA-256 recomputed from the stored payload (RFC 8785 canonical JSON). program_state_root is the state root of block #${anchoredBlock}, where the record was written; the record's recorded_at_block (${record.recorded_at_block}) is Gear's block counter, which pallet-gear holds at that block.`;
    } else {
      notes = `${source}. Mismatch: ${Object.entries(checks)
        .filter(([, ok]) => !ok)
        .map(([name]) => name)
        .join(', ')}.`;
      if (anchoredBlock === null) {
        notes += ` The bridge has not stored the anchoring block yet. Event status: ${publicStatus(row.status)}.`;
      } else if (anchor && !checks.anchored_block_matches_gear_height) {
        notes += ` Gear's block counter at block #${anchoredBlock} is ${anchor.gear_block_height}, but the record says ${record.recorded_at_block}.`;
      }
    }

    return c.json({
      valid,
      payload_hash_on_chain: record ? record.payload_hash.replace(/^0x/, '') : null,
      payload_hash_recomputed: recomputed,
      anchored_at_block: anchoredBlock,
      program_state_root: anchor ? anchor.state_root : null,
      gear_block_height: record ? record.recorded_at_block : null,
      notes,
      event_id: row.event_id,
      idempotency_key: row.idempotency_key,
      program_id: row.program_id,
      vara_network: row.vara_network,
      explorer_url: explorerUrl(template, row),
      checked_at_block: read.block,
      checks,
      onchain_record: record,
    });
  });

  app.get('/v1/status', async (c) => {
    const queue = await store.countByStatus();
    const extra = deps.statusInfo
      ? await deps.statusInfo().catch((err) => {
          log.warn('status details failed', { error: errorMessage(err) });
          return { status_error: 'chain data unavailable (the cause is in the bridge log)' };
        })
      : {};
    return c.json({
      service: 'noria-vara-attest',
      vara_network: config.varaNetwork,
      program_id: config.programId,
      accepting_events: funding.canAccept(),
      queue,
      ...extra,
    });
  });

  return app;
}
