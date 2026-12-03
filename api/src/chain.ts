import { readFileSync } from 'node:fs';
import { GearApi, ReplyCode, type HexString } from '@gear-js/api';
import { Keyring } from '@polkadot/keyring';
import type { KeyringPair } from '@polkadot/keyring/types';
import type { SubmittableExtrinsic } from '@polkadot/api/types';
import type { ISubmittableResult } from '@polkadot/types/types';
import { u8aToHex } from '@polkadot/util';
import { cryptoWaitReady, mnemonicGenerate } from '@polkadot/util-crypto';
import { SailsProgram } from 'sails-js';
import { SailsIdlParser } from 'sails-js/parser';
import {
  ChainConnection,
  ChainUnreachableError,
  describeError,
  withTimeout,
  type ChainHealth,
  type ConnectionOptions,
} from './connection.js';
import { packagePath } from './paths.js';

export type Extrinsic = SubmittableExtrinsic<'promise', ISubmittableResult>;

/** Vara addresses use SS58 prefix 137. */
export const VARA_SS58 = 137;

/** A record as stored by the program (see program/app/src/lib.rs). */
export interface OnchainRecord {
  seq: number;
  payload_hash: string; // 0x-prefixed
  occurred_at_unix: number;
  employee_id_hash: string; // 0x-prefixed
  event_type_code: number;
  /**
   * `Syscall::block_height()` when the program stored the record: Gear's own block counter
   * (pallet-gear `BlockNumber`), not the block number. On a dev node the two are equal; on Vara
   * mainnet the counter is lower (by 700 at runtime 20101).
   */
  recorded_at_block: number;
  recorded_at_ms: number;
}

export interface RecordOutcome {
  seq: number;
  recorded_at_block: number;
  already_recorded: boolean;
}

/** Program error variants (AttestError), lower camel case as decoded by sails-js. */
export interface ProgramError {
  kind: 'unauthorized' | 'hashMismatch' | 'invalidKey' | 'tooManyWriters' | string;
  existingPayloadHash?: string;
}

export type DecodedReply =
  { ok: true; outcome: RecordOutcome } | { ok: false; programError: ProgramError | null; reason: string };

export interface Inclusion {
  blockHash: string;
  blockNumber: number;
  extrinsicHash: string;
  messageId: string | null;
  /** Set when the extrinsic itself failed (for example a voucher error). */
  dispatchError: string | null;
}

/** The node refused the transaction or dropped it from the pool. Safe to retry. */
export class SubmissionError extends Error {
  constructor(
    message: string,
    /** True when the error says the payer cannot pay fees (empty voucher or wallet). */
    readonly insufficientFunds = false,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function keyringPair(seed: string): KeyringPair {
  const keyring = new Keyring({ type: 'sr25519', ss58Format: VARA_SS58 });
  return keyring.addFromUri(seed);
}

/** A new sr25519 account: its 12-word mnemonic and its Vara address (SS58 prefix 137). */
export async function generateAccount(): Promise<{ mnemonic: string; address: string; public_key: string }> {
  await cryptoWaitReady();
  const mnemonic = mnemonicGenerate(12);
  const pair = keyringPair(mnemonic);
  return { mnemonic, address: pair.address, public_key: u8aToHex(pair.publicKey) };
}

/** Loads the program IDL that ships with the API (api/idl/noria_attest.idl). */
export function loadIdl(): string {
  return readFileSync(packagePath('idl/noria_attest.idl'), 'utf8');
}

export type IdlDoc = ReturnType<SailsIdlParser['parse']>;

/** Parses the program IDL; throws when the file is missing or is not valid IDL. */
export async function parseIdl(idl = loadIdl()): Promise<IdlDoc> {
  const parser = new SailsIdlParser();
  await parser.init();
  return parser.parse(idl);
}

function looksLikeFundsError(message: string): boolean {
  return /inability to pay|balance too low|insufficient|BalanceTooLow|Payment|1010/i.test(message);
}

/**
 * Signs and submits extrinsics for one account, one at a time, with locally tracked nonces.
 * Submissions are serialized (nonce safety) but do not wait for inclusion, so several
 * transactions can sit in the same block.
 */
export class SignerQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private nextNonce: number | null = null;
  /** The client `nextNonce` was read through; a rebuilt connection asks the node again. */
  private nonceApi: GearApi | null = null;
  /** Inclusion waits in progress, with the client whose subscription they wait on. */
  private readonly waiting = new Set<{ api: GearApi; abandon: () => void }>();

  constructor(
    /** Gives the current client, which changes when the connection is rebuilt. */
    private readonly chain: { readonly api: GearApi },
    readonly pair: KeyringPair,
    private readonly inclusionTimeoutMs = 120_000,
  ) {}

  get address(): string {
    return this.pair.address;
  }

  /** Resolves when the node accepted the transaction; `included` resolves when it is in a block. */
  submit(tx: Extrinsic): Promise<{ txHash: string; included: Promise<Inclusion> }> {
    const run = () => this.signAndSubmit(tx);
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  /**
   * Ends the inclusion waits that listen through a client that was replaced: its subscriptions will
   * never report. The callers retry; the program is idempotent, so a transaction that did land is
   * not recorded twice (the retry gets the original record back).
   */
  abandonStale(): void {
    for (const waiter of [...this.waiting]) if (waiter.api !== this.chain.api) waiter.abandon();
  }

  private async signAndSubmit(tx: Extrinsic): Promise<{ txHash: string; included: Promise<Inclusion> }> {
    const api = this.chain.api;
    if (api !== this.nonceApi) {
      this.nextNonce = null;
      this.nonceApi = api;
    }
    if (this.nextNonce === null) {
      this.nextNonce = (await api.rpc.system.accountNextIndex(this.pair.address)).toNumber();
    }
    const nonce = this.nextNonce;
    let settle!: { resolve: (i: Omit<Inclusion, 'blockNumber'>) => void; reject: (e: Error) => void };
    const inBlock = new Promise<Omit<Inclusion, 'blockNumber'>>((resolve, reject) => {
      settle = { resolve, reject };
    });
    inBlock.catch(() => undefined);
    let unsubscribe: (() => void) | null = null;
    let done = false;
    const waiter = {
      api,
      abandon: () => {
        if (done) return;
        clearTimeout(timer);
        finish();
        this.nextNonce = null;
        settle.reject(
          new SubmissionError('the connection to the node was rebuilt before the transaction was in a block'),
        );
      },
    };
    const finish = () => {
      done = true;
      this.waiting.delete(waiter);
      try {
        unsubscribe?.();
      } catch {
        // the old client may already be closed
      }
    };
    const timer = setTimeout(() => {
      if (!done) {
        finish();
        settle.reject(new SubmissionError(`not included within ${this.inclusionTimeoutMs} ms`));
      }
    }, this.inclusionTimeoutMs);
    this.waiting.add(waiter);

    try {
      unsubscribe = await tx.signAndSend(this.pair, { nonce }, (result) => {
        if (done) return;
        const { status } = result;
        if (status.isInBlock) {
          clearTimeout(timer);
          finish();
          const queued = result.events.find(
            ({ event }) => event.section === 'gear' && event.method === 'MessageQueued',
          );
          let dispatchError: string | null = null;
          if (result.dispatchError) {
            if (result.dispatchError.isModule) {
              const meta = api.registry.findMetaError(result.dispatchError.asModule);
              dispatchError = `${meta.section}.${meta.name}`;
            } else {
              dispatchError = result.dispatchError.toString();
            }
          }
          settle.resolve({
            blockHash: status.asInBlock.toHex(),
            extrinsicHash: result.txHash.toHex(),
            messageId: queued ? (queued.event.data[0] as unknown as { toHex(): string }).toHex() : null,
            dispatchError,
          });
        } else if (status.isInvalid || status.isDropped || status.isUsurped) {
          clearTimeout(timer);
          finish();
          this.nextNonce = null; // a nonce gap is possible: ask the node again next time
          settle.reject(new SubmissionError(`transaction ${status.type.toLowerCase()} by the node`));
        }
      });
      if (done) unsubscribe();
    } catch (err) {
      clearTimeout(timer);
      done = true;
      this.waiting.delete(waiter);
      this.nextNonce = null;
      const message = err instanceof Error ? err.message : String(err);
      throw new SubmissionError(`submission rejected: ${message}`, looksLikeFundsError(message));
    }
    this.nextNonce = nonce + 1;

    const included = inBlock.then(async (partial) => {
      const header = await api.rpc.chain.getHeader(partial.blockHash);
      return { ...partial, blockNumber: header.number.toNumber() };
    });
    included.catch(() => undefined); // callers may stop listening; avoid unhandled rejections
    return { txHash: tx.hash.toHex(), included };
  }
}

interface ReplyInfo {
  payload: HexString;
  code: Uint8Array;
}

export interface BlockRef {
  number: number;
  hash: string;
}

/** Reads Gear's block counter and block hashes; implemented by VaraChain. */
export interface GearHeightLookup {
  gearBlockHeightAt(blockHash: string): Promise<number>;
  blockHashAt(n: number): Promise<string>;
}

/**
 * The block in which the program stored a record, found from the record's Gear block height.
 *
 * `replyBlock` is the block holding the program's reply to our message. A record written by that
 * message carries the Gear block height of that block. A record written by an earlier submission
 * (the reply says `already_recorded`) carries a lower one; Gear's counter rises by at most one per
 * block, so the block is `replyBlock.number - (counter at replyBlock - gearBlockHeight)` when Gear ran
 * in every block in between. That block is accepted only when its counter equals the record's and
 * its parent's is one lower, so the answer is either exact or `null`.
 */
export async function locateAnchorBlock(
  chain: GearHeightLookup,
  replyBlock: BlockRef,
  gearBlockHeight: number,
): Promise<BlockRef | null> {
  const atReply = await chain.gearBlockHeightAt(replyBlock.hash);
  if (atReply === gearBlockHeight) return replyBlock;
  const n = replyBlock.number - (atReply - gearBlockHeight);
  if (atReply < gearBlockHeight || n < 1) return null;
  const hash = await chain.blockHashAt(n);
  if ((await chain.gearBlockHeightAt(hash)) !== gearBlockHeight) return null;
  if ((await chain.gearBlockHeightAt(await chain.blockHashAt(n - 1))) !== gearBlockHeight - 1) return null;
  return { number: n, hash };
}

/**
 * Opens a GearApi on `rpcUrl`, ready within `timeoutMs` or closed again. Without the timeout,
 * `GearApi.create` waits forever while the node is unreachable. A node that does not answer is
 * reported as a ChainUnreachableError.
 */
async function openGearApi(rpcUrl: string, timeoutMs: number): Promise<GearApi> {
  const api = new GearApi({ providerAddress: rpcUrl, noInitWarn: true });
  try {
    await withTimeout(api.isReadyOrError, timeoutMs, `no connection to ${rpcUrl} within ${timeoutMs} ms`);
    return api;
  } catch (err) {
    await api.disconnect().catch(() => undefined);
    throw new ChainUnreachableError(describeError(err));
  }
}

/**
 * Connection to Vara plus the Sails program interface.
 *
 * `api` is the current client. After `startWatchdog()`, the connection is probed and the client
 * replaced when the chain stops answering (see ChainConnection), so read `api` at the time of use
 * rather than keeping it.
 */
export class VaraChain {
  private readonly programs = new Map<string, SailsProgram>();
  private readonly replyCache = new Map<string, Promise<Map<string, ReplyInfo>>>();
  private bestCache: { at: number; value: number } | null = null;

  private constructor(
    private readonly connection: ChainConnection<GearApi>,
    private readonly idlDoc: IdlDoc,
  ) {
    connection.onReconnect(() => {
      // Program interfaces are bound to the old client; cached reads are refetched.
      this.programs.clear();
      this.replyCache.clear();
      this.bestCache = null;
    });
  }

  /** Connects to `rpcUrl`: one attempt, which fails when the node does not answer within the open timeout. */
  static async connect(rpcUrl: string, idl?: IdlDoc, opts: Partial<ConnectionOptions> = {}): Promise<VaraChain> {
    await cryptoWaitReady();
    const doc = idl ?? (await parseIdl());
    const connection = await ChainConnection.create(
      () => openGearApi(rpcUrl, opts.openTimeoutMs ?? 20_000),
      (api) => api.rpc.chain.getFinalizedHead(),
      opts,
    );
    return new VaraChain(connection, doc);
  }

  get api(): GearApi {
    return this.connection.api;
  }

  /** Starts probing the connection and rebuilding it when the chain stops answering. */
  startWatchdog(): void {
    this.connection.start();
  }

  health(): ChainHealth {
    return this.connection.health();
  }

  /** Called after the connection was rebuilt. */
  onReconnect(fn: () => void): void {
    this.connection.onReconnect(fn);
  }

  /** Called when the chain answers again after an outage (rebuilt or not). */
  onRecover(fn: () => void): void {
    this.connection.onRecover(fn);
  }

  /** Program interface bound to `programId` (cached per id). */
  program(programId: string): SailsProgram {
    let program = this.programs.get(programId);
    if (!program) {
      program = new SailsProgram(this.idlDoc);
      program.setApi(this.api);
      program.setProgramId(programId as HexString);
      this.programs.set(programId, program);
    }
    return program;
  }

  private attest(programId: string) {
    const service = this.program(programId).services['Attest'];
    if (!service) throw new Error('IDL has no Attest service');
    return service;
  }

  encodeRecordTimeEvent(
    programId: string,
    args: {
      idempotencyKey: string;
      payloadHash: string;
      occurredAtUnix: number;
      employeeIdHash: string;
      eventTypeCode: number;
    },
  ): HexString {
    const fn = this.attest(programId).functions['RecordTimeEvent'];
    if (!fn) throw new Error('IDL has no RecordTimeEvent');
    return fn.encodePayload(
      args.idempotencyKey,
      `0x${args.payloadHash}`,
      args.occurredAtUnix,
      `0x${args.employeeIdHash}`,
      args.eventTypeCode,
    );
  }

  /**
   * Gas limit for the message from `source`: the node's minimum times `multiplier`, capped at the
   * block gas limit. The margin covers state growth from messages that run earlier in the same
   * block. Gas that is not used is refunded, so a larger margin does not raise the cost.
   */
  async estimateGas(source: string, programId: string, payload: HexString, multiplier = 2n): Promise<bigint> {
    const gas = await this.api.program.calculateGas.handle(
      u8aToHex(keyringDecode(source)),
      programId as HexString,
      payload,
      0,
      false,
    );
    const limit = gas.min_limit.toBigInt() * multiplier;
    const cap = this.api.blockGasLimit.toBigInt();
    return limit < cap ? limit : cap;
  }

  /** `gear.sendMessage`, wrapped in `gearVoucher.call` when a voucher id is given. */
  messageTx(programId: string, payload: HexString, gasLimit: bigint, voucherId: string | null): Extrinsic {
    const tx = this.api.message.send({ destination: programId as HexString, payload, gasLimit, value: 0 });
    return voucherId ? this.api.voucher.call(voucherId, { SendMessage: tx }) : tx;
  }

  async bestNumber(): Promise<number> {
    const now = Date.now();
    if (this.bestCache && now - this.bestCache.at < 500) return this.bestCache.value;
    const value = (await this.api.rpc.chain.getHeader()).number.toNumber();
    this.bestCache = { at: now, value };
    return value;
  }

  async finalizedHead(): Promise<{ number: number; hash: string }> {
    const hash = await this.api.rpc.chain.getFinalizedHead();
    const header = await this.api.rpc.chain.getHeader(hash);
    return { number: header.number.toNumber(), hash: hash.toHex() };
  }

  /** Hash of block `n` on the current best chain (or finalized chain for n <= finalized). */
  async blockHashAt(n: number): Promise<string> {
    return (await this.api.rpc.chain.getBlockHash(n)).toHex();
  }

  async stateRootOf(blockHash: string): Promise<string> {
    const header = await this.api.rpc.chain.getHeader(blockHash);
    return header.stateRoot.toHex();
  }

  /**
   * Gear's block counter (pallet-gear `BlockNumber`) after block `blockHash`: the value that
   * `Syscall::block_height()` gave programs run in that block. It is not the block number.
   */
  async gearBlockHeightAt(blockHash: string): Promise<number> {
    const query = (this.api.query as unknown as Record<string, Record<string, unknown>>)['gear']?.['blockNumber'] as
      { at(hash: string): Promise<{ toString(): string }> } | undefined;
    if (!query) throw new Error('the runtime has no gear.blockNumber storage');
    return Number((await query.at(blockHash)).toString());
  }

  /**
   * The chain's existential deposit (1 VARA on Vara mainnet and on the local dev node). Fees and gas are only paid
   * from an account, including a voucher, while at least this much stays in it.
   */
  existentialDeposit(): bigint {
    return this.api.consts.balances.existentialDeposit.toBigInt();
  }

  /** Value the chain charges per unit of gas (gearBank.gasMultiplier; 100 on Vara). */
  valuePerGas(): bigint {
    return this.api.valuePerGas.toBigInt();
  }

  async freeBalance(address: string): Promise<bigint> {
    return (await this.api.balance.findOut(address)).toBigInt();
  }

  /** Program replies found in a block, keyed by the id of the message they answer. */
  private repliesInBlock(blockHash: string): Promise<Map<string, ReplyInfo>> {
    let cached = this.replyCache.get(blockHash);
    if (!cached) {
      cached = this.api.query.system.events.at(blockHash).then((records) => {
        const replies = new Map<string, ReplyInfo>();
        for (const { event } of records) {
          if (event.section !== 'gear' || event.method !== 'UserMessageSent') continue;
          const message = (event.data as unknown as { message: UserMessage }).message;
          if (message.details.isSome) {
            const details = message.details.unwrap();
            replies.set(details.to.toHex(), { payload: message.payload.toHex(), code: details.code.toU8a() });
          }
        }
        return replies;
      });
      cached.catch(() => this.replyCache.delete(blockHash));
      this.replyCache.set(blockHash, cached);
      if (this.replyCache.size > 256) {
        const oldest = this.replyCache.keys().next().value;
        if (oldest) this.replyCache.delete(oldest);
      }
    }
    return cached;
  }

  /**
   * Waits for the program's reply to `messageId`, scanning blocks from `fromBlock`. Also returns the
   * block holding the reply: the message ran there, which is later than its own block when the
   * message queue was full.
   */
  async waitForReply(
    messageId: string,
    fromBlock: number,
    timeoutMs = 60_000,
  ): Promise<ReplyInfo & { block: BlockRef }> {
    const deadline = Date.now() + timeoutMs;
    let n = fromBlock;
    let lastError: string | null = null;
    while (Date.now() < deadline) {
      try {
        const best = await this.bestNumber();
        while (n <= best) {
          const hash = await this.blockHashAt(n);
          const reply = (await this.repliesInBlock(hash)).get(messageId);
          if (reply) return { ...reply, block: { number: n, hash } };
          n += 1;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err); // the connection may come back
      }
      await sleep(1000);
    }
    throw new SubmissionError(
      `no reply to message ${messageId} within ${timeoutMs} ms${lastError ? ` (last error: ${lastError})` : ''}`,
    );
  }

  decodeRecordReply(programId: string, reply: ReplyInfo): DecodedReply {
    const code = new ReplyCode(reply.code, this.api.specVersion);
    const program = this.program(programId);
    if (code.isSuccess) {
      const decoded = program.decodeReply(reply.payload) as { kind: string; result?: Record<string, unknown> };
      if (decoded.kind === 'reply' && decoded.result) {
        return {
          ok: true,
          outcome: {
            seq: Number(decoded.result['seq']),
            recorded_at_block: Number(decoded.result['recorded_at_block']),
            already_recorded: Boolean(decoded.result['already_recorded']),
          },
        };
      }
      return { ok: false, programError: null, reason: 'unexpected reply payload' };
    }
    if (code.isError && code.errorReason.isExecution && code.errorReason.executionReason.isUserspacePanic) {
      const decoded = program.decodeError(reply.payload) as { kind: string; error?: unknown };
      if (decoded.kind === 'error') {
        const programError = toProgramError(decoded.error);
        return { ok: false, programError, reason: `program error: ${programError.kind}` };
      }
    }
    return { ok: false, programError: null, reason: code.asString };
  }

  /** Reads the program's record for `key` at `blockHash` (latest block when omitted). */
  async getRecord(programId: string, key: string, blockHash?: string): Promise<OnchainRecord | null> {
    const query = this.attest(programId).queries['GetRecord'];
    if (!query) throw new Error('IDL has no GetRecord');
    const builder = query<Record<string, unknown> | null>(key);
    if (blockHash) builder.atBlock(blockHash as HexString);
    const raw = await builder.call();
    if (!raw) return null;
    return {
      seq: Number(raw['seq']),
      payload_hash: String(raw['payload_hash']).toLowerCase(),
      occurred_at_unix: Number(raw['occurred_at_unix']),
      employee_id_hash: String(raw['employee_id_hash']).toLowerCase(),
      event_type_code: Number(raw['event_type_code']),
      recorded_at_block: Number(raw['recorded_at_block']),
      recorded_at_ms: Number(raw['recorded_at_ms']),
    };
  }

  async info(programId: string): Promise<{ admin: string; writers: string[]; total_records: number }> {
    const query = this.attest(programId).queries['Info'];
    if (!query) throw new Error('IDL has no Info');
    const raw = await query<Record<string, unknown>>().call();
    return {
      admin: String(raw['admin']).toLowerCase(),
      writers: (raw['writers'] as string[]).map((w) => String(w).toLowerCase()),
      total_records: Number(raw['total_records']),
    };
  }

  async programExists(programId: string): Promise<boolean> {
    return this.api.program.exists(programId as HexString);
  }

  /** Stops the watchdog and closes the connection. */
  async disconnect(): Promise<void> {
    await this.connection.stop();
  }
}

interface UserMessage {
  payload: { toHex(): HexString };
  details: { isSome: boolean; unwrap(): { to: { toHex(): string }; code: { toU8a(): Uint8Array } } };
}

function toProgramError(raw: unknown): ProgramError {
  if (typeof raw === 'string') return { kind: raw.charAt(0).toLowerCase() + raw.slice(1) };
  if (raw && typeof raw === 'object') {
    const [variant, value] = Object.entries(raw)[0] ?? ['unknown', null];
    const kind = variant.charAt(0).toLowerCase() + variant.slice(1);
    const existing = (value as Record<string, unknown> | null)?.['existing_payload_hash'];
    return existing ? { kind, existingPayloadHash: String(existing).toLowerCase() } : { kind };
  }
  return { kind: 'unknown' };
}

/** Public key bytes of an SS58 address or 0x hex account id. */
function keyringDecode(address: string): Uint8Array {
  const keyring = new Keyring({ ss58Format: VARA_SS58 });
  return keyring.decodeAddress(address);
}

/** 0x hex account id of an SS58 address. */
export function accountHex(address: string): string {
  return u8aToHex(keyringDecode(address));
}
