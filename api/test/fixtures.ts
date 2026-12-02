/** The saveevent example from spec section 10. */
export const SPEC_EXAMPLE = {
  idempotency_key: 'noria:hr:time_entry:99102:v1',
  network: 'vara',
  event_kind: 'time_punch',
  occurred_at: '2026-12-02T15:04:12.000Z',
  recorded_at: '2026-12-02T15:04:12.450Z',
  tenant_id: 'vann-sport-pueblito',
  operating_unit_id: 3,
  employee: {
    user_id: 441,
    employee_number: '1042',
    display_name: 'María López',
  },
  time_entry_id: 99102,
  event_type: 'break_start',
  source: 'digitalpersona',
  device: { device_id: 7, device_code: 'CHEC-PB-01' },
  record_status: 'active',
  is_void: false,
  metadata: { branch_auto_day: false },
};

/** Canonical JSON of SPEC_EXAMPLE (RFC 8785) and its SHA-256, published in the README. */
export const SPEC_EXAMPLE_CANONICAL =
  '{"device":{"device_code":"CHEC-PB-01","device_id":7},"employee":{"display_name":"María López","employee_number":"1042","user_id":441},"event_kind":"time_punch","event_type":"break_start","idempotency_key":"noria:hr:time_entry:99102:v1","is_void":false,"metadata":{"branch_auto_day":false},"network":"vara","occurred_at":"2026-12-02T15:04:12.000Z","operating_unit_id":3,"record_status":"active","recorded_at":"2026-12-02T15:04:12.450Z","source":"digitalpersona","tenant_id":"vann-sport-pueblito","time_entry_id":99102}';
export const SPEC_EXAMPLE_HASH = '355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e';

export function punch(timeEntryId: number, overrides: Record<string, unknown> = {}) {
  return {
    ...SPEC_EXAMPLE,
    idempotency_key: `noria:hr:time_entry:${timeEntryId}:v1`,
    time_entry_id: timeEntryId,
    ...overrides,
  };
}
