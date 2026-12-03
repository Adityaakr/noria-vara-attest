/** Configuration, read only from environment variables. See the README for the full table. */

import {
  NETWORK_PRESETS,
  VARA_NETWORKS,
  defaultExplorerUrlTemplate,
  isVaraNetwork,
  type VaraNetwork,
} from './networks.js';

export type { VaraNetwork } from './networks.js';
export type GasPaymentMode = 'voucher' | 'direct';

export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  apiTokens: string[];
  varaNetwork: VaraNetwork;
  rpcUrl: string;
  programId: `0x${string}`;
  explorerUrlTemplate: string | null;
  gasPaymentMode: GasPaymentMode;
  issuerSeed: string;
  spenderSeed: string | null;
  voucherTargetBalance: bigint;
  voucherMinBalance: bigint;
  voucherDurationBlocks: number;
  voucherRenewBeforeBlocks: number;
  issuerReserve: bigint;
  employeeIdHashSecret: string;
  saveWaitTimeoutMs: number;
  maxInflight: number;
  maxAttempts: number;
  retryBaseMs: number;
  retryMaxMs: number;
  rateLimitWritesPerMinute: number;
  rateLimitReadsPerMinute: number;
}

/** 1 VARA = 10^12 base units. */
export const VARA = 10n ** 12n;

/**
 * `explorer_url` template: `override` (EXPLORER_URL_TEMPLATE; `none` disables links), else the
 * network preset (Subscan for testnet and mainnet), else the Polkadot.js Apps block page for the RPC node.
 */
export function explorerTemplate(network: VaraNetwork, rpcUrl: string, override: string | null): string | null {
  const template = override ?? defaultExplorerUrlTemplate(network, rpcUrl);
  return template === 'none' ? null : template;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

function str(env: Env, name: string, fallback?: string): string {
  const value = env[name]?.trim();
  if (value) return value;
  if (fallback !== undefined) return fallback;
  throw new ConfigError(`${name} is required`);
}

function optional(env: Env, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

function int(env: Env, name: string, fallback: number, min = 0): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new ConfigError(`${name} must be an integer >= ${min}`);
  }
  return value;
}

/** Parses a decimal VARA amount ("12.5") into base units. */
export function parseVara(raw: string, name = 'amount'): bigint {
  const match = /^(\d+)(?:\.(\d{1,12}))?$/.exec(raw.trim());
  if (!match) throw new ConfigError(`${name} must be a decimal VARA amount, got "${raw}"`);
  const whole = BigInt(match[1]!);
  const frac = BigInt((match[2] ?? '').padEnd(12, '0'));
  return whole * VARA + frac;
}

/** Formats base units as a decimal VARA string. */
export function formatVara(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / VARA;
  const frac = (abs % VARA).toString().padStart(12, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac ? '.' + frac : ''}`;
}

function vara(env: Env, name: string, fallback: string): bigint {
  return parseVara(env[name]?.trim() || fallback, name);
}

export function loadConfig(env: Env = process.env): Config {
  const varaNetwork = str(env, 'VARA_NETWORK', 'local');
  if (!isVaraNetwork(varaNetwork)) {
    throw new ConfigError(`VARA_NETWORK must be one of ${VARA_NETWORKS.join(', ')}`);
  }
  const rpcUrl = str(env, 'VARA_RPC_URL', NETWORK_PRESETS[varaNetwork].rpcUrl);
  if (!URL.canParse(rpcUrl) || !['ws:', 'wss:'].includes(new URL(rpcUrl).protocol)) {
    throw new ConfigError('VARA_RPC_URL must be a ws:// or wss:// URL');
  }

  const apiTokens = str(env, 'API_TOKENS')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  if (apiTokens.length === 0 || apiTokens.some((t) => t.length < 16)) {
    throw new ConfigError('API_TOKENS must hold one or more comma-separated tokens of at least 16 characters');
  }

  const programId = str(env, 'VARA_PROGRAM_ID').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(programId)) {
    throw new ConfigError('VARA_PROGRAM_ID must be a 0x-prefixed 32-byte hex program id');
  }

  const gasPaymentMode = str(env, 'GAS_PAYMENT_MODE', 'voucher') as GasPaymentMode;
  if (gasPaymentMode !== 'voucher' && gasPaymentMode !== 'direct') {
    throw new ConfigError('GAS_PAYMENT_MODE must be voucher or direct');
  }
  const spenderSeed = optional(env, 'SPENDER_SEED');
  if (gasPaymentMode === 'voucher' && !spenderSeed) {
    throw new ConfigError('SPENDER_SEED is required when GAS_PAYMENT_MODE=voucher');
  }

  const employeeIdHashSecret = str(env, 'EMPLOYEE_ID_HASH_SECRET');
  if (employeeIdHashSecret.length < 32) {
    throw new ConfigError('EMPLOYEE_ID_HASH_SECRET must be at least 32 characters');
  }

  const config: Config = {
    port: int(env, 'PORT', 8080, 1),
    host: str(env, 'HOST', '0.0.0.0'),
    databaseUrl: str(env, 'DATABASE_URL'),
    apiTokens,
    varaNetwork,
    rpcUrl,
    programId: programId as `0x${string}`,
    explorerUrlTemplate: explorerTemplate(varaNetwork, rpcUrl, optional(env, 'EXPLORER_URL_TEMPLATE')),
    gasPaymentMode,
    issuerSeed: str(env, 'ISSUER_SEED'),
    spenderSeed,
    voucherTargetBalance: vara(env, 'VOUCHER_TARGET_BALANCE_VARA', '300'),
    voucherMinBalance: vara(env, 'VOUCHER_MIN_BALANCE_VARA', '100'),
    voucherDurationBlocks: int(env, 'VOUCHER_DURATION_BLOCKS', 403_200, 1), // about 14 days at 3 s blocks
    voucherRenewBeforeBlocks: int(env, 'VOUCHER_RENEW_BEFORE_BLOCKS', 28_800, 1), // about 1 day
    issuerReserve: vara(env, 'ISSUER_RESERVE_VARA', '10'),
    employeeIdHashSecret,
    saveWaitTimeoutMs: int(env, 'SAVE_WAIT_TIMEOUT_MS', 30_000),
    maxInflight: int(env, 'MAX_INFLIGHT', 64, 1),
    maxAttempts: int(env, 'MAX_ATTEMPTS', 30, 1),
    retryBaseMs: int(env, 'RETRY_BASE_MS', 2_000, 1),
    retryMaxMs: int(env, 'RETRY_MAX_MS', 300_000, 1),
    rateLimitWritesPerMinute: int(env, 'RATE_LIMIT_WRITES_PER_MINUTE', 300, 1),
    rateLimitReadsPerMinute: int(env, 'RATE_LIMIT_READS_PER_MINUTE', 1_200, 1),
  };
  if (config.voucherMinBalance >= config.voucherTargetBalance) {
    throw new ConfigError('VOUCHER_MIN_BALANCE_VARA must be lower than VOUCHER_TARGET_BALANCE_VARA');
  }
  return config;
}
