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
import { GECKOTERMINAL_MIN_INTERVAL_MS, fetchJson } from "../net/http";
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

/** A missing token address means the native coin. */
function tokenOrZero(raw: string | null | undefined, network: Network): TokenAddress {
  return parseTokenAddress(raw, network) ?? ZERO_ADDRESS;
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
    wallet: parseAddress(asString(pick(a, "tx_from_address")) ?? "", network),
    txHash: parseTxHash(asString(pick(a, "tx_hash")) ?? "", network),
    blockNumber: toInt(pick(a, "block_number")),
    blockTimestamp: isoTimestampToUnixSeconds(pick(a, "block_timestamp")),
    kind: asString(pick(a, "kind")) === "sell" ? "sell" : "buy",
    fromToken: tokenOrZero(asString(pick(a, "from_token_address")), network),
    toToken: tokenOrZero(asString(pick(a, "to_token_address")), network),
    fromAmountBaseUnits: toBigInt(pick(a, "from_token_amount")),
    toAmountBaseUnits: toBigInt(pick(a, "to_token_amount")),
    // GeckoTerminal does not return token decimals; 0 means "unknown".
    fromDecimals: 0,
    toDecimals: 0,
    volumeUsd: toNumber(pick(a, "volume_in_usd")),
    // A pool knows the price of the tokens it trades, so the price of each
    // side comes with the trade rather than costing a lookup later.
    fromPriceUsd: toNumber(pick(a, "price_from_in_usd")),
    toPriceUsd: toNumber(pick(a, "price_to_in_usd")),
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
