import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import type { KeyringPair } from '@polkadot/keyring/types';
import { accountHex, keyringPair, type SignerQueue, type VaraChain } from '../src/chain.js';
import { VARA, loadConfig, parseVara, type Config } from '../src/config.js';
import { Funding, FundingExhaustedError } from '../src/funding.js';

const VOUCHER_ID = `0x${'cd'.repeat(32)}`;
/** Gas the node estimates for RecordTimeEvent on an empty log: 0.094 VARA at 100 value per gas (README). */
const EMPTY_LOG_GAS = 940_000_000n;
const MIN_BUDGET = VARA / 2n;

/** A small budget (the local 40 VARA drill in the README used these values). */
const SMALL = { VOUCHER_TARGET_BALANCE_VARA: '30', VOUCHER_MIN_BALANCE_VARA: '5', ISSUER_RESERVE_VARA: '2' };

function config(overrides: Record<string, string> = {}) {
  return loadConfig({
    API_TOKENS: 'a-token-of-sixteen-chars',
    DATABASE_URL: 'postgres://localhost/attest',
    VARA_PROGRAM_ID: `0x${'ab'.repeat(32)}`,
    ISSUER_SEED: '//Alice',
    SPENDER_SEED: '//Alice//noria-spender',
    EMPLOYEE_ID_HASH_SECRET: 'x'.repeat(32),
    ...overrides,
  });
}

/**
 * A chain with an existing voucher. Balances are in VARA strings; top-ups move VARA from the
 * issuer to the voucher the way the chain does.
 */
function setup(opts: { issuer: string; voucher?: string; env?: Record<string, string> }) {
  const issuer = keyringPair('//Alice');
  const spender = keyringPair('//Alice//noria-spender');
  const balances = new Map<string, bigint>([[issuer.address, parseVara(opts.issuer)]]);
  if (opts.voucher !== undefined) balances.set(VOUCHER_ID, parseVara(opts.voucher));
  const topUps: bigint[] = [];

  const chain = {
    existentialDeposit: () => VARA,
    valuePerGas: () => 100n, // gearBank.gasMultiplier on Vara
    bestNumber: async () => 100,
    freeBalance: async (address: string) => balances.get(address) ?? 0n,
    api: {
      voucher: {
        maxDuration: 2_419_200,
        getAllForAccount: async () =>
          balances.has(VOUCHER_ID) ? { [VOUCHER_ID]: { owner: accountHex(issuer.address), expiry: 1_000_000 } } : {},
        update: (_spender: string, _id: string, change: { balanceTopUp?: bigint }) => {
          // @gear-js/api's voucher.update throws when every parameter is empty, a 0 top-up included.
          if (!change.balanceTopUp) throw new Error('At least one of the parameters must be specified');
          return { change };
        },
        revoke: () => ({}),
      },
    },
  } as unknown as VaraChain;

  const issuerQueue = {
    address: issuer.address,
    submit: async (tx: { change?: { balanceTopUp?: bigint } }) => {
      const amount = tx.change?.balanceTopUp;
      if (amount !== undefined) {
        topUps.push(amount);
        balances.set(issuer.address, balances.get(issuer.address)! - amount);
        balances.set(VOUCHER_ID, balances.get(VOUCHER_ID)! + amount);
      }
      return { txHash: '0x', included: Promise.resolve({ dispatchError: null, blockNumber: 100 }) };
    },
  } as unknown as SignerQueue;

  const env = opts.env ?? SMALL;
  const funding = new Funding(chain, config(env), issuerQueue, spender as KeyringPair);
  return { funding, topUps, balances };
}

describe('Funding', () => {
  before(() => cryptoWaitReady());

  it('treats a voucher left with the existential deposit as exhausted', async () => {
    // The state a live 40 VARA drill reached: the voucher kept 1.07 VARA and every message was
    // refused with "Inability to pay some fees", because 1 VARA has to stay in the voucher.
    const { funding } = setup({ issuer: '1.9459683807', voucher: '1.0674526617' });
    await funding.refresh();
    const status = funding.status();
    assert.equal(status.exhausted, true);
    assert.match(status.last_error ?? '', /existential deposit/);
    assert.equal(funding.canAccept(), false);
    await assert.rejects(funding.prepare(MIN_BUDGET), FundingExhaustedError);
  });

  it('keeps sending while the voucher holds the deposit plus one message', async () => {
    const { funding } = setup({ issuer: '1', voucher: '1.6' });
    await funding.refresh();
    assert.equal(funding.status().exhausted, false);
    assert.equal(funding.status().low_balance, true);
    assert.equal(await funding.prepare(MIN_BUDGET), VOUCHER_ID);
  });

  it('tops the voucher up with what the issuer can spare above its reserve', async () => {
    const { funding, topUps, balances } = setup({ issuer: '10', voucher: '4' });
    await funding.refresh();
    assert.deepEqual(topUps, [8n * VARA]); // 10 VARA minus the 2 VARA reserve
    assert.equal(balances.get(VOUCHER_ID), 12n * VARA);
    assert.equal(funding.status().exhausted, false);
  });

  it('tops up to the target when the issuer has enough', async () => {
    const { funding, topUps } = setup({ issuer: '100', voucher: '4' });
    await funding.refresh();
    assert.deepEqual(topUps, [26n * VARA]);
    assert.equal(funding.status().low_balance, false);
  });

  it('does not send a zero top-up while in-flight messages hold a voucher that is still at its target', async () => {
    // The drill state: the voucher was just topped up to the 30 VARA target and in-flight messages
    // that are not in a block yet push the counted balance below the 5 VARA minimum.
    const { funding, topUps } = setup({ issuer: '10', voucher: '30' });
    await funding.refresh();
    for (let i = 0; i < 51; i++) await funding.prepare(MIN_BUDGET); // 25.5 VARA in flight
    await funding.refresh();
    assert.deepEqual(topUps, []);
    assert.equal(funding.status().last_error, null);
    assert.equal(funding.status().exhausted, false);
  });

  it('waits for messages in flight instead of sending one the voucher cannot pay for', async () => {
    // 3 VARA in the voucher, 1 VARA of it the existential deposit: room for four 0.5 VARA budgets.
    const { funding } = setup({ issuer: '1', voucher: '3' });
    for (let i = 0; i < 4; i++) assert.equal(await funding.prepare(MIN_BUDGET), VOUCHER_ID);
    let fifth = false;
    const waiting = funding.prepare(MIN_BUDGET).then(() => (fifth = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(fifth, false, 'the fifth message must wait');
    assert.equal(funding.status().exhausted, false);
    funding.settle(MIN_BUDGET); // one message reached a block; the next balance check frees its budget
    await waiting;
    assert.equal(fifth, true);
  });

  it('budgets a message by the gas limit the chain holds for it', () => {
    const { funding } = setup({ issuer: '1', voucher: '3' });
    // A first attempt at 2x the empty-log estimate holds 0.188 VARA of gas: the 0.5 VARA minimum applies.
    assert.equal(funding.messageBudget(2n * EMPTY_LOG_GAS), MIN_BUDGET);
    // A third attempt at 8x holds 0.752 VARA of gas, plus a 0.2 VARA fee allowance.
    assert.equal(funding.messageBudget(8n * EMPTY_LOG_GAS), parseVara('0.952'));
  });

  it('makes a message with a large gas limit wait when the voucher cannot hold its gas', async () => {
    // 2 VARA usable above the existential deposit. Two retries at 8x need 1.904 VARA on top of a
    // 0.5 VARA message already in flight; a flat 0.5 VARA budget would have let both through.
    const { funding } = setup({ issuer: '1', voucher: '3' });
    const retry = funding.messageBudget(8n * EMPTY_LOG_GAS);
    assert.equal(await funding.prepare(MIN_BUDGET), VOUCHER_ID);
    assert.equal(await funding.prepare(retry), VOUCHER_ID);
    let third = false;
    const waiting = funding.prepare(retry).then(() => (third = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(third, false, 'the second retry must wait for the gas held by the first');
    assert.equal(funding.status().exhausted, false);
    funding.settle(retry);
    await waiting;
    assert.equal(third, true);
  });

  it('refuses a message whose budget the voucher cannot hold when nothing else is in flight', async () => {
    // 0.8 VARA usable above the existential deposit and an issuer that cannot top up: a retry at 8x
    // needs 0.952 VARA and would fail in its block, while a first attempt (0.5 VARA) still fits.
    const { funding } = setup({ issuer: '1', voucher: '1.8' });
    await funding.refresh();
    assert.equal(funding.status().exhausted, false);
    await assert.rejects(funding.prepare(funding.messageBudget(8n * EMPTY_LOG_GAS)), FundingExhaustedError);
    assert.equal(funding.status().exhausted, false);
    assert.equal(await funding.prepare(MIN_BUDGET), VOUCHER_ID, 'the refused message must not hold budget');
  });

  it('reports the reserve the issuer keeps: ISSUER_RESERVE_VARA, and never less than 1.5 VARA', () => {
    assert.equal(setup({ issuer: '40', voucher: '30' }).funding.status().issuer_reserve_vara, '2');
    const floor = setup({ issuer: '40', env: { GAS_PAYMENT_MODE: 'direct', ISSUER_RESERVE_VARA: '1' } });
    assert.equal(floor.funding.status().issuer_reserve_vara, '1.5');
  });

  it('in direct mode keeps at least the existential deposit plus one message in the issuer', async () => {
    const env = { GAS_PAYMENT_MODE: 'direct', ISSUER_RESERVE_VARA: '1' };
    const low = setup({ issuer: '1.9', env });
    await low.funding.refresh();
    assert.equal(low.funding.status().exhausted, true);
    assert.match(low.funding.status().last_error ?? '', /1\.5 VARA reserve/);

    const ok = setup({ issuer: '2.1', env });
    await ok.funding.refresh();
    assert.equal(ok.funding.status().exhausted, false);
  });
});

const ISSUER = 'issuer-address';

/** A chain whose reads can be made to hang, like requests on a socket that went silent. */
function fakeChain() {
  const chain = {
    block: 100,
    balance: 50n * VARA,
    /** Set to make the next reads wait; calling it fails them, as a request timeout does. */
    hang: null as null | Promise<never>,
    failHanging: () => {},
    existentialDeposit: () => VARA,
    valuePerGas: () => 100n,
    cut() {
      chain.hang = new Promise<never>((_, reject) => {
        chain.failHanging = () => reject(new Error('No response received from RPC endpoint in 60s'));
      });
    },
    async bestNumber() {
      if (chain.hang) await chain.hang;
      return chain.block;
    },
    async freeBalance() {
      if (chain.hang) await chain.hang;
      return chain.balance;
    },
  };
  return chain;
}

function directFunding(chain: ReturnType<typeof fakeChain>): Funding {
  const config = { gasPaymentMode: 'direct', issuerReserve: VARA, voucherMinBalance: 5n * VARA } as Config;
  return new Funding(
    chain as unknown as VaraChain,
    config,
    { address: ISSUER } as unknown as SignerQueue,
    { address: ISSUER } as KeyringPair,
  );
}

describe('Funding after a reconnect', () => {
  it('re-reads on the new client after a reconnect instead of joining a check that hangs on the old one', async () => {
    const chain = fakeChain();
    const funding = directFunding(chain);
    await funding.refresh();
    assert.equal(funding.status().issuer_balance_vara, '50');

    chain.cut();
    const hanging = funding.refresh();

    // The connection is rebuilt: reads answer again, with a new balance and block.
    chain.hang = null;
    chain.balance = 42n * VARA;
    chain.block = 200;
    funding.dropInflight();
    await funding.refresh();
    assert.equal(funding.status().issuer_balance_vara, '42');
    assert.equal(funding.status().current_block, 200);
    assert.equal(funding.status().last_error, null);
    const checkedAt = funding.status().checked_at;

    // The old request times out later: it must not mark the fresh data as failed.
    chain.failHanging();
    await hanging;
    assert.equal(funding.status().last_error, null);
    assert.equal(funding.status().checked_at, checkedAt);
    assert.equal(funding.status().issuer_balance_vara, '42');
  });

  it('reports a failed check when the client was not replaced', async () => {
    const chain = fakeChain();
    const funding = directFunding(chain);
    await funding.refresh();
    chain.cut();
    const hanging = funding.refresh();
    chain.failHanging();
    await hanging;
    assert.match(String(funding.status().last_error), /funding check failed/);
    assert.equal(funding.status().issuer_balance_vara, '50');
  });
});
