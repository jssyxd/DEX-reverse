/**
 * The only place identifiers are minted or split.
 *
 * Composite key format lives here so the serialization can never drift
 * between the store, the CLI, and the query layer.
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

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

export function parseAddress(raw: string): Address {
  if (!ADDRESS.test(raw)) throw new Error(`not an address: ${raw}`);
  return raw.toLowerCase() as Address;
}

export function parseTxHash(raw: string): TxHash {
  if (!TX_HASH.test(raw)) throw new Error(`not a tx hash: ${raw}`);
  return raw.toLowerCase() as TxHash;
}

/** A token may be the zero address, which stands for the chain's native coin. */
export function parseTokenAddress(raw: string | null | undefined): TokenAddress | null {
  if (!raw) return null;
  if (raw === "0x0000000000000000000000000000000000000000") {
    return "0x0000000000000000000000000000000000000000" as TokenAddress;
  }
  if (!ADDRESS.test(raw)) throw new Error(`not a token address: ${raw}`);
  return raw.toLowerCase() as TokenAddress;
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
