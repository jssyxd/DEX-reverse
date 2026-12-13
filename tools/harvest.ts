/**
 * Harvest candidate wallets and their independent labels.
 *
 * The labels come from chain structure, never from the trading habit, so
 * that the thresholds fitted later are not fitted against themselves.
 */
import { fetchJson, BLOCKSCOUT_MIN_INTERVAL_MS, GECKOTERMINAL_MIN_INTERVAL_MS } from "../src/net/http";

const GT = "https://api.geckoterminal.com/api/v2";
const BS = "https://eth.blockscout.com/api/v2";

/** Read a nested string out of an unvalidated payload. */
function textAt(source: unknown, ...keys: string[]): string | null {
  let current: unknown = source;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return null;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === "string" ? current : null;
}

function numberAt(source: unknown, ...keys: string[]): number | null {
  let current: unknown = source;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return null;
    current = (current as Record<string, unknown>)[key];
  }
  if (typeof current === "number") return current;
  if (typeof current === "string" && current.trim() !== "") {
    const parsed = Number(current);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function boolAt(source: unknown, ...keys: string[]): boolean {
  let current: unknown = source;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return false;
    current = (current as Record<string, unknown>)[key];
  }
  return current === true;
}

function listAt(source: unknown, key: string): unknown[] {
  if (typeof source !== "object" || source === null) return [];
  const value = (source as Record<string, unknown>)[key];
  return Array.isArray(value) ? value : [];
}

export interface PoolTrade {
  pool: string;
  txHash: string;
  wallet: string;
  timestamp: number;
  kind: "buy" | "sell";
  fromToken: string;
  toToken: string;
  fromAmount: string;
  toAmount: string;
  volumeUsd: number;
  blockNumber: number;
  /** USD price of one whole token, as the source reported it. */
  fromPriceUsd: number;
  toPriceUsd: number;
}

export interface AddressMeta {
  address: string;
  isContract: boolean;
  name: string | null;
  ens: string | null;
  tags: string[];
}

export interface WalletTransaction {
  hash: string;
  timestamp: number;
  method: string | null;
  to: string;
  value: string;
  nonce: number | null;
  maxFeePerGas: string | null;
}

export interface InternalTransaction {
  from: string;
  to: string;
  value: string;
  success: boolean;
}

/**
 * The entry points of the public routers.
 *
 * A person's trading interface calls one of these. A program that fronts a
 * solver usually does not, so the call marks a human-shaped wallet.
 */
export const ROUTER_METHODS = [
  "exactInputSingle(",
  "exactInput(",
  "exactOutputSingle(",
  "exactOutput(",
  "swapExactTokensForTokens(",
  "swapTokensForExactTokens(",
  "swapETHForExactTokens(",
  "swapExactTokensForETH(",
];

export function isRouterCall(method: string | null): boolean {
  if (method === null) return false;
  return ROUTER_METHODS.some((prefix) => method.startsWith(prefix));
}

export async function poolTrades(network: string, pool: string): Promise<PoolTrade[]> {
  const body = await fetchJson<{ data?: unknown[] }>(
    `${GT}/networks/${network}/pools/${pool}/trades`,
    { minIntervalMs: GECKOTERMINAL_MIN_INTERVAL_MS },
  );
  const trades: PoolTrade[] = [];
  for (const item of body.data ?? []) {
    const attributes =
      typeof item === "object" && item !== null
        ? ((item as Record<string, unknown>).attributes ?? item)
        : {};
    if (boolAt(attributes, "is_anomalous")) continue;
    const wallet = textAt(attributes, "tx_from_address");
    const txHash = textAt(attributes, "tx_hash");
    const timestamp = textAt(attributes, "block_timestamp");
    if (!wallet || !txHash || !timestamp) continue;
    trades.push({
      pool,
      txHash,
      wallet: wallet.toLowerCase(),
      timestamp: Math.floor(Date.parse(timestamp) / 1000),
      kind: textAt(attributes, "kind") === "sell" ? "sell" : "buy",
      fromToken: (textAt(attributes, "from_token_address") ?? "").toLowerCase(),
      toToken: (textAt(attributes, "to_token_address") ?? "").toLowerCase(),
      fromAmount: textAt(attributes, "from_token_amount") ?? "0",
      toAmount: textAt(attributes, "to_token_amount") ?? "0",
      volumeUsd: numberAt(attributes, "volume_in_usd") ?? 0,
      blockNumber: numberAt(attributes, "block_number") ?? 0,
      fromPriceUsd: numberAt(attributes, "price_from_in_usd") ?? 0,
      toPriceUsd: numberAt(attributes, "price_to_in_usd") ?? 0,
    });
  }
  return trades;
}

export async function topPools(network: string, page: number): Promise<string[]> {
  const body = await fetchJson<{ data?: unknown[] }>(
    `${GT}/networks/${network}/pools?page=${page}`,
    { minIntervalMs: GECKOTERMINAL_MIN_INTERVAL_MS },
  );
  const pools: string[] = [];
  for (const item of body.data ?? []) {
    const address = textAt(item, "attributes", "address");
    if (address) pools.push(address);
  }
  return pools;
}

/**
 * The holders of a token, newest first.
 *
 * A token's holders are a frame where people dominate, unlike the busiest
 * pools, which are crowded with programs. The engine needs wallets of both
 * kinds to judge, so the labelled set is drawn from both frames.
 */
export async function tokenHolders(
  token: string,
  pages = 3,
): Promise<Array<{ address: string; isContract: boolean }>> {
  const holders: Array<{ address: string; isContract: boolean }> = [];
  let next: string | null = null;

  for (let page = 0; page < pages; page++) {
    const query = next ? `?${next}` : "";
    const body = await fetchJson<any>(
      `https://eth.blockscout.com/api/v2/tokens/${token}/holders${query}`,
      { minIntervalMs: BLOCKSCOUT_MIN_INTERVAL_MS },
    );
    for (const item of body.items ?? []) {
      const address = textAt(item, "address", "hash");
      if (address) {
        holders.push({
          address: address.toLowerCase(),
          isContract: boolAt(item, "address", "is_contract"),
        });
      }
    }
    next =
      body.next_page_params == null
        ? null
        : Object.entries(body.next_page_params as Record<string, unknown>)
            .map(([key, value]) => `${key}=${String(value)}`)
            .join("&");
    if (!next) break;
  }
  return holders;
}

export async function addressMeta(address: string): Promise<AddressMeta | null> {
  const body = await fetchJson<unknown>(
    `${BS}/addresses/${address}`,
    { minIntervalMs: BLOCKSCOUT_MIN_INTERVAL_MS },
  );
  const hash = textAt(body, "hash");
  if (!hash) return null;
  const tags = listAt(body, "public_tags")
    .map((tag) => textAt(tag, "name"))
    .filter((name): name is string => name !== null);
  return {
    address: hash.toLowerCase(),
    isContract: boolAt(body, "is_contract"),
    name: textAt(body, "name"),
    ens: textAt(body, "ens_domain_name"),
    tags,
  };
}

/** Native coin movements, which reveal peer to peer transfers. */
export async function internalTransactions(
  address: string,
  limit = 50,
): Promise<InternalTransaction[]> {
  const body = await fetchJson<unknown>(
    `${BS}/addresses/${address}/internal-transactions`,
    { minIntervalMs: BLOCKSCOUT_MIN_INTERVAL_MS },
  );
  return listAt(body, "items")
    .slice(0, limit)
    .map((item) => ({
      from: (textAt(item, "from", "hash") ?? "").toLowerCase(),
      to: (textAt(item, "to", "hash") ?? "").toLowerCase(),
      value: textAt(item, "value") ?? "0",
      success: boolAt(item, "success"),
    }));
}

/** The transactions a wallet sent, with the counterparty and the method. */
export async function walletTransactions(
  address: string,
  limit = 50,
): Promise<WalletTransaction[]> {
  const body = await fetchJson<unknown>(
    `${BS}/addresses/${address}/transactions`,
    { minIntervalMs: BLOCKSCOUT_MIN_INTERVAL_MS },
  );
  return listAt(body, "items")
    .slice(0, limit)
    .map((item) => ({
      hash: textAt(item, "hash") ?? "",
      timestamp: Math.floor(Date.parse(textAt(item, "timestamp") ?? "") / 1000),
      method: textAt(item, "decoded_input", "method_call") ?? textAt(item, "method"),
      to: (textAt(item, "to", "hash") ?? "").toLowerCase(),
      value: textAt(item, "value") ?? "0",
      nonce: numberAt(item, "nonce"),
      maxFeePerGas: textAt(item, "max_fee_per_gas"),
    }));
}
