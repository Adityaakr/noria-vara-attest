import { createHash, createHmac } from 'node:crypto';

/**
 * JSON Canonicalization Scheme (RFC 8785), the canonical form behind `payload_hash`.
 *
 * - object keys sorted by UTF-16 code units (plain lexicographic order for ASCII keys);
 * - no whitespace;
 * - strings escaped like ECMAScript JSON.stringify (only `"`, `\` and control characters);
 * - numbers in ECMAScript shortest round-trip form (1.0 -> 1, 1e21 -> 1e+21).
 */
export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('JCS: non-finite numbers are not valid JSON');
      return JSON.stringify(value);
    case 'string':
      if (!value.isWellFormed()) throw new TypeError('JCS: strings must not contain lone surrogates');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, v]) => `${canonicalize(k)}:${canonicalize(v)}`).join(',')}}`;
    }
    default:
      throw new TypeError(`JCS: unsupported value of type ${typeof value}`);
  }
}

/** `payload_hash`: lowercase hex SHA-256 of the UTF-8 bytes of the canonical JSON. */
export function payloadHash(payload: unknown): string {
  return sha256Hex(canonicalize(payload));
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * `employee_id_hash`: HMAC-SHA256 of the employee `user_id` under a per-tenant key.
 *
 * tenant_key = HMAC-SHA256(EMPLOYEE_ID_HASH_SECRET, "noria-vara-attest/employee-id/v1/" + tenant_id)
 * employee_id_hash = HMAC-SHA256(tenant_key, String(user_id))
 *
 * Employee ids have low entropy, so a plain hash could be reversed by trying every id.
 * The secret never leaves the bridge; the same employee always maps to the same hash
 * within a tenant, so auditors can group on-chain records by employee without learning who it is.
 */
export function employeeIdHash(secret: string, tenantId: string, userId: string | number): string {
  const tenantKey = createHmac('sha256', secret)
    .update(`noria-vara-attest/employee-id/v1/${tenantId}`, 'utf8')
    .digest();
  return createHmac('sha256', tenantKey).update(String(userId), 'utf8').digest('hex');
}

export const EVENT_KIND_CODES: Record<string, number> = {
  time_punch: 1,
  time_punch_void: 2,
  reader_access_mark: 3,
  schedule_publish: 4,
  schedule_amendment: 5,
};

export const EVENT_TYPE_CODES: Record<string, number> = {
  clock_in: 1,
  clock_out: 2,
  break_start: 3,
  break_end: 4,
  entrada: 5,
  salida: 6,
  salida_descanso: 7,
  entrada_descanso: 8,
};

/** `event_type_code` (u16): event kind in the high byte, event type in the low byte; 0 means "other". */
export function eventTypeCode(eventKind: string, eventType: string): number {
  return ((EVENT_KIND_CODES[eventKind] ?? 0) << 8) | (EVENT_TYPE_CODES[eventType] ?? 0);
}

/** Unix seconds (floor) of an ISO-8601 UTC timestamp. */
export function unixSeconds(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
