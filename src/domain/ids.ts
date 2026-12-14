/**
 * The only place identifiers are minted or split.
 *
 * Composite key format lives here so the serialization can never drift
 * between the store, the CLI, and the query layer.
 *
 * The string form of an address, a transaction hash and a token differs by
 * chain: EVM is 0x hex, Solana is base58. The form is derived from the
 * network at the single minting site, so a base58 address can never be
 * minted for an EVM chain and a 0x hash can never be minted for Solana.
 */
import type {
  Address,
  CandidateId,
  Network,
  PoolKey,
  TokenAddress,
  TxHash,
  TradeId,
} from "./types";
import { isNetwork } from "./types";

export type AddressFormat = "hex" | "base58";

/**
 * The string form of an address, a transaction hash and a token on each
 * network. Total over the closed `Network` union, so adding a chain without
 * adding its format row is a compile error.
 */
export const ADDRESS_FORMATS: Record<Network, AddressFormat> = {
  eth: "hex",
  bsc: "hex",
  base: "hex",
  arbitrum: "hex",
  polygon_pos: "hex",
  optimism: "hex",
  avax: "hex",
  zksync: "hex",
  scroll: "hex",
  linea: "hex",
  celo: "hex",
  solana: "base58",
};

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX_TX_HASH = /^0x[0-9a-fA-F]{64}$/;
/** Base58 without the ambiguous glyphs 0, O, I, l. */
const BASE58 = "[1-9A-HJ-NP-Za-km-z]";
const B58_PUBKEY = new RegExp(`^${BASE58}{32,44}$`);
const B58_SIGNATURE = new RegExp(`^${BASE58}{87,88}$`);

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function formatOf(network: Network): AddressFormat {
  return ADDRESS_FORMATS[network];
}

export function parseAddress(raw: string, network: Network): Address {
  if (formatOf(network) === "hex") {
    if (!HEX_ADDRESS.test(raw)) throw new Error(`not an address on ${network}: ${raw}`);
    return raw.toLowerCase() as Address;
  }
  if (!B58_PUBKEY.test(raw)) throw new Error(`not an address on ${network}: ${raw}`);
  // base58 is case sensitive; the raw form is the canonical one.
  return raw as Address;
}

export function parseTxHash(raw: string, network: Network): TxHash {
  if (formatOf(network) === "hex") {
    if (!HEX_TX_HASH.test(raw)) throw new Error(`not a tx hash on ${network}: ${raw}`);
    return raw.toLowerCase() as TxHash;
  }
  if (!B58_SIGNATURE.test(raw)) throw new Error(`not a tx hash on ${network}: ${raw}`);
  return raw as TxHash;
}

/**
 * A token is the chain's native coin when the source names none. EVM marks
 * it with the zero address; Solana with a missing mint, which the adapter
 * maps to null.
 */
export function parseTokenAddress(
  raw: string | null | undefined,
  network: Network,
): TokenAddress | null {
  if (!raw) return null;
  if (formatOf(network) === "hex") {
    if (raw === ZERO_ADDRESS) return ZERO_ADDRESS as TokenAddress;
    if (!HEX_ADDRESS.test(raw)) throw new Error(`not a token address on ${network}: ${raw}`);
    return raw.toLowerCase() as TokenAddress;
  }
  if (!B58_PUBKEY.test(raw)) throw new Error(`not a token address on ${network}: ${raw}`);
  return raw as TokenAddress;
}

/** The wrapped-SOL mint, the token GeckoTerminal names for native Solana value. */
export const WRAPPED_SOL_MINT =
  "So11111111111111111111111111111111111111112" as TokenAddress;

/**
 * The token address the price source uses for a chain's native coin.
 *
 * Solana's native coin is priced by GeckoTerminal under the wrapped-SOL mint;
 * EVM native coins under the zero address, the convention `parseTokenAddress`
 * already returns for a missing token.
 */
export function nativeTokenAddress(network: Network): TokenAddress {
  return network === "solana" ? WRAPPED_SOL_MINT : (ZERO_ADDRESS as TokenAddress);
}

/** A pool key is any non-empty identifier the source uses for a pool. */
export function poolKey(raw: string): PoolKey {
  if (raw.length === 0) throw new Error("empty pool key");
  return raw as PoolKey;
}

export function candidateId(network: Network, address: Address): CandidateId {
  return `${network}:${address}` as CandidateId;
}

export function parseCandidateId(id: CandidateId): { network: Network; address: Address } {
  const sep = id.indexOf(":");
  const network = id.slice(0, sep);
  if (!isNetwork(network)) throw new Error(`unknown network in id: ${id}`);
  return { network, address: id.slice(sep + 1) as Address };
}

export function tradeId(network: Network, txHash: TxHash, address: Address): TradeId {
  return `${network}:${txHash}:${address}` as TradeId;
}

export function parseTradeId(id: TradeId): { network: Network; txHash: TxHash; address: Address } {
  const [network, txHash, address] = id.split(":");
  if (network === undefined || txHash === undefined || address === undefined) {
    throw new Error(`bad trade id: ${id}`);
  }
  if (!isNetwork(network)) throw new Error(`bad trade id: ${id}`);
  return { network, txHash: txHash as TxHash, address: address as Address };
}
