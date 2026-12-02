// Builds valid saveevent bodies for the demos, each with a fresh idempotency key.
import { h } from './dom.js';

export const EVENT_TYPES = [
  ['clock_in', 'Clock in'],
  ['break_start', 'Break start'],
  ['break_end', 'Break end'],
  ['clock_out', 'Clock out'],
  ['entrada', 'Entrada'],
  ['salida', 'Salida'],
  ['salida_descanso', 'Salida descanso'],
  ['entrada_descanso', 'Entrada descanso'],
];

/** A time_entry_id that will not repeat: milliseconds since 2026 plus a random suffix (fits in 2^53). */
export function freshTimeEntryId() {
  const ms = Date.now() - Date.UTC(2026, 0, 1);
  return ms * 100 + Math.floor(Math.random() * 100);
}

/** Console punches use their own key prefix so they can never collide with keys NorIA sends. */
export function consoleKey(timeEntryId) {
  return `console:hr:time_entry:${timeEntryId}:v1`;
}

/** `datetime-local` value (local time) → UTC ISO string with Z, as the bridge requires. */
export function localInputToUtc(value) {
  const d = value ? new Date(value) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

/** Now as a `datetime-local` value, to the second. */
export function nowLocalInput() {
  const d = new Date();
  d.setMilliseconds(0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function buildEvent({
  tenantId,
  userId,
  displayName,
  employeeNumber,
  eventType,
  occurredAt,
  deviceCode,
  timeEntryId,
}) {
  const numericUser = /^\d+$/.test(String(userId)) ? Number(userId) : String(userId);
  return {
    idempotency_key: consoleKey(timeEntryId),
    network: 'vara',
    event_kind: 'time_punch',
    occurred_at: occurredAt,
    recorded_at: new Date().toISOString(),
    tenant_id: tenantId,
    operating_unit_id: null,
    employee: { user_id: numericUser, employee_number: employeeNumber || null, display_name: displayName },
    time_entry_id: timeEntryId,
    event_type: eventType,
    source: 'noria-console',
    device: deviceCode ? { device_id: null, device_code: deviceCode } : null,
    record_status: 'active',
    is_void: false,
    metadata: { sent_from: 'web console' },
  };
}

/** The spec example from the OpenAPI document with a fresh key and current times. */
export function freshExample(example) {
  const id = freshTimeEntryId();
  const now = new Date().toISOString();
  return {
    ...structuredClone(example),
    idempotency_key: consoleKey(id),
    time_entry_id: id,
    occurred_at: now,
    recorded_at: now,
  };
}

/**
 * On mainnet a write is a real transaction paid by the project's voucher, so it asks for a tick first.
 * Returns the element (or null off mainnet) and a check function.
 */
export function mainnetGuard(network) {
  if (network !== 'mainnet') return { el: null, ok: () => true };
  const box = h('input', { type: 'checkbox', id: `mainnet-ok-${Math.random().toString(36).slice(2, 8)}` });
  const el = h(
    'label',
    { class: 'notice warn check', for: box.id },
    box,
    h(
      'span',
      {},
      h('strong', {}, 'Vara mainnet. '),
      'Sending writes a real, permanent record on chain, paid from the project’s gas voucher (about 0.3 VARA). Tick to confirm.',
    ),
  );
  return { el, ok: () => box.checked };
}
