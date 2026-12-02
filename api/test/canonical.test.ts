import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canonicalize, employeeIdHash, eventTypeCode, payloadHash, sha256Hex, unixSeconds } from '../src/canonical.js';
import { SPEC_EXAMPLE, SPEC_EXAMPLE_CANONICAL, SPEC_EXAMPLE_HASH } from './fixtures.js';

describe('canonicalize (RFC 8785)', () => {
  it('matches the RFC 8785 section 3.2.2 example', () => {
    const input = JSON.parse(
      '{"numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],' +
        ' "string": "\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/", "literals": [null, true, false]}',
    );
    assert.equal(
      canonicalize(input),
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  it('sorts keys by UTF-16 code units (RFC 8785 section 3.2.3)', () => {
    const input = {
      '€': 'Euro Sign',
      '\r': 'Carriage Return',
      'דּ': 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '😀': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      'ö': 'Latin Small Letter O With Diaeresis',
    };
    // Object.keys would move "1" first (integer-like keys), so compare the serialized text.
    const order = ['\r', '1', '\u0080', 'ö', '€', '😀', 'דּ'] as const;
    const expected = `{${order.map((k) => `${JSON.stringify(k)}:${JSON.stringify(input[k])}`).join(',')}}`;
    assert.equal(canonicalize(input), expected);
  });

  it('serializes numbers in shortest ECMAScript form', () => {
    assert.equal(canonicalize([1.0, -0, 1e21, 1e-7, 0.1, 100, -5.5]), '[1,0,1e+21,1e-7,0.1,100,-5.5]');
  });

  it('rejects values that are not I-JSON', () => {
    assert.throws(() => canonicalize({ a: Number.NaN }));
    assert.throws(() => canonicalize({ a: '\ud800' }));
    assert.throws(() => canonicalize({ a: 1n }));
  });

  it('produces the published test vector for the spec section 10 example', () => {
    assert.equal(canonicalize(SPEC_EXAMPLE), SPEC_EXAMPLE_CANONICAL);
    assert.equal(payloadHash(SPEC_EXAMPLE), SPEC_EXAMPLE_HASH);
    assert.equal(sha256Hex(SPEC_EXAMPLE_CANONICAL), SPEC_EXAMPLE_HASH);
  });

  it('does not depend on key order or whitespace in the input', () => {
    const reverseKeys = (v: unknown): unknown =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.entries(v)
              .reverse()
              .map(([k, x]) => [k, reverseKeys(x)]),
          )
        : v;
    const reordered = JSON.parse(JSON.stringify(reverseKeys(SPEC_EXAMPLE), null, 2));
    assert.notEqual(JSON.stringify(reordered), JSON.stringify(SPEC_EXAMPLE));
    assert.equal(payloadHash(reordered), SPEC_EXAMPLE_HASH);
  });
});

describe('employeeIdHash', () => {
  const secret = 'test-secret-that-is-long-enough-0123456789';

  it('is stable for the same tenant and employee, string or number id', () => {
    assert.equal(employeeIdHash(secret, 't1', 441), employeeIdHash(secret, 't1', '441'));
    assert.match(employeeIdHash(secret, 't1', 441), /^[0-9a-f]{64}$/);
  });

  it('differs across tenants and secrets', () => {
    assert.notEqual(employeeIdHash(secret, 't1', 441), employeeIdHash(secret, 't2', 441));
    assert.notEqual(employeeIdHash(secret, 't1', 441), employeeIdHash(secret + 'x', 't1', 441));
  });

  it('matches the published construction', () => {
    assert.equal(
      employeeIdHash('local-dev-secret-change-me-0123456789', 'vann-sport-pueblito', 441),
      '79f5a3e676576f06e1549c3426531b45002a8b60f328b8c750ae2cb6a2315d5f',
    );
  });
});

describe('eventTypeCode', () => {
  it('packs kind and type', () => {
    assert.equal(eventTypeCode('time_punch', 'break_start'), 0x0103);
    assert.equal(eventTypeCode('reader_access_mark', 'entrada_descanso'), 0x0308);
    assert.equal(eventTypeCode('schedule_publish', 'something_new'), 0x0400);
  });
});

describe('unixSeconds', () => {
  it('floors to whole seconds', () => {
    assert.equal(unixSeconds('2026-12-02T15:04:12.999Z'), Date.UTC(2026, 11, 2, 15, 4, 12) / 1000);
  });
});
