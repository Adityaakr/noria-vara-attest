import { z } from 'zod';

/** ISO-8601 UTC timestamp that ends in `Z`, e.g. 2026-12-02T15:04:12.000Z. */
const UTC_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** True when the leading `YYYY-MM-DD[THH:MM[:SS]]` of `s` names a real calendar date and time (no 2026-02-30, no T24:00). */
export function isCalendarDatetime(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1).map((v) => Number(v ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === mo - 1 &&
    t.getUTCDate() === d &&
    t.getUTCHours() === h &&
    t.getUTCMinutes() === mi &&
    t.getUTCSeconds() === se
  );
}

const utcDatetime = z
  .string()
  .regex(UTC_DATETIME, 'must be an ISO-8601 UTC datetime ending in Z (e.g. 2026-12-02T15:04:12.000Z)')
  .refine(isCalendarDatetime, 'is not a valid date');

const id = z.int().nonnegative();
const shortText = z.string().min(1).max(256);

/** Longest idempotency key the program accepts, in UTF-8 bytes. */
export const MAX_IDEMPOTENCY_KEY_BYTES = 128;

export const EVENT_KINDS = [
  'time_punch',
  'time_punch_void',
  'reader_access_mark',
  'schedule_publish',
  'schedule_amendment',
] as const;

/** Body of POST /v1/saveevent (spec section 3.1). Unknown extra fields are kept and hashed. */
export const saveEventSchema = z.looseObject({
  idempotency_key: z
    .string()
    .min(1)
    .refine((s) => Buffer.byteLength(s, 'utf8') <= MAX_IDEMPOTENCY_KEY_BYTES, {
      message: `must be at most ${MAX_IDEMPOTENCY_KEY_BYTES} bytes`,
    }),
  network: z.literal('vara'),
  event_kind: z.enum(EVENT_KINDS),
  occurred_at: utcDatetime,
  recorded_at: utcDatetime,
  tenant_id: shortText,
  operating_unit_id: id.nullish(),
  employee: z.looseObject({
    user_id: z.union([id, shortText]),
    employee_number: z.string().max(256).nullish(),
    display_name: z.string().max(512),
  }),
  time_entry_id: id,
  event_type: shortText,
  source: shortText,
  device: z
    .looseObject({
      device_id: z.union([id, shortText]).nullish(),
      device_code: z.string().max(256).nullish(),
      device_name: z.string().max(512).nullish(),
    })
    .nullish(),
  record_status: z.enum(['active', 'replaced']),
  is_void: z.boolean(),
  void_reason: z.string().max(2048).nullish(),
  replaces_time_entry_id: id.nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  schedule_snapshot: z.record(z.string(), z.unknown()).nullish(),
});

export type SaveEventBody = z.infer<typeof saveEventSchema>;

/** Field names that suggest biometric data, which must never reach the bridge or the chain. */
const BIOMETRIC_KEY =
  /(biometric|fingerprint|finger_?print|minutiae|face_?(embedding|template|vector|encoding|image)|iris|palm_?print|voice_?print|retina)/i;

export class ValidationError extends Error {
  constructor(
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
  }
}

function checkText(text: string, path: string, problems: string[]): void {
  if (!text.isWellFormed()) problems.push(`${path}: string contains invalid Unicode (lone surrogate)`);
  if (text.includes('\u0000')) problems.push(`${path}: NUL characters (\\u0000) are not supported`);
}

function checkValues(value: unknown, path: string, problems: string[]): void {
  if (typeof value === 'number') {
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      problems.push(`${path}: integers must be between -(2^53-1) and 2^53-1 so both sides hash the same value`);
    }
    return;
  }
  if (typeof value === 'string') {
    checkText(value, path, problems);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => checkValues(item, `${path}[${i}]`, problems));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      const child = path ? `${path}.${key}` : key;
      checkText(key, `${child} (key)`, problems);
      if (BIOMETRIC_KEY.test(key)) problems.push(`${child}: biometric data is not accepted`);
      checkValues(item, child, problems);
    }
  }
}

/** Validates a parsed JSON body. Throws ValidationError with readable details. */
export function parseSaveEvent(body: unknown): SaveEventBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('body must be a JSON object');
  }
  const result = saveEventSchema.safeParse(body);
  if (!result.success) {
    throw new ValidationError(
      'payload does not match the saveevent schema',
      result.error.issues.map((issue) => `${issue.path.join('.') || '(body)'}: ${issue.message}`),
    );
  }
  const problems: string[] = [];
  checkValues(body, '', problems);
  if (problems.length > 0) throw new ValidationError('payload contains values that cannot be accepted', problems);
  return result.data;
}
