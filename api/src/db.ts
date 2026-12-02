import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { packagePath } from './paths.js';

export type DbStatus = 'queued' | 'submitting' | 'confirmed' | 'finalized' | 'failed';

export interface EventRow {
  seq: number;
  event_id: string;
  idempotency_key: string;
  tenant_id: string;
  network: string;
  vara_network: string;
  event_kind: string;
  event_type: string;
  event_type_code: number;
  time_entry_id: number;
  employee_user_id: string;
  employee_id_hash: string;
  occurred_at: Date;
  recorded_at: Date;
  payload: Record<string, unknown>;
  payload_hash: string;
  status: DbStatus;
  attempts: number;
  next_attempt_at: Date;
  error_code: string | null;
  last_error: string | null;
  program_id: string;
  signer: string | null;
  voucher_id: string | null;
  extrinsic_hash: string | null;
  block_number: number | null;
  block_hash: string | null;
  message_id: string | null;
  onchain_seq: number | null;
  /** Block number where the program stored the record. */
  anchored_block: number | null;
  /** The program's `recorded_at_block`: Gear's block counter at `anchored_block`, not a block number. */
  gear_block_height: number | null;
  submitted_at: Date | null;
  confirmed_at: Date | null;
  finalized_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export type NewEvent = Pick<
  EventRow,
  | 'event_id'
  | 'idempotency_key'
  | 'tenant_id'
  | 'network'
  | 'vara_network'
  | 'event_kind'
  | 'event_type'
  | 'event_type_code'
  | 'time_entry_id'
  | 'employee_user_id'
  | 'employee_id_hash'
  | 'occurred_at'
  | 'recorded_at'
  | 'payload'
  | 'payload_hash'
  | 'program_id'
>;

export interface ListFilters {
  time_entry_id?: number;
  idempotency_key?: string;
  employee_user_id?: string;
  tenant_id?: string;
  network?: string;
  statuses?: DbStatus[];
  from?: Date;
  /** Upper bound on occurred_at. */
  to?: Date;
  /** When true `to` is exclusive (used for date-only bounds). */
  toExclusive?: boolean;
  limit: number;
  /** Return rows with seq lower than this (newest first). */
  beforeSeq?: number;
}

const BIGINT_COLUMNS = [
  'seq',
  'time_entry_id',
  'block_number',
  'onchain_seq',
  'anchored_block',
  'gear_block_height',
] as const;

function toRow(raw: Record<string, unknown>): EventRow {
  const row = { ...raw } as Record<string, unknown>;
  for (const column of BIGINT_COLUMNS) {
    if (row[column] !== null && row[column] !== undefined) row[column] = Number(row[column]);
  }
  return row as unknown as EventRow;
}

/** Applies pending SQL migrations in file-name order, each in its own transaction. */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  await pool.query(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())',
  );
  const dir = packagePath('migrations');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const applied: string[] = [];
  for (const file of files) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(7342001)');
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE version = $1', [file]);
      if (done.rowCount === 0) {
        await client.query(readFileSync(join(dir, file), 'utf8'));
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        applied.push(file);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  return applied;
}

export class EventStore {
  constructor(readonly pool: pg.Pool) {}

  /** Inserts a new event, or returns the existing row for the same idempotency key. */
  async insertOrGet(event: NewEvent): Promise<{ created: boolean; row: EventRow }> {
    const inserted = await this.pool.query(
      `INSERT INTO events (event_id, idempotency_key, tenant_id, network, vara_network, event_kind, event_type,
         event_type_code, time_entry_id, employee_user_id, employee_id_hash, occurred_at, recorded_at, payload,
         payload_hash, program_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'queued')
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [
        event.event_id,
        event.idempotency_key,
        event.tenant_id,
        event.network,
        event.vara_network,
        event.event_kind,
        event.event_type,
        event.event_type_code,
        event.time_entry_id,
        event.employee_user_id,
        event.employee_id_hash,
        event.occurred_at,
        event.recorded_at,
        JSON.stringify(event.payload),
        event.payload_hash,
        event.program_id,
      ],
    );
    if (inserted.rows[0]) return { created: true, row: toRow(inserted.rows[0]) };
    const existing = await this.getByKey(event.idempotency_key);
    if (!existing) throw new Error('idempotency key conflict but no row found');
    return { created: false, row: existing };
  }

  async getById(eventId: string): Promise<EventRow | null> {
    const result = await this.pool.query('SELECT * FROM events WHERE event_id = $1', [eventId]);
    return result.rows[0] ? toRow(result.rows[0]) : null;
  }

  async getByKey(idempotencyKey: string): Promise<EventRow | null> {
    const result = await this.pool.query('SELECT * FROM events WHERE idempotency_key = $1', [idempotencyKey]);
    return result.rows[0] ? toRow(result.rows[0]) : null;
  }

  async list(filters: ListFilters): Promise<EventRow[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (filters.time_entry_id !== undefined) add('time_entry_id = ?', filters.time_entry_id);
    if (filters.idempotency_key !== undefined) add('idempotency_key = ?', filters.idempotency_key);
    if (filters.employee_user_id !== undefined) add('employee_user_id = ?', filters.employee_user_id);
    if (filters.tenant_id !== undefined) add('tenant_id = ?', filters.tenant_id);
    if (filters.network !== undefined) add('network = ?', filters.network);
    if (filters.statuses !== undefined) add('status = ANY(?)', filters.statuses);
    if (filters.from !== undefined) add('occurred_at >= ?', filters.from);
    if (filters.to !== undefined) add(filters.toExclusive ? 'occurred_at < ?' : 'occurred_at <= ?', filters.to);
    if (filters.beforeSeq !== undefined) add('seq < ?', filters.beforeSeq);
    params.push(filters.limit);
    const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seq DESC LIMIT $${params.length}`;
    const result = await this.pool.query(sql, params);
    return result.rows.map(toRow);
  }

  /** Atomically moves up to `limit` due events to `submitting` and returns them. */
  async claimDue(limit: number): Promise<EventRow[]> {
    const result = await this.pool.query(
      `UPDATE events SET status = 'submitting', attempts = attempts + 1, updated_at = now()
       WHERE event_id IN (
         SELECT event_id FROM events WHERE status = 'queued' AND next_attempt_at <= now()
         ORDER BY seq LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
      [limit],
    );
    return result.rows.map(toRow).sort((a, b) => a.seq - b.seq);
  }

  /** After a crash, events that were being submitted go back to the queue (the program is idempotent). */
  async requeueInterrupted(): Promise<number> {
    const result = await this.pool.query(
      `UPDATE events SET status = 'queued', next_attempt_at = now(), updated_at = now() WHERE status = 'submitting'`,
    );
    return result.rowCount ?? 0;
  }

  async markSent(eventId: string, sent: { extrinsicHash: string; signer: string; voucherId: string | null }) {
    await this.pool.query(
      `UPDATE events SET extrinsic_hash = $2, signer = $3, voucher_id = $4,
         submitted_at = COALESCE(submitted_at, now()), updated_at = now()
       WHERE event_id = $1`,
      [eventId, sent.extrinsicHash, sent.signer, sent.voucherId],
    );
  }

  async markConfirmed(
    eventId: string,
    c: {
      extrinsicHash: string;
      blockNumber: number;
      blockHash: string;
      messageId: string;
      onchainSeq: number;
      anchoredBlock: number;
      gearBlockHeight: number;
    },
  ): Promise<void> {
    await this.pool.query(
      `UPDATE events SET status = 'confirmed', extrinsic_hash = $2, block_number = $3, block_hash = $4,
         message_id = $5, onchain_seq = $6, anchored_block = $7, gear_block_height = $8, confirmed_at = now(),
         error_code = NULL, last_error = NULL, updated_at = now()
       WHERE event_id = $1`,
      [
        eventId,
        c.extrinsicHash,
        c.blockNumber,
        c.blockHash,
        c.messageId,
        c.onchainSeq,
        c.anchoredBlock,
        c.gearBlockHeight,
      ],
    );
  }

  async markRetry(eventId: string, code: string, error: string, nextAttemptAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE events SET status = 'queued', error_code = $2, last_error = $3, next_attempt_at = $4, updated_at = now()
       WHERE event_id = $1`,
      [eventId, code, error.slice(0, 2000), nextAttemptAt],
    );
  }

  async markFailed(eventId: string, code: string, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE events SET status = 'failed', error_code = $2, last_error = $3, updated_at = now() WHERE event_id = $1`,
      [eventId, code, error.slice(0, 2000)],
    );
  }

  /** A client retried an event that had failed for a transient reason: queue it again. */
  async revive(eventId: string): Promise<void> {
    await this.pool.query(
      `UPDATE events SET status = 'queued', attempts = 0, next_attempt_at = now(), updated_at = now()
       WHERE event_id = $1 AND status = 'failed'`,
      [eventId],
    );
  }

  /** Confirmed events whose block is at or below `blockNumber` (candidates for finality). */
  async confirmedUpTo(blockNumber: number, limit = 1000): Promise<EventRow[]> {
    const result = await this.pool.query(
      `SELECT * FROM events WHERE status = 'confirmed' AND block_number <= $1 ORDER BY block_number LIMIT $2`,
      [blockNumber, limit],
    );
    return result.rows.map(toRow);
  }

  async markFinalized(eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) return;
    await this.pool.query(
      `UPDATE events SET status = 'finalized', finalized_at = now(), updated_at = now()
       WHERE event_id = ANY($1) AND status = 'confirmed'`,
      [eventIds],
    );
  }

  /** The block holding the event was not finalized (fork): submit again. */
  async requeueReorged(eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) return;
    await this.pool.query(
      `UPDATE events SET status = 'queued', next_attempt_at = now(), block_number = NULL, block_hash = NULL,
         error_code = 'reorg', last_error = 'block was not finalized; resubmitting', updated_at = now()
       WHERE event_id = ANY($1) AND status = 'confirmed'`,
      [eventIds],
    );
  }

  async countByStatus(): Promise<Record<string, number>> {
    const result = await this.pool.query('SELECT status, count(*)::int AS n FROM events GROUP BY status');
    return Object.fromEntries(result.rows.map((r) => [r.status as string, r.n as number]));
  }
}
