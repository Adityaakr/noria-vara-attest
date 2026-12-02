/** Network presets shared by the API and the admin script. */

export type VaraNetwork = 'local' | 'testnet' | 'mainnet';

export const VARA_NETWORKS: readonly VaraNetwork[] = ['local', 'testnet', 'mainnet'];

export interface NetworkPreset {
  /** Default RPC endpoint; VARA_RPC_URL overrides it. */
  rpcUrl: string;
  /** Default explorer template; null means a Polkadot.js Apps block link built from the RPC URL. */
  explorerUrlTemplate: string | null;
}

export const NETWORK_PRESETS: Record<VaraNetwork, NetworkPreset> = {
  local: { rpcUrl: 'ws://127.0.0.1:9944', explorerUrlTemplate: null },
  testnet: {
    rpcUrl: 'wss://testnet.vara.network',
    explorerUrlTemplate: 'https://vara-testnet.subscan.io/extrinsic/{extrinsic_hash}',
  },
  mainnet: {
    rpcUrl: 'wss://rpc.vara.network',
    explorerUrlTemplate: 'https://vara.subscan.io/extrinsic/{extrinsic_hash}',
  },
};

export function isVaraNetwork(value: string): value is VaraNetwork {
  return (VARA_NETWORKS as readonly string[]).includes(value);
}

/** The explorer template used when EXPLORER_URL_TEMPLATE is not set. */
export function defaultExplorerUrlTemplate(network: VaraNetwork, rpcUrl: string): string {
  return (
    NETWORK_PRESETS[network].explorerUrlTemplate ??
    `https://polkadot.js.org/apps/?rpc=${encodeURIComponent(rpcUrl)}#/explorer/query/{block_hash}`
  );
}
