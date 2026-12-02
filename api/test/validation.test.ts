import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError, parseSaveEvent } from '../src/validation.js';
import { RateLimiter, decodeCursor, encodeCursor, matchToken } from '../src/http-util.js';
import { SPEC_EXAMPLE, punch } from './fixtures.js';

function details(body: unknown): string[] {
  try {
    parseSaveEvent(body);
  } catch (err) {
    assert.ok(err instanceof ValidationError);
    return err.details;
  }
  assert.fail('expected a validation error');
}

describe('parseSaveEvent', () => {
  it('accepts the spec section 10 example', () => {
    assert.equal(parseSaveEvent(SPEC_EXAMPLE).time_entry_id, 99102);
  });

  it('accepts optional fields as null and keeps unknown fields', () => {
    const parsed = parseSaveEvent(punch(1, { device: null, void_reason: null, extra_field: 'kept' }));
    assert.equal((parsed as Record<string, unknown>)['extra_field'], 'kept');
  });

  it('reports missing required fields', () => {
    const problems = details({ network: 'vara' });
    for (const field of ['idempotency_key', 'event_kind', 'occurred_at', 'tenant_id', 'employee', 'time_entry_id']) {
      assert.ok(
        problems.some((p) => p.startsWith(field)),
        `missing ${field}`,
      );
    }
  });

  it('requires UTC datetimes with a Z suffix', () => {
    assert.ok(details(punch(1, { occurred_at: '2026-12-02T09:04:12-06:00' })).some((p) => p.startsWith('occurred_at')));
    assert.ok(details(punch(1, { recorded_at: '2026-13-45T15:04:12Z' })).some((p) => p.startsWith('recorded_at')));
  });

  it('rejects datetimes that do not exist on the Gregorian calendar', () => {
    assert.ok(details(punch(1, { occurred_at: '2026-02-30T00:00:00Z' })).some((p) => p.startsWith('occurred_at')));
    assert.ok(details(punch(1, { occurred_at: '2026-04-31T08:00:00.000Z' })).some((p) => p.startsWith('occurred_at')));
    assert.ok(details(punch(1, { recorded_at: '2026-12-02T24:00:00Z' })).some((p) => p.startsWith('recorded_at')));
    assert.ok(details(punch(1, { recorded_at: '2027-02-29T00:00:00Z' })).some((p) => p.startsWith('recorded_at')));
    const leap = parseSaveEvent(punch(1, { occurred_at: '2028-02-29T00:00:00Z', recorded_at: '2028-02-29T00:00:01Z' }));
    assert.equal(leap.occurred_at, '2028-02-29T00:00:00Z');
  });

  it('only accepts network "vara" and known event kinds', () => {
    assert.ok(details(punch(1, { network: 'ethereum' })).some((p) => p.startsWith('network')));
    assert.ok(details(punch(1, { event_kind: 'coffee_break' })).some((p) => p.startsWith('event_kind')));
  });

  it('rejects biometric fields anywhere in the payload', () => {
    const body = punch(1, { employee: { ...SPEC_EXAMPLE.employee, fingerprint_template: 'AAAA' } });
    assert.ok(details(body).some((p) => p.includes('biometric')));
    const nested = punch(1, { metadata: { capture: { face_embedding: [0.1, 0.2] } } });
    assert.ok(details(nested).some((p) => p.includes('metadata.capture.face_embedding')));
  });

  it('rejects integers that lose precision in JSON', () => {
    assert.ok(details(punch(1, { metadata: { big: 2 ** 60 } })).some((p) => p.startsWith('metadata.big')));
  });

  it('rejects NUL characters (Postgres JSONB cannot store them)', () => {
    assert.ok(details(punch(1, { void_reason: 'a\u0000b' })).some((p) => p.startsWith('void_reason')));
    assert.ok(details(punch(1, { metadata: { 'k\u0000': 1 } })).length > 0);
  });

  it('limits the idempotency key to 128 bytes', () => {
    assert.ok(details(punch(1, { idempotency_key: 'é'.repeat(65) })).some((p) => p.startsWith('idempotency_key')));
    assert.doesNotThrow(() => parseSaveEvent(punch(1, { idempotency_key: 'k'.repeat(128) })));
  });

  it('rejects non-object bodies', () => {
    assert.throws(() => parseSaveEvent([SPEC_EXAMPLE]), ValidationError);
    assert.throws(() => parseSaveEvent('x'), ValidationError);
  });
});

describe('RateLimiter', () => {
  it('allows bursts up to the limit, then asks to wait', () => {
    let now = 0;
    const limiter = new RateLimiter(3, () => now);
    assert.equal(limiter.take('a'), 0);
    assert.equal(limiter.take('a'), 0);
    assert.equal(limiter.take('a'), 0);
    assert.ok(limiter.take('a') > 0);
    assert.equal(limiter.take('b'), 0, 'keys are independent');
    now += 20_000; // one token refills every 20 s at 3/min
    assert.equal(limiter.take('a'), 0);
  });
});

describe('matchToken', () => {
  const tokens = ['token-one-0123456789', 'token-two-0123456789'];
  it('accepts configured bearer tokens', () => {
    assert.ok(matchToken('Bearer token-two-0123456789', tokens));
    assert.ok(matchToken('bearer token-one-0123456789', tokens));
  });
  it('rejects anything else', () => {
    assert.equal(matchToken(undefined, tokens), null);
    assert.equal(matchToken('token-one-0123456789', tokens), null);
    assert.equal(matchToken('Bearer token-one', tokens), null);
  });
});

describe('cursor', () => {
  it('round-trips and rejects garbage', () => {
    assert.equal(decodeCursor(encodeCursor(42)), 42);
    assert.equal(decodeCursor('not-a-cursor'), null);
  });
});
