/**
 * Program administration.
 *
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
import { VaraChain, accountHex, keyringPair } from '../src/chain.js';
import { explorerTemplate, formatVara, type VaraNetwork } from '../src/config.js';

const DEFAULT_RPC: Record<string, string> = {
  local: 'ws://127.0.0.1:9944',
  testnet: 'wss://testnet.vara.network',
  mainnet: 'wss://rpc.vara.network',
};
const DEFAULT_WASM = new URL('../../program/target/wasm32-gear/release/noria_attest.opt.wasm', import.meta.url);

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || !['deploy', 'add-writer', 'remove-writer', 'info'].includes(command)) {
    console.error(
      'usage: admin deploy [--wasm <path>] [--writer <address>]... [--out <file>] | add-writer <address> | remove-writer <address> | info',
    );
    process.exit(2);
  }
  const network = process.env['VARA_NETWORK']?.trim() || 'local';
  const rpcUrl = process.env['VARA_RPC_URL']?.trim() || DEFAULT_RPC[network];
  if (!rpcUrl) throw new Error(`unknown VARA_NETWORK ${network}`);
  const template = explorerTemplate(
    network as VaraNetwork,
    rpcUrl,
    process.env['EXPLORER_URL_TEMPLATE']?.trim() || null,
  );
  const chain = await VaraChain.connect(rpcUrl);
  /** Where a transaction went in: extrinsic hash, block and explorer link. */
  const landed = async (sent: { txHash: string; blockHash: string }) => {
    const header = await chain.api.rpc.chain.getHeader(sent.blockHash);
    const ref = { extrinsic_hash: sent.txHash, block_hash: sent.blockHash, block_number: header.number.toNumber() };
    return { ...ref, explorer_url: explorerUrl(template, ref) };
  };
  try {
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

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
