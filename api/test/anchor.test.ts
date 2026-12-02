import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { locateAnchorBlock, type GearHeightLookup } from '../src/chain.js';

/** A chain whose Gear block counter is `gear[n]` at block n. */
function chain(gear: (n: number) => number): GearHeightLookup & { reads: number } {
  const lookup = {
    reads: 0,
    async blockHashAt(n: number) {
      return `0x${n.toString(16).padStart(64, '0')}`;
    },
    async gearBlockHeightAt(hash: string) {
      lookup.reads += 1;
      return gear(parseInt(hash.slice(2), 16));
    },
  };
  return lookup;
}

const ref = (n: number) => ({ number: n, hash: `0x${n.toString(16).padStart(64, '0')}` });

describe('locateAnchorBlock', () => {
  it('returns the reply block when the record was written there (mainnet: counter 700 lower)', async () => {
    const c = chain((n) => n - 700);
    assert.deepEqual(await locateAnchorBlock(c, ref(38170700), 38170000), ref(38170700));
    assert.equal(c.reads, 1);
  });

  it('finds the earlier block of a record written by a previous submission', async () => {
    assert.deepEqual(
      await locateAnchorBlock(
        chain((n) => n - 700),
        ref(38170720),
        38170000,
      ),
      ref(38170700),
    );
  });

  it('works when the counter equals the block number (gear --dev)', async () => {
    assert.deepEqual(
      await locateAnchorBlock(
        chain((n) => n),
        ref(42),
        40,
      ),
      ref(40),
    );
  });

  it('gives up instead of guessing when Gear skipped a block in between', async () => {
    // Gear did not run in block 105, so blocks 105 and 104 share counter 104 - 700.
    const gear = (n: number) => (n >= 105 ? n - 701 : n - 700);
    assert.equal(await locateAnchorBlock(chain(gear), ref(110), 102 - 700), null);
    assert.deepEqual(await locateAnchorBlock(chain(gear), ref(110), 110 - 701), ref(110));
  });

  it('returns null for a record from a later block than the reply', async () => {
    assert.equal(
      await locateAnchorBlock(
        chain((n) => n - 700),
        ref(1000),
        301,
      ),
      null,
    );
  });
});
