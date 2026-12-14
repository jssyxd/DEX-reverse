/**
 * Concrete adapters that turn GeckoTerminal and Blockscout wire formats
 * into the port types in ./ports.ts.
 *
 * Both sources are keyless and rate limited. Every fetch goes through
 * `fetchJson` with the per-host min-interval constant from ../net/http so
 * a burst cannot trip the limiter. Parsing is split into exported pure
 * functions so a test can exercise them without the network.
 */
import type { Address, Network, PoolKey, TokenAddress, TxHash } from "../domain/types";
import { nativeTokenAddress, parseAddress, parseTokenAddress, parseTxHash, poolKey } from "../domain/ids";
import { GECKOTERMINAL_MIN_INTERVAL_MS, fetchJson } from "../net/http";
import type {
  FlowTick,
  Page,
  PoolSnapshot,
  PoolSource,
  PoolTradeSource,
  TokenInfo,
  TokenPriceSource,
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
 * A GeckoTerminal trade with its amounts still in the human decimal strings
 * the wire carries. Decimals are resolved later because the trade item does
 * not carry them and the only keyless source is a rate-limited token lookup.
 */
export interface GeckoTradeDraft {
  network: Network;
  pool: PoolKey;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  blockTimestamp: number;
  kind: "buy" | "sell";
  fromToken: TokenAddress;
  toToken: TokenAddress;
  /** Human decimal amount, e.g. "0.004914562". Null when absent. */
  fromAmountHuman: string | null;
  toAmountHuman: string | null;
  volumeUsd: number;
  fromPriceUsd: number;
  toPriceUsd: number;
}

/**
 * Parse one GeckoTerminal trade item into a `GeckoTradeDraft`, or null when
 * the trade is anomalous (and therefore skipped).
 *
 * Assumes `raw` is a JSON:API item whose `attributes` carries the trade
 * fields. The amounts stay human decimals here; `resolveGeckoTrade` scales
 * them to base units once decimals are known.
 */
export function parseGeckoTrade(
  raw: unknown,
  network: Network,
  pool: PoolKey,
): GeckoTradeDraft | null {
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
    fromAmountHuman: asString(pick(a, "from_token_amount")),
    toAmountHuman: asString(pick(a, "to_token_amount")),
    volumeUsd: toNumber(pick(a, "volume_in_usd")),
    // A pool knows the price of the tokens it trades, so the price of each
    // side comes with the trade rather than costing a lookup later.
    fromPriceUsd: toNumber(pick(a, "price_from_in_usd")),
    toPriceUsd: toNumber(pick(a, "price_to_in_usd")),
  };
}

/** Decimals of a chain's native coin, known without a lookup. */
const NATIVE_DECIMALS: Record<Network, number> = {
  eth: 18,
  bsc: 18,
  base: 18,
  arbitrum: 18,
  polygon_pos: 18,
  optimism: 18,
  avax: 18,
  zksync: 18,
  scroll: 18,
  linea: 18,
  celo: 18,
  solana: 9,
};

/**
 * Scale a human decimal string to base units at `decimals` precision.
 *
 * GeckoTerminal truncates trailing zeros, so the fraction is padded back to
 * the token's real precision before conversion. Returns 0n when the string
 * or decimals are unusable, preserving the previous "unreadable amount"
 * behaviour.
 */
export function humanAmountToBaseUnits(value: string | null, decimals: number): bigint {
  if (value === null || value === "") return 0n;
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return toBigInt(value);
  if (!Number.isInteger(decimals) || decimals <= 0) return toBigInt(value);
  const scale = 10n ** BigInt(decimals);
  const [whole = "0", frac = ""] = trimmed.split(".");
  const fracPadded = frac.padEnd(decimals, "0").slice(0, decimals);
  return BigInt(whole) * scale + BigInt(fracPadded === "" ? "0" : fracPadded);
}

/** Attach resolved decimals and convert a draft into a `TradeTick`. */
export function resolveGeckoTrade(
  draft: GeckoTradeDraft,
  fromDecimals: number,
  toDecimals: number,
): TradeTick {
  return {
    network: draft.network,
    pool: draft.pool,
    wallet: draft.wallet,
    txHash: draft.txHash,
    blockNumber: draft.blockNumber,
    blockTimestamp: draft.blockTimestamp,
    kind: draft.kind,
    fromToken: draft.fromToken,
    toToken: draft.toToken,
    fromDecimals,
    toDecimals,
    fromAmountBaseUnits: humanAmountToBaseUnits(draft.fromAmountHuman, fromDecimals),
    toAmountBaseUnits: humanAmountToBaseUnits(draft.toAmountHuman, toDecimals),
    volumeUsd: draft.volumeUsd,
    fromPriceUsd: draft.fromPriceUsd,
    toPriceUsd: draft.toPriceUsd,
  };
}

/**
 * GeckoTerminal adapters for pool discovery and per-pool trade history.
 */
export class GeckoTerminal implements PoolSource, PoolTradeSource {
  /** Decimals already resolved this run, keyed by network plus token. */
  private readonly decimals = new Map<string, number>();

  constructor(private readonly prices?: TokenPriceSource) {}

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
      const draft = parseGeckoTrade(t, network, pool);
      if (!draft) continue;
      const fromDecimals = await this.decimalsFor(network, draft.fromToken);
      const toDecimals = await this.decimalsFor(network, draft.toToken);
      items.push(resolveGeckoTrade(draft, fromDecimals, toDecimals));
    }
    return { items, next: null };
  }

  /** Resolve a token's decimals once, defaulting to 0 when no source can. */
  private async decimalsFor(network: Network, token: TokenAddress): Promise<number> {
    const key = `${network}:${network === "solana" ? token : token.toLowerCase()}`;
    const hit = this.decimals.get(key);
    if (hit !== undefined) return hit;

    let decimals = 0;
    if (token === nativeTokenAddress(network)) {
      // The native coin's decimals are known without a rate-limited lookup.
      decimals = NATIVE_DECIMALS[network];
    } else if (this.prices) {
      const info = await this.prices.tokenInfo(network, token);
      if (info.decimals !== null && info.decimals > 0) decimals = info.decimals;
    }
    this.decimals.set(key, decimals);
    return decimals;
  }
}
