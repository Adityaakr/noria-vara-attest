/**
 * Program and wallet administration.
 *
 *   admin new-account
 *       Generates a new account (12-word mnemonic and Vara address). Needs no network.
 *   admin balance [<address>...]
 *       Free balance of the given addresses, or of the ISSUER_SEED and SPENDER_SEED accounts, the
 *       chain's existential deposit, and (with VARA_PROGRAM_ID and SPENDER_SEED) the spender's vouchers.
 *   admin deploy [--wasm <path>] [--writer <address>]... [--out <file>]
 *       Uploads the program with ISSUER_SEED as admin. Writers default to the SPENDER_SEED account.
 *       Prints the new program id and where the deploy went in as JSON (and writes it to --out when given).
 *   admin add-writer <address>       (needs VARA_PROGRAM_ID)
 *   admin remove-writer <address>    (needs VARA_PROGRAM_ID)
 *   admin info                       (needs VARA_PROGRAM_ID)
 *
 * Environment: VARA_NETWORK or VARA_RPC_URL, ISSUER_SEED, optional SPENDER_SEED and EXPLORER_URL_TEMPLATE.
 * Run with `npm run admin -- <command>` (development) or `node dist/scripts/admin.js <command>` (image).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { HexString } from '@gear-js/api';
import { explorerUrl } from '../src/app.js';
import { VaraChain, accountHex, generateAccount, keyringPair } from '../src/chain.js';
import { explorerTemplate, formatVara } from '../src/config.js';
import { NETWORK_PRESETS, VARA_NETWORKS, isVaraNetwork } from '../src/networks.js';

const COMMANDS = ['new-account', 'balance', 'deploy', 'add-writer', 'remove-writer', 'info'];
const USAGE =
  'usage: admin new-account | balance [<address>...] | deploy [--wasm <path>] [--writer <address>]... [--out <file>] |' +
  ' add-writer <address> | remove-writer <address> | info';
const DEFAULT_WASM = new URL('../../program/target/wasm32-gear/release/noria_attest.opt.wasm', import.meta.url);

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || !COMMANDS.includes(command)) {
    console.error(USAGE);
    process.exit(2);
  }

  if (command === 'new-account') {
    const account = await generateAccount();
    console.error('Store the mnemonic in your secret manager now. Anyone who has it controls the account.');
    console.log(JSON.stringify(account, null, 2));
    return;
  }

  const network = process.env['VARA_NETWORK']?.trim() || 'local';
  if (!isVaraNetwork(network)) throw new Error(`VARA_NETWORK must be one of ${VARA_NETWORKS.join(', ')}`);
  const rpcUrl = process.env['VARA_RPC_URL']?.trim() || NETWORK_PRESETS[network].rpcUrl;
  const template = explorerTemplate(network, rpcUrl, process.env['EXPLORER_URL_TEMPLATE']?.trim() || null);
  const chain = await VaraChain.connect(rpcUrl);
  /** Where a transaction went in: extrinsic hash, block and explorer link. */
  const landed = async (sent: { txHash: string; blockHash: string }) => {
    const header = await chain.api.rpc.chain.getHeader(sent.blockHash);
    const ref = { extrinsic_hash: sent.txHash, block_hash: sent.blockHash, block_number: header.number.toNumber() };
    return { ...ref, explorer_url: explorerUrl(template, ref) };
  };
  try {
    if (command === 'balance') {
      await balance(chain, network, rpcUrl, args);
      return;
    }

    const issuer = keyringPair(env('ISSUER_SEED'));

    if (command === 'deploy') {
      let wasmPath = DEFAULT_WASM.pathname;
      let out: string | null = null;
      const writers: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--wasm') wasmPath = resolve(args[++i] ?? '');
        else if (args[i] === '--out') out = resolve(args[++i] ?? '');
        else if (args[i] === '--writer') writers.push(args[++i] ?? '');
        else throw new Error(`unknown argument ${args[i]}`);
      }
      const spenderSeed = process.env['SPENDER_SEED']?.trim();
      if (writers.length === 0 && spenderSeed) writers.push(keyringPair(spenderSeed).address);

      const code = readFileSync(wasmPath);
      const program = chain.program(`0x${'00'.repeat(32)}`);
      const ctor = program.ctors?.['New'];
      if (!ctor) throw new Error('IDL has no New constructor');
      const before = await chain.freeBalance(issuer.address);
      const tx = ctor.fromCode(code, writers.map(accountHex));
      tx.withAccount(issuer);
      await tx.calculateGas(false, 10);
      const sent = await tx.signAndSend();
      await sent.response();
      const after = await chain.freeBalance(issuer.address);
      const result = {
        program_id: tx.programId,
        ...(await landed(sent)),
        admin: issuer.address,
        writers,
        network,
        cost_vara: formatVara(before - after),
      };
      console.log(JSON.stringify(result, null, 2));
      if (out) writeFileSync(out, JSON.stringify(result, null, 2));
      return;
    }

    const programId = env('VARA_PROGRAM_ID') as HexString;
    const attest = chain.program(programId).services['Attest']!;
    if (command === 'info') {
      const info = await chain.info(programId);
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    const address = args[0];
    if (!address) throw new Error(`${command} needs an address`);
    const fn = attest.functions[command === 'add-writer' ? 'AddWriter' : 'RemoveWriter']!;
    const tx = fn(accountHex(address));
    tx.withAccount(issuer);
    await tx.calculateGas(false, 10);
    const sent = await tx.signAndSend();
    await sent.response();
    console.log(JSON.stringify({ ok: true, command, address, ...(await landed(sent)) }, null, 2));
  } finally {
    await chain.disconnect();
  }
}

async function balance(chain: VaraChain, network: string, rpcUrl: string, addresses: string[]): Promise<void> {
  const accounts: { role: string; address: string }[] = addresses.map((address) => ({ role: 'address', address }));
  const issuerSeed = process.env['ISSUER_SEED']?.trim();
  const spenderSeed = process.env['SPENDER_SEED']?.trim();
  if (accounts.length === 0) {
    if (issuerSeed) accounts.push({ role: 'issuer', address: keyringPair(issuerSeed).address });
    if (spenderSeed) accounts.push({ role: 'spender', address: keyringPair(spenderSeed).address });
  }
  if (accounts.length === 0) throw new Error('balance needs addresses, or ISSUER_SEED and/or SPENDER_SEED');

  const api = chain.api;
  const currentBlock = await chain.bestNumber();
  const result: Record<string, unknown> = {
    network,
    rpc_url: rpcUrl,
    runtime: `${api.runtimeVersion.specName.toString()} ${api.runtimeVersion.specVersion.toString()}`,
    current_block: currentBlock,
    existential_deposit_vara: formatVara(api.consts.balances.existentialDeposit.toBigInt()),
    accounts: await Promise.all(
      accounts.map(async ({ role, address }) => ({
        role,
        address,
        free_vara: formatVara(await chain.freeBalance(address)),
      })),
    ),
  };

  const programId = process.env['VARA_PROGRAM_ID']?.trim();
  if (programId && spenderSeed && addresses.length === 0) {
    const spender = keyringPair(spenderSeed).address;
    const vouchers = await api.voucher.getAllForAccount(spender, programId as HexString);
    result['vouchers'] = await Promise.all(
      Object.entries(vouchers).map(async ([id, details]) => ({
        voucher_id: id,
        owner: details.owner,
        balance_vara: formatVara(await chain.freeBalance(id)),
        expires_at_block: details.expiry,
        expired: details.expiry <= currentBlock,
      })),
    );
  }
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
