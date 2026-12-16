/**
 * The chains the engine can screen, and how each one is reached.
 *
 * The registry is the single place a chain is described. Everything else
 * asks it what to do rather than carrying its own map, so adding a chain is
 * one entry here.
 */
/**
 * The networks the engine knows, in the spelling GeckoTerminal uses.
 *
 * Polygon is `polygon_pos` and Avalanche is `avax` there, not the names the
 * chains are known by. The chain list was checked against the live API.
 */
export const NETWORKS = [
  "eth",
  "bsc",
  "base",
  "arbitrum",
  "polygon_pos",
  "optimism",
  "avax",
  "zksync",
  "scroll",
  "linea",
  "celo",
  "solana",
] as const;

export type Network = (typeof NETWORKS)[number];

export function isNetwork(value: string): value is Network {
  return (NETWORKS as readonly string[]).includes(value);
}

/**
 * The Blockscout host of a chain, when it has one that answers.
 *
 * Verified by calling each host. A chain whose host is absent has no
 * Blockscout instance, and the public RPC path is used instead.
 */
export const BLOCKSCOUT_HOSTS: Partial<Record<Network, string>> = {
  eth: "https://eth.blockscout.com",
  optimism: "https://explorer.optimism.io",
  zksync: "https://zksync.blockscout.com",
  scroll: "https://scrollscan.com",
  celo: "https://celo.blockscout.com",
};

/**
 * The public RPC of a chain, when it serves logs without a key.
 *
 * The free tier refuses a log request that has no address filter and one
 * that would return more than twenty thousand records, so the adapter
 * always names an address and cuts the window down.
 */
export const PUBLIC_RPC_URLS: Partial<Record<Network, string>> = {
  eth: "https://ethereum-rpc.publicnode.com",
  bsc: "https://bsc-rpc.publicnode.com",
  base: "https://base-rpc.publicnode.com",
  arbitrum: "https://arbitrum-one-rpc.publicnode.com",
  polygon_pos: "https://polygon-bor-rpc.publicnode.com",
  optimism: "https://optimism-rpc.publicnode.com",
  avax: "https://avalanche-c-chain-rpc.publicnode.com",
  zksync: "https://zksync-era-rpc.publicnode.com",
  scroll: "https://scroll-rpc.publicnode.com",
  linea: "https://linea-rpc.publicnode.com",
  celo: "https://celo-rpc.publicnode.com",
};

/** The public RPC that serves Solana history keylessly. */
export const SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";

/** Keyless Solana RPC mirrors tried in order; best-effort only. */
export const SOLANA_RPC_URLS = [
  SOLANA_RPC_URL,
  "https://solana-rpc.publicnode.com",
  "https://api.zan.top/solana-mainnet",
];

/**
 * The chains whose history the public RPC can serve.
 *
 * The free tier refuses a request for blocks that are more than a short
 * window back, so the window the adapter uses stays close to the head. A
 * chain that has a Blockscout host is read from there first, and the RPC
 * is the fallback.
 */
export const RPC_HISTORY_NETWORKS: Network[] = [
  "eth",
  "bsc",
  "base",
  "arbitrum",
  "polygon_pos",
  "optimism",
  "avax",
  "linea",
];

/**
 * The chain that has neither a Blockscout host that answers nor a public
 * RPC that serves logs, so it cannot be screened for its trade history yet.
 *
 * Celo was here until its explorer answered. zkSync has a Blockscout host
 * but its public RPC serves no logs, so it is read from the explorer alone.
 */
export const CHAINS_WITHOUT_HISTORY: Network[] = [];

/** The name a chain is known by outside the data sources. */
export const CHAIN_NAMES: Record<Network, string> = {
  eth: "Ethereum",
  bsc: "BNB Chain",
  base: "Base",
  arbitrum: "Arbitrum One",
  polygon_pos: "Polygon PoS",
  optimism: "OP Mainnet",
  avax: "Avalanche C-Chain",
  zksync: "ZKsync Era",
  scroll: "Scroll",
  linea: "Linea",
  celo: "Celo",
  solana: "Solana",
};
