/**
 * The keyless USD price and decimals of one token, on every chain.
 *
 * Both facts come from GeckoTerminal, the only keyless source that answers
 * on every chain in the registry, verified by live requests:
 *
 * - The USD price of one whole token comes from the pools the token trades
 *   in (`GET /networks/{network}/tokens/{token}/pools`). A pool names a
 *   base and a quote token and prices each in USD; the token is one of the
 *   two, so its price is whichever side carries its address.
 * - The decimals come from the token's own record
 *   (`GET /networks/{network}/tokens/{token}`), which reports `decimals`.
 *   The pool record does not carry decimals. Blockscout's token endpoint
 *   answers only on Ethereum and Optimism (and draws a Cloudflare challenge
 *   on Base and Polygon), so GeckoTerminal's token record is the decimals
 *   source on every chain.
 *
 * The price is the price of one WHOLE token, not of one base unit, so the
 * caller multiplies by the amount to get a USD value.
 *
 * A token the source has not priced (no pool, or no USD price on any pool)
 * returns `usdRate: null`, and a token whose decimals the source does not
 * report returns `decimals: null`; the caller decides what a null means. A
 * missing price never throws. Every result is cached per network and token,
 * so one token is fetched at most once per run.
 */
import type { Network, TokenAddress } from "../domain/types";
import { GECKOTERMINAL_MIN_INTERVAL_MS, fetchJson } from "../net/http";
import type { TokenInfo } from "./ports";

/** The USD price of one whole token, plus its unit. */
export interface TokenPrice {
  /** USD price of one whole token. Null when no source prices it. */
  usdRate: number | null;
  /** Token decimals. Null when no keyless source reports them. */
  decimals: number | null;
}

/** The price port this source implements. */
export interface TokenPricePort {
  tokenInfo(network: Network, token: TokenAddress): Promise<TokenInfo>;
}

const GECKO_BASE = "https://api.geckoterminal.com/api/v2";

/** A trailing EVM address, the suffix of a GeckoTerminal relationship id. */
const ADDRESS_SUFFIX = /0x[0-9a-fA-F]{40}$/;

/** A trailing base58 address or mint, case preserved. */
const BASE58_SUFFIX = /[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The `data` list of a GeckoTerminal pools response. */
interface PoolsResponse {
  data?: unknown[];
}

/** The `data` record of a GeckoTerminal token response. */
interface TokenResponse {
  data?: { attributes?: { decimals?: unknown; price_usd?: unknown } };
}

/** Navigate a chain of object keys, returning the leaf or undefined. */
function pick(obj: unknown, ...keys: string[]): unknown {
  let cur: unknown = obj;
  for (const key of keys) {
    if (typeof cur !== "object" || cur === null || !(key in cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** A finite positive number, else null. Zero or less reads as "no price". */
function toRate(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** A non-negative integer, else null (a missing or malformed decimals field). */
function toDecimals(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/**
 * The address carried by a GeckoTerminal relationship id, which is the
 * network name glued to the address (`polygon_pos_0x…`, `solana_<mint>`).
 * The address is the trailing address-shaped suffix, so a network name that
 * itself contains an underscore does not corrupt the split the way
 * `id.split("_")[0]` would. The hex form is canonical lowercase; the base58
 * form keeps its case.
 */
function relationAddress(id: unknown, network: Network): string | null {
  if (typeof id !== "string") return null;
  if (network === "solana") {
    const match = id.match(BASE58_SUFFIX);
    return match ? match[0] : null;
  }
  const match = id.match(ADDRESS_SUFFIX);
  return match ? match[0].toLowerCase() : null;
}

/**
 * The USD price of `token` from one page of its pools: the base or quote
 * price of the first pool that names the token, whichever side carries it.
 */
function priceFromPools(
  pools: unknown[],
  token: TokenAddress,
  network: Network,
): number | null {
  const wanted = network === "solana" ? token : token.toLowerCase();
  for (const pool of pools) {
    const base = relationAddress(pick(pool, "relationships", "base_token", "data", "id"), network);
    const quote = relationAddress(pick(pool, "relationships", "quote_token", "data", "id"), network);
    const basePrice = toRate(pick(pool, "attributes", "base_token_price_usd"));
    const quotePrice = toRate(pick(pool, "attributes", "quote_token_price_usd"));
    if (base === wanted && basePrice !== null) return basePrice;
    if (quote === wanted && quotePrice !== null) return quotePrice;
  }
  return null;
}

/** One cache per run, keyed by network and token, so a token is fetched once. */
const cache = new Map<string, TokenPrice>();

/**
 * The keyless USD price and decimals of one token, served by GeckoTerminal
 * on every chain. See the file header for which endpoint feeds which field
 * and what a null means.
 */
export interface PriceOptions {
  /**
   * How many tokens may be looked up in one run.
   *
   * The source allows about thirty calls a minute, so a wallet that has
   * touched a hundred obscure tokens would take minutes to price. The
   * budget bounds the cost of a run. A token past the budget is reported
   * as having no price, which the engine already handles.
   */
  budget?: number;
}

export class GeckoTerminalPrice implements TokenPricePort {
  private spent = 0;

  constructor(private readonly options: PriceOptions = {}) {}

  async tokenInfo(network: Network, token: TokenAddress): Promise<TokenPrice> {
    // base58 mints are case sensitive, so the key keeps their case. EVM
    // tokens are canonical lowercase hex.
    const key = `${network}:${network === "solana" ? token : token.toLowerCase()}`;
    const cached = cache.get(key);
    if (cached) return cached;

    const budget = this.options.budget ?? 12;
    if (this.spent >= budget) {
      // The budget is spent. The token is priced as unknown rather than
      // guessed at, and the run moves on.
      const empty: TokenPrice = { usdRate: null, decimals: null };
      cache.set(key, empty);
      return empty;
    }
    this.spent += 1;

    // One call answers both questions. The token endpoint carries the
    // price and the decimals, so asking the pool endpoint as well would
    // double the cost of every lookup, and the source is rate limited
    // enough for that to matter.
    const result = await this.fetchToken(network, token);
    cache.set(key, result);
    return result;
  }

  /**
   * Read one token from the source.
   *
   * The token endpoint carries `price_usd` and `decimals`. When it cannot
   * be reached, the pools of the token are tried, which price the token but
   * do not report its decimals.
   */
  private async fetchToken(
    network: Network,
    token: TokenAddress,
  ): Promise<TokenPrice> {
    try {
      const url = `${GECKO_BASE}/networks/${network}/tokens/${token}`;
      const body = await fetchJson<TokenResponse>(url, {
        minIntervalMs: GECKOTERMINAL_MIN_INTERVAL_MS,
      });
      const attributes = pick(body, "data", "attributes");
      const usdRate = toRate(pick(attributes, "price_usd"));
      const decimals = toDecimals(pick(attributes, "decimals"));
      if (usdRate !== null || decimals !== null) return { usdRate, decimals };
    } catch {
      // The token endpoint could not answer. The pools may still price it.
    }

    try {
      const url = `${GECKO_BASE}/networks/${network}/tokens/${token}/pools?page=1`;
      const body = await fetchJson<PoolsResponse>(url, {
        minIntervalMs: GECKOTERMINAL_MIN_INTERVAL_MS,
      });
      return { usdRate: priceFromPools(body.data ?? [], token, network), decimals: null };
    } catch {
      return { usdRate: null, decimals: null };
    }
  }
}
