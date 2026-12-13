/**
 * Concrete adapters that turn GeckoTerminal and Blockscout wire formats
 * into the port types in ./ports.ts.
 *
 * Both sources are keyless and rate limited. Every fetch goes through
 * `fetchJson` with the per-host min-interval constant from ../net/http so
 * a burst cannot trip the limiter. Parsing is split into exported pure
 * functions so a test can exercise them without the network.
 */
import type { Address, Network, PoolKey, TokenAddress } from "../domain/types";
import { parseAddress, parseTokenAddress, parseTxHash, poolKey } from "../domain/ids";
import {
  BLOCKSCOUT_MIN_INTERVAL_MS,
  GECKOTERMINAL_MIN_INTERVAL_MS,
  fetchJson,
} from "../net/http";
import type {
  FlowTick,
  Page,
  PoolSnapshot,
  PoolSource,
  PoolTradeSource,
  TokenInfo,
  TradeTick,
  TxTick,
  WalletFlowSource,
  WalletTxSource,
} from "./ports";

// ---------------------------------------------------------------------------
// Shared, pure helpers. Each reads external fields defensively and gives an
// explicit default when a value is absent, empty, or malformed.
// ---------------------------------------------------------------------------

/** The chain-native coin, the zero address, per ids.ts convention. */
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as TokenAddress;

/**
 * Navigate a chain of object keys on `obj`, returning the leaf value, or
 * undefined as soon as any key is missing. Handles the JSON:API envelope:
 * pass `"attributes"` as the first key for GeckoTerminal items.
 */
function pick(obj: unknown, ...keys: string[]): unknown {
  let cur: unknown = obj;
  for (const key of keys) {
    if (typeof cur !== "object" || cur === null || !(key in cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Coerce a wire string/number to a finite number, else 0. */
function toNumber(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Coerce a wire number to an integer, else 0. */
function toInt(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : 0;
}

/** Coerce a base-unit decimal string to a bigint, else 0n. */
function toBigInt(value: unknown): bigint {
  if (value === null || value === undefined || value === "") return 0n;
  try {
    return BigInt(value as string);
  } catch {
    return 0n;
  }
}

/** The value if it is a string, else null. */
function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Parse an ISO-8601 timestamp into unix seconds, else 0. */
function isoTimestampToUnixSeconds(iso: unknown): number {
  if (typeof iso !== "string" || iso === "") return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : Math.floor(ms / 1000);
}

/** A missing token address means the native coin (zero address). */
function tokenOrZero(raw: string | null | undefined): TokenAddress {
  return parseTokenAddress(raw) ?? ZERO_ADDRESS;
}

// ---------------------------------------------------------------------------
// GeckoTerminal
// ---------------------------------------------------------------------------

const GECKO_BASE = "https://api.geckoterminal.com/api/v2";

/** The `data` array of a GeckoTerminal list response. */
interface GeckoList {
  data?: unknown[];
}

/**
 * Parse one GeckoTerminal pool item into a `PoolSnapshot`.
 *
 * Assumes `raw` is a JSON:API item whose `attributes` holds `address`,
 * `name`, `reserve_in_usd`, and `volume_usd.h24`. Missing numeric fields
 * default to 0.
 */
export function parseGeckoPool(raw: unknown, network: Network): PoolSnapshot {
  const a = pick(raw, "attributes") ?? raw;
  return {
    network,
    pool: poolKey(asString(pick(a, "address")) ?? ""),
    name: asString(pick(a, "name")) ?? "",
    volumeUsd24h: toNumber(pick(a, "volume_usd", "h24")),
    reserveUsd: toNumber(pick(a, "reserve_in_usd")),
  };
}

/**
 * Parse one GeckoTerminal trade item into a `TradeTick`, or null when the
 * trade is anomalous (and therefore skipped).
 *
 * Assumes `raw` is a JSON:API item whose `attributes` carries the trade
 * fields. `fromDecimals`/`toDecimals` are 0 because the source supplies no
 * token decimals. Amounts are parsed as bigint base units.
 */
export function parseGeckoTrade(
  raw: unknown,
  network: Network,
  pool: PoolKey,
): TradeTick | null {
  const a = pick(raw, "attributes") ?? raw;
  if (pick(a, "is_anomalous") === true) return null;
  return {
    network,
    pool,
    wallet: parseAddress(asString(pick(a, "tx_from_address")) ?? ""),
    txHash: parseTxHash(asString(pick(a, "tx_hash")) ?? ""),
    blockNumber: toInt(pick(a, "block_number")),
    blockTimestamp: isoTimestampToUnixSeconds(pick(a, "block_timestamp")),
    kind: asString(pick(a, "kind")) === "sell" ? "sell" : "buy",
    fromToken: tokenOrZero(asString(pick(a, "from_token_address"))),
    toToken: tokenOrZero(asString(pick(a, "to_token_address"))),
    fromAmountBaseUnits: toBigInt(pick(a, "from_token_amount")),
    toAmountBaseUnits: toBigInt(pick(a, "to_token_amount")),
    // GeckoTerminal does not return token decimals; 0 means "unknown".
    fromDecimals: 0,
    toDecimals: 0,
    volumeUsd: toNumber(pick(a, "volume_in_usd")),
  };
}

/**
 * GeckoTerminal adapters for pool discovery and per-pool trade history.
 */
export class GeckoTerminal implements PoolSource, PoolTradeSource {
  /** Fetch one page (20 pools) of a network's pools ranked by volume. */
  async topPools(network: Network, page: number): Promise<Page<PoolSnapshot>> {
    const url = `${GECKO_BASE}/networks/${network}/pools?page=${page}`;
    const body = await fetchJson<GeckoList>(url, {
      minIntervalMs: GECKOTERMINAL_MIN_INTERVAL_MS,
    });
    const items = (body.data ?? []).map((p) => parseGeckoPool(p, network));
    // A full page means another page exists; otherwise the source is done.
    return { items, next: items.length === 20 ? String(page + 1) : null };
  }

  /** Fetch one window of up to 300 recent trades inside a pool. */
  async poolTrades(network: Network, pool: PoolKey): Promise<Page<TradeTick>> {
    const url = `${GECKO_BASE}/networks/${network}/pools/${pool}/trades`;
    const body = await fetchJson<GeckoList>(url, {
      minIntervalMs: GECKOTERMINAL_MIN_INTERVAL_MS,
    });
    // The endpoint returns at most one window of 300 records. Its
    // pagination is broken (page 2 and 3 repeat page 1), so we never offer
    // a `next` cursor: the caller must not believe it can walk deeper.
    const items: TradeTick[] = [];
    for (const t of (body.data ?? []).slice(0, 300)) {
      const tick = parseGeckoTrade(t, network, pool);
      if (tick) items.push(tick);
    }
    return { items, next: null };
  }
}

// ---------------------------------------------------------------------------
// Blockscout
// ---------------------------------------------------------------------------

/**
 * Blockscout v2 host per network. Only `eth` is wired; add a second chain
 * with one more entry.
 */
export const BLOCKSCOUT_HOSTS: Partial<Record<Network, string>> = {
  eth: "https://eth.blockscout.com",
};

/** `next_page_params` shape Blockscout uses to page 50 items at a time. */
interface BlockscoutCursor {
  index?: unknown;
  block_number?: unknown;
}

/** A Blockscout v2 list response: `items` plus a raw `next_page_params`. */
interface BlockscoutPage {
  items?: unknown[];
  next_page_params?: unknown;
}

/** Resolve the API base URL for a network, or throw when it is not wired. */
function blockscoutBase(network: Network): string {
  const host = BLOCKSCOUT_HOSTS[network];
  if (!host) throw new Error(`no Blockscout host wired for network: ${network}`);
  return `${host}/api/v2`;
}

/** Serialize a raw `next_page_params` object into the cursor string. */
function cursorString(nextPageParams: unknown): string | null {
  if (nextPageParams == null) return null;
  return JSON.stringify(nextPageParams);
}

/** Build a URL, appending the cursor's `index`/`block_number` when present. */
function buildUrl(base: string, cursor: string | null): string {
  if (!cursor) return base;
  let params: BlockscoutCursor;
  try {
    params = JSON.parse(cursor) as BlockscoutCursor;
  } catch {
    return base;
  }
  const parts: string[] = [];
  if (params.index != null) parts.push(`index=${encodeURIComponent(String(params.index))}`);
  if (params.block_number != null) {
    parts.push(`block_number=${encodeURIComponent(String(params.block_number))}`);
  }
  return parts.length ? `${base}?${parts.join("&")}` : base;
}

/**
 * Parse one Blockscout token-transfer item into a `FlowTick`, or null when
 * the wallet is neither the `from` nor the `to` (and therefore skipped).
 *
 * `usdValue` is null because a transfer item carries no price; the caller
 * resolves prices from the token endpoint. For native-coin movements the
 * `token` is null and decimals fall back to `total.decimals`.
 */
export function parseBlockscoutTransfer(
  raw: unknown,
  network: Network,
  wallet: Address,
): FlowTick | null {
  if (typeof raw !== "object" || raw === null) return null;
  const from = (asString(pick(raw, "from", "hash")) ?? "").toLowerCase();
  const to = (asString(pick(raw, "to", "hash")) ?? "").toLowerCase();
  const w = wallet.toLowerCase();
  let direction: "in" | "out";
  if (from === w) direction = "out";
  else if (to === w) direction = "in";
  else return null;
  const token = parseTokenAddress(asString(pick(raw, "token", "address_hash")));
  return {
    network,
    wallet,
    txHash: parseTxHash(asString(pick(raw, "transaction_hash")) ?? ""),
    blockNumber: toInt(pick(raw, "block_number")),
    blockTimestamp: isoTimestampToUnixSeconds(pick(raw, "timestamp")),
    token,
    symbol: asString(pick(raw, "token", "symbol")),
    decimals: toInt(pick(raw, "token", "decimals") ?? pick(raw, "total", "decimals")),
    direction,
    amountBaseUnits: toBigInt(pick(raw, "total", "value")),
    usdValue: null,
  };
}

/**
 * Parse one Blockscout address-transaction item into a `TxTick`, or null
 * when the item is not an object.
 *
 * `method` prefers `decoded_input.method_call`, falling back to the raw
 * `method`. `gasPrice` comes from `max_fee_per_gas` (wei). `gasUsed` and
 * `gasLimit` are not present on this endpoint, and `feeUsd` is null
 * because the source gives wei with no USD price at this layer.
 */
export function parseBlockscoutTransaction(
  raw: unknown,
  network: Network,
  wallet: Address,
): TxTick | null {
  if (typeof raw !== "object" || raw === null) return null;
  const methodCall = asString(pick(raw, "decoded_input", "method_call"));
  const rawMethod = asString(pick(raw, "method"));
  const maxFee = pick(raw, "max_fee_per_gas");
  return {
    network,
    wallet,
    txHash: parseTxHash(asString(pick(raw, "hash")) ?? ""),
    blockNumber: toInt(pick(raw, "block_number")),
    blockTimestamp: isoTimestampToUnixSeconds(pick(raw, "timestamp")),
    method: methodCall ?? rawMethod,
    nonce: pick(raw, "nonce") == null ? null : toInt(pick(raw, "nonce")),
    gasUsed: null,
    gasLimit: null,
    gasPrice: maxFee == null ? null : toBigInt(maxFee),
    feeUsd: null,
  };
}

/**
 * Blockscout adapters for a wallet's token flows, transactions, and the
 * keyless USD price of one token.
 */
export class Blockscout implements WalletFlowSource, WalletTxSource {
  /** Fetch one page (50) of a wallet's token transfers, newest first. */
  async walletFlows(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<FlowTick>> {
    const url = buildUrl(`${blockscoutBase(network)}/addresses/${wallet}/token-transfers`, cursor);
    const body = await fetchJson<BlockscoutPage>(url, {
      minIntervalMs: BLOCKSCOUT_MIN_INTERVAL_MS,
    });
    const items: FlowTick[] = [];
    for (const item of body.items ?? []) {
      const tick = parseBlockscoutTransfer(item, network, wallet);
      if (tick) items.push(tick);
    }
    return { items, next: cursorString(body.next_page_params) };
  }

  /** Fetch one page (50) of a wallet's transactions, newest first. */
  async walletTransactions(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<TxTick>> {
    const url = buildUrl(`${blockscoutBase(network)}/addresses/${wallet}/transactions`, cursor);
    const body = await fetchJson<BlockscoutPage>(url, {
      minIntervalMs: BLOCKSCOUT_MIN_INTERVAL_MS,
    });
    const items: TxTick[] = [];
    for (const item of body.items ?? []) {
      const tick = parseBlockscoutTransaction(item, network, wallet);
      if (tick) items.push(tick);
    }
    return { items, next: cursorString(body.next_page_params) };
  }

  /**
   * The USD price and the unit of one token, from the keyless token
   * endpoint. A token with no rate keeps a null price and the decimals the
   * endpoint reported.
   */
  async tokenInfo(network: Network, token: TokenAddress): Promise<TokenInfo> {
    const url = `${blockscoutBase(network)}/tokens/${token}`;
    const body = await fetchJson<{ exchange_rate?: unknown; decimals?: unknown }>(url, {
      minIntervalMs: BLOCKSCOUT_MIN_INTERVAL_MS,
    });
    if (body == null) return { usdRate: null, decimals: 0 };
    const rate = body.exchange_rate == null ? null : Number(body.exchange_rate);
    return {
      usdRate: rate !== null && Number.isFinite(rate) ? rate : null,
      decimals: toInt(body.decimals),
    };
  }
}
