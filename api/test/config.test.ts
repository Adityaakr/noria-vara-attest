import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { generateAccount, keyringPair } from '../src/chain.js';
import { ConfigError, VARA, loadConfig } from '../src/config.js';

const BASE = {
  API_TOKENS: 'a-token-of-sixteen-chars',
  DATABASE_URL: 'postgres://localhost/attest',
  VARA_PROGRAM_ID: `0x${'ab'.repeat(32)}`,
  ISSUER_SEED: '//Alice',
  SPENDER_SEED: '//Alice//noria-spender',
  EMPLOYEE_ID_HASH_SECRET: 'x'.repeat(32),
};

describe('network presets', () => {
  it('mainnet uses the public RPC and Subscan extrinsic links', () => {
    const config = loadConfig({ ...BASE, VARA_NETWORK: 'mainnet' });
    assert.equal(config.rpcUrl, 'wss://rpc.vara.network');
    assert.equal(config.explorerUrlTemplate, 'https://vara.subscan.io/extrinsic/{extrinsic_hash}');
  });

  it('testnet uses the testnet RPC and the testnet Subscan', () => {
    const config = loadConfig({ ...BASE, VARA_NETWORK: 'testnet' });
    assert.equal(config.rpcUrl, 'wss://testnet.vara.network');
    assert.equal(config.explorerUrlTemplate, 'https://vara-testnet.subscan.io/extrinsic/{extrinsic_hash}');
  });

  it('VARA_RPC_URL overrides the RPC but keeps the network explorer', () => {
    const config = loadConfig({ ...BASE, VARA_NETWORK: 'mainnet', VARA_RPC_URL: 'wss://my-node.example:443' });
    assert.equal(config.rpcUrl, 'wss://my-node.example:443');
    assert.equal(config.explorerUrlTemplate, 'https://vara.subscan.io/extrinsic/{extrinsic_hash}');
  });

  it('local defaults to a Polkadot.js Apps block link for the RPC URL', () => {
    const config = loadConfig({ ...BASE, VARA_RPC_URL: 'ws://127.0.0.1:19944' });
    assert.equal(config.varaNetwork, 'local');
    assert.equal(
      config.explorerUrlTemplate,
      'https://polkadot.js.org/apps/?rpc=ws%3A%2F%2F127.0.0.1%3A19944#/explorer/query/{block_hash}',
    );
  });

  it('EXPLORER_URL_TEMPLATE=none turns links off', () => {
    assert.equal(loadConfig({ ...BASE, EXPLORER_URL_TEMPLATE: 'none' }).explorerUrlTemplate, null);
  });

  it('rejects an unknown network', () => {
    assert.throws(() => loadConfig({ ...BASE, VARA_NETWORK: 'polkadot' }), ConfigError);
  });
});

describe('funding amounts', () => {
  it('defaults to the production sizing', () => {
    const config = loadConfig(BASE);
    assert.equal(config.voucherTargetBalance, 300n * VARA);
    assert.equal(config.voucherMinBalance, 100n * VARA);
    assert.equal(config.issuerReserve, 10n * VARA);
  });

  it('accepts the small-budget (40 VARA smoke test) profile from the README', () => {
    const config = loadConfig({
      ...BASE,
      VOUCHER_TARGET_BALANCE_VARA: '12',
      VOUCHER_MIN_BALANCE_VARA: '4',
      ISSUER_RESERVE_VARA: '11',
    });
    assert.equal(config.voucherTargetBalance, 12n * VARA);
    assert.equal(config.voucherMinBalance, 4n * VARA);
    assert.equal(config.issuerReserve, 11n * VARA);
  });

  it('accepts fractional VARA and rejects a minimum at or above the target', () => {
    assert.equal(loadConfig({ ...BASE, ISSUER_RESERVE_VARA: '1.5' }).issuerReserve, (3n * VARA) / 2n);
    assert.throws(
      () => loadConfig({ ...BASE, VOUCHER_TARGET_BALANCE_VARA: '5', VOUCHER_MIN_BALANCE_VARA: '5' }),
      ConfigError,
    );
  });
});

describe('generateAccount', () => {
  it('returns a mnemonic that derives the printed Vara address', async () => {
    const account = await generateAccount();
    assert.equal(account.mnemonic.split(' ').length, 12);
    assert.match(account.address, /^kG/);
    assert.equal(keyringPair(account.mnemonic).address, account.address);
    assert.match(account.public_key, /^0x[0-9a-f]{64}$/);
  });
});
