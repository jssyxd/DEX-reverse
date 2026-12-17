/**
 * Pure enrichment of stored recon trades into detailed trade records.
 *
 * Stored facts (trades + token legs) are never deleted. Native legs from
 * externally fetched transfers are attached to transactions that already
 * moved a token, USD values are derived only from governed prices, stable
 * constants, or the opposing leg of a swap, and only null/derived fields are
 * written back to the store.
 *
 * Each enriched leg records where its USD value came from (`usdSource`), and
 * each record carries semantic flags (`dust`, `passive_inbound`,
 * `spam_airdrop`) derived by `deriveTradeSemantics`.
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Store } from "../store/store";
import type {
  Address,
  LegRow,
  Network,
  Pairing,
  SourceId,
  TokenAddress,
  TradeRecord,
  TxHash,
} from "../domain/types";
import { formatHumanAmount } from "../export/tx-csv";
import type { ReceiptEvidenceRecord } from "./receipt-evidence";

export interface NativeTransfer {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  blockTimestamp: number;
  from: string;
  to: string;
  valueBaseUnits: bigint;
  isError?: boolean;
}

export interface PriceLookup {
  /** USD price of canonical asset (e.g. "ETH") at unix seconds; null when not covered. */
  priceAt(asset: string, tsSec: number): number | null;
}

export interface SqlitePriceLookup extends PriceLookup {
  close(): void;
}

export interface EnrichOptions {
  network: Network;
  wallet: Address;
  sinceSec: number;
  untilSec: number;
  prices?: PriceLookup;
  /** lowercase selector (e.g. "0x771d503f") -> decoded label */
  methodLabels?: Map<string, string>;
  /** Native movements fetched externally; only attached to txs that already have token legs. */
  nativeTransfers?: NativeTransfer[];
  /** Max age in seconds between a price bar and a trade timestamp; default 1800. */
  maxPriceAgeSec?: number;
  /** Default true: write derived fields back to the store. */
  persist?: boolean;
  /**
   * Opt-in: fill still-null leg USD values from persisted same-tx receipt
   * evidence (`swap_evidence`). Never overwrites a non-null USD value.
   */
  receiptEvidence?: boolean;
}

export type UsdSource =
  | "provided"
  | "stable"
  | "series"
  | "swap_implied"
  | "receipt_evidence"
  | null;

export interface EnrichedLeg {
  direction: "in" | "out";
  token: TokenAddress | null;
  symbol: string | null;
  decimals: number;
  amountBaseUnits: string;
  amountHuman: string;
  usdValue: number | null;
  usdSource: UsdSource;
}

export interface SemanticLegInput {
  direction: "in" | "out";
  token: TokenAddress | null;
  symbol: string | null;
  decimals: number;
  amountBaseUnits: bigint | string;
}

export type TradeAction =
  | "swap"
  | "transfer_in"
  | "transfer_out"
  | "wrap_unwrap"
  | "unknown";

export type TradeFlag = "dust" | "passive_inbound" | "spam_airdrop";

export interface ReceiptEvidenceFallback {
  status: "filled" | "not_filled";
  filledLegs: number;
  /** Why the fallback did not fill a leg, or null when it filled at least one. */
  reason: string | null;
}

export interface EnrichedTradeRecord {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  blockTimestamp: number;
  isoTime: string;
  action: TradeAction;
  side: "buy" | "sell" | null;
  pairing: Pairing;
  method: string | null;
  methodLabel: string | null;
  volumeUsd: number | null;
  feeNative: bigint | null;
  feeUsd: number | null;
  legs: EnrichedLeg[];
  flags: TradeFlag[];
  source: SourceId;
  /** Present only when --receipt-evidence found persisted evidence for this tx. */
  receiptEvidence?: ReceiptEvidenceFallback;
}

export interface EnrichResult {
  records: EnrichedTradeRecord[];
  updatedTrades: number;
  updatedLegs: number;
}

export interface NativeAssetInfo {
  symbol: string; // ETH / BNB / POL / AVAX / SOL
  decimals: number; // 18 (9 for solana)
  asset: string; // canonical price asset, see below
}

export const NATIVE_ASSETS: Record<Network, NativeAssetInfo> = {
  eth: { symbol: "ETH", decimals: 18, asset: "ETH" },
  bsc: { symbol: "BNB", decimals: 18, asset: "BNB" },
  base: { symbol: "ETH", decimals: 18, asset: "ETH" },
  arbitrum: { symbol: "ETH", decimals: 18, asset: "ETH" },
  polygon_pos: { symbol: "POL", decimals: 18, asset: "POL" },
  optimism: { symbol: "ETH", decimals: 18, asset: "ETH" },
  avax: { symbol: "AVAX", decimals: 18, asset: "AVAX" },
  zksync: { symbol: "ETH", decimals: 18, asset: "ETH" },
  scroll: { symbol: "ETH", decimals: 18, asset: "ETH" },
  linea: { symbol: "ETH", decimals: 18, asset: "ETH" },
  celo: { symbol: "CELO", decimals: 18, asset: "CELO" },
  solana: { symbol: "SOL", decimals: 9, asset: "SOL" },
};

/** Canonical asset by token contract address/mint (never by symbol). */
export const TOKEN_ASSETS: Record<Network, Record<string, string>> = {
  eth: {
    "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": "ETH",
    "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599": "BTC",
    "0x514910771af9ca656af840dff83e8264ecf986ca": "LINK",
    "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984": "UNI",
    "0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9": "AAVE",
    "0xb50721bcf8d664c30412cfbc6cf7a15145234ad1": "ARB",
  },
  arbitrum: {
    "0x82af49447d8a07e3bd95bd0d56f35241523fbab1": "ETH",
    "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f": "BTC",
    "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf": "BTC",
    "0x912ce59144191c1204e64559fe8253a0e49e6548": "ARB",
    "0xf97f4df75117a78c1a5a0dbb814af92458539fb4": "LINK",
    "0xfa7f8980b0f1e64a2062791cc3b0871572f1f7f0": "UNI",
    "0xba5ddd1f9d7f570dc94a51479a000e3bce967196": "AAVE",
  },
  base: {
    "0x4200000000000000000000000000000000000006": "ETH",
    "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf": "BTC",
  },
  optimism: {
    "0x4200000000000000000000000000000000000006": "ETH",
    "0x4200000000000000000000000000000000000042": "OP",
  },
  polygon_pos: {
    "0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270": "POL",
    "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619": "ETH",
  },
  avax: {
    "0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7": "AVAX",
    "0x152b9d0fdc40c096657f570a51e494bd4b943e50": "BTC",
    "0x49d5c2bdffac6ce2bfdb6640f4f80f226bc10bab": "ETH",
  },
  bsc: {
    "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c": "BNB",
    "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c": "BTC",
    "0x2170ed0880ac9a755fd29b2688956bd959f933f8": "ETH",
  },
  solana: {
    So11111111111111111111111111111111111111112: "SOL",
  },
  zksync: {},
  scroll: {},
  linea: {},
  celo: {},
};

/** USD stablecoin token addresses per chain (exact Solana case, lowercase EVM). */
export const STABLE_TOKENS: Record<Network, ReadonlySet<string>> = {
  eth: new Set([
    "0xdac17f958d2ee523a2206206994597c13d831ec7",
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "0x6b175474e89094c44da98b954eedeac495271d0f",
    "0x4fabb145d64652a948d72533023f6e7a623c7c53",
    "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409",
    "0x0000000000085d4780b73119b644ae5ecd22b376",
    "0x853d955acef822db058eb8505911ed77f175b99e",
    "0x4c9edd5852cd905f086c759e8383e09bff1e68b3",
  ]),
  arbitrum: new Set([
    "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8",
    "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",
    "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1",
  ]),
  base: new Set([
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca",
    "0x50c5725949a6f0c72e6c4a641f24049a917db0cb",
    "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2",
  ]),
  optimism: new Set([
    "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
    "0x7f5c764cbc14f9669b88837ca1490cca17c31607",
    "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58",
    "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1",
    "0x01bff41798a0bcf287b996046ca68b395dbc1071",
  ]),
  polygon_pos: new Set([
    "0xc2132d05d31c914a87c6611c10748aeb04b58e8f",
    "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
    "0x2791bca1f2de4661ed88a30c99a7a9449aa84174",
    "0x8f3cf7ad23cd3cadbd9735aff958023239c6a063",
  ]),
  avax: new Set([
    "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",
    "0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7",
  ]),
  bsc: new Set([
    "0x55d398326f99059ff775485246999027b3197955",
    "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d",
    "0xe9e7cea3dedca5984780bafc599bd69add087d56",
    "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409",
    "0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3",
  ]),
  solana: new Set([
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  ]),
  zksync: new Set(),
  scroll: new Set(),
  linea: new Set(),
  celo: new Set(),
};

/** Wrapped-native token address per chain (exact Solana case, lowercase EVM). */
export const WRAPPED_NATIVE_TOKENS: Record<Network, string | null> = {
  eth: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  bsc: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
  base: "0x4200000000000000000000000000000000000006",
  arbitrum: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
  polygon_pos: "0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270",
  optimism: "0x4200000000000000000000000000000000000006",
  avax: "0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7",
  zksync: "0x5aea5775959fbc2557cc8789bc1bf90a239d9a91",
  scroll: "0x5300000000000000000000000000000000000004",
  linea: "0xe5d7c2a44ffddf6b295a15c148167daaaf5cf34f",
  celo: null,
  solana: "So11111111111111111111111111111111111111112",
};

function tokenKey(network: Network, token: string): string {
  return network === "solana" ? token : token.toLowerCase();
}

/** True when the token contract/mint is a verified stablecoin on this chain. */
export function isStableToken(network: Network, token: TokenAddress | null): boolean {
  if (token === null) return false;
  return STABLE_TOKENS[network].has(tokenKey(network, token));
}

function legCategory(network: Network, leg: { token: TokenAddress | null }): string | null {
  if (leg.token === null) return NATIVE_ASSETS[network].asset;
  const key = tokenKey(network, leg.token);
  const asset = TOKEN_ASSETS[network][key];
  if (asset !== undefined) return asset;
  if (STABLE_TOKENS[network].has(key)) return "STABLE";
  return null;
}

export const STABLE_SYMBOLS: ReadonlySet<string> = new Set([
  "USDC",
  "USDC.E",
  "USDT",
  "USDT0",
  "USD₮0",
  "DAI",
  "BUSD",
  "FDUSD",
  "TUSD",
  "FRAX",
  "USDE",
  "USDBC",
  "USD+",
]);


/** Major assets that act as the quote side of a swap. */
const QUOTE_ASSETS: Record<string, true> = {
  ETH: true,
  BNB: true,
  POL: true,
  AVAX: true,
  SOL: true,
  BTC: true,
};

/** Quote priority tier: 0 stable, 1 wrapped/native major, 2 other canonical major, null non-quote. */
type QuoteTier = 0 | 1 | 2;

function quoteTier(network: Network, leg: SemanticLegInput): QuoteTier | null {
  if (isStableToken(network, leg.token)) return 0;
  if (leg.token === null) return 1;
  const wrapped = WRAPPED_NATIVE_TOKENS[network];
  if (wrapped !== null && tokenKey(network, leg.token) === wrapped) return 1;
  const asset = canonicalAsset(network, { token: leg.token, symbol: leg.symbol });
  if (asset !== null && QUOTE_ASSETS[asset] === true) return 2;
  return null;
}

function minQuoteTier(network: Network, legs: SemanticLegInput[]): QuoteTier | null {
  let best: QuoteTier | null = null;
  for (const leg of legs) {
    const tier = quoteTier(network, leg);
    if (tier !== null && (best === null || tier < best)) best = tier;
  }
  return best;
}

const SUSPICIOUS_SYMBOL = /https?:\/\/|www\.|\.com|\.io|\.in|verify|claim|eligible|airdrop|t\.me\//i;
const DUST_HUMAN_LIMIT = 1e-6;

function isDustLeg(leg: SemanticLegInput): boolean {
  let amount: bigint;
  try {
    amount =
      typeof leg.amountBaseUnits === "bigint"
        ? leg.amountBaseUnits
        : BigInt(leg.amountBaseUnits);
  } catch {
    return false;
  }
  const human = Number(formatHumanAmount(amount, leg.decimals));
  return Number.isFinite(human) && human <= DUST_HUMAN_LIMIT;
}

/**
 * Pure trade semantics shared by enrichment and log rendering.
 *
 * Side uses standard wallet semantics with legs' `in` = wallet received and
 * `out` = wallet sent:
 * - quote legs are tiered: stable (0) > wrapped/native major (1) > other
 *   canonical major (2)
 * - quote out + other in => buy; quote in + other out => sell
 * - equal tiers on both sides, neither side a quote, or wrap/unwrap and
 *   non-swaps => null.
 */
export function deriveTradeSemantics(
  network: Network,
  legs: SemanticLegInput[],
  context?: { method?: string | null; feeNative?: bigint | null },
): { action: TradeAction; side: "buy" | "sell" | null; flags: TradeFlag[] } {
  const hasIn = legs.some((leg) => leg.direction === "in");
  const hasOut = legs.some((leg) => leg.direction === "out");
  const categories = legs.map((leg) => legCategory(network, leg));
  const firstCategory = categories[0];
  const sameUnderlying =
    hasIn &&
    hasOut &&
    firstCategory !== undefined &&
    firstCategory !== null &&
    firstCategory !== "STABLE" &&
    categories.every((category) => category === firstCategory);
  let action: TradeAction;
  if (hasIn && hasOut) action = sameUnderlying ? "wrap_unwrap" : "swap";
  else if (hasIn) action = "transfer_in";
  else if (hasOut) action = "transfer_out";
  else action = "unknown";

  let side: "buy" | "sell" | null = null;
  if (action === "swap" && legs.every((leg) => leg.decimals > 0)) {
    const inLegs = legs.filter((leg) => leg.direction === "in");
    const outLegs = legs.filter((leg) => leg.direction === "out");
    const inTier = minQuoteTier(network, inLegs);
    const outTier = minQuoteTier(network, outLegs);
    if (inTier !== null && outTier !== null) {
      if (inTier < outTier) side = "sell";
      else if (outTier < inTier) side = "buy";
    } else if (outTier !== null) {
      side = "buy";
    } else if (inTier !== null) {
      side = "sell";
    }
  }

  const flags: TradeFlag[] = [];
  if (legs.length > 0 && legs.every(isDustLeg)) flags.push("dust");
  const method = context?.method ?? null;
  const feeNative = context?.feeNative ?? null;
  const passiveInbound =
    action === "transfer_in" &&
    (method === null || method === "") &&
    (network === "solana" || feeNative === null);
  if (passiveInbound) {
    flags.push("passive_inbound");
    if (
      legs.some(
        (leg) => leg.symbol !== null && SUSPICIOUS_SYMBOL.test(leg.symbol),
      )
    ) {
      flags.push("spam_airdrop");
    }
  }
  return { action, side, flags };
}

const ZERO_WIDTH_AND_CONTROL = /[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g;
const SELECTOR = /^0x[0-9a-fA-F]{8}$/;

function normalizeSymbol(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(ZERO_WIDTH_AND_CONTROL, "")
    .replace(/\.E$/, "");
}

/** True when the symbol names a USD stablecoin (legacy compatibility only; pricing is address-based). */
export function isStableSymbol(symbol: string | null | undefined): boolean {
  if (symbol === null || symbol === undefined) return false;
  const normalized = normalizeSymbol(symbol);
  return STABLE_SYMBOLS.has(normalized) || STABLE_SYMBOLS.has(symbol.trim().toUpperCase());
}

/** Canonical USD price asset for a leg, or null when it must be treated as long-tail. */
export function canonicalAsset(
  network: Network,
  leg: { token: TokenAddress | null; symbol: string | null },
): string | null {
  if (leg.token === null) return NATIVE_ASSETS[network].asset;
  const key = tokenKey(network, leg.token);
  if (STABLE_TOKENS[network].has(key)) return null;
  return TOKEN_ASSETS[network][key] ?? null;
}

function addrKey(value: string): string {
  return /^0x/i.test(value) ? value.toLowerCase() : value;
}

function isFinitePositive(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

type AgedPriceLookup = PriceLookup & {
  priceAtWithin?: (asset: string, tsSec: number, maxAgeSec: number) => number | null;
};

function lookupPrice(
  prices: PriceLookup | undefined,
  asset: string,
  tsSec: number,
  maxAgeSec: number,
): number | null {
  if (!prices) return null;
  try {
    const aged = prices as AgedPriceLookup;
    const value =
      typeof aged.priceAtWithin === "function"
        ? aged.priceAtWithin(asset, tsSec, maxAgeSec)
        : prices.priceAt(asset, tsSec);
    return isFinitePositive(value) ? value : null;
  } catch {
    return null;
  }
}

export function openPriceDb(path: string, options?: { maxAgeSec?: number }): SqlitePriceLookup {
  const defaultMaxAgeSec = options?.maxAgeSec ?? 1800;
  if (!existsSync(path)) {
    throw new Error(`price db not found or unreadable: ${path}`);
  }
  let candidate: Database | null = null;
  try {
    candidate = new Database(path, { readonly: true });
  } catch (error) {
    if (candidate !== null) {
      try {
        candidate.close();
      } catch {
        // Nothing more to release.
      }
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`price db not found or unreadable: ${path}: ${reason}`);
  }
  if (candidate === null) {
    throw new Error(`price db not found or unreadable: ${path}`);
  }
  const db: Database = candidate;
  try {
    db.query("SELECT asset, ts, close FROM prices LIMIT 1").get();
  } catch (error) {
    try {
      db.close();
    } catch {
      // Nothing more to release.
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `price db ${path} missing prices(asset, ts, close) schema: ${reason}`,
    );
  }
  let closed = false;
  const seriesDir = join(dirname(path), "price_series");
  const seriesCache = new Map<string, Float64Array | null>();

  function loadSeries(asset: string): Float64Array | null {
    const cached = seriesCache.get(asset);
    if (cached !== undefined) return cached;
    let series: Float64Array | null = null;
    try {
      const filePath = join(seriesDir, `${asset}.f64`);
      if (existsSync(filePath)) {
        const buffer = readFileSync(filePath);
        if (buffer.byteLength >= 16 && buffer.byteLength % 8 === 0) {
          const length = buffer.byteLength / 8;
          if (length % 2 === 0) {
            if (buffer.byteOffset % 8 === 0) {
              series = new Float64Array(
                buffer.buffer,
                buffer.byteOffset,
                length,
              );
            } else {
              const aligned = new ArrayBuffer(buffer.byteLength);
              new Uint8Array(aligned).set(buffer);
              series = new Float64Array(aligned);
            }
          }
        }
      }
    } catch {
      series = null;
    }
    seriesCache.set(asset, series);
    return series;
  }

  function querySeriesPrice(
    series: Float64Array,
    tsSec: number,
    maxAgeSec: number,
  ): number | null {
    const pairs = series.length / 2;
    let lo = 0;
    let hi = pairs - 1;
    let index = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (series[mid * 2]! <= tsSec) {
        index = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (index < 0) return null;
    const ts = series[index * 2]!;
    const close = series[index * 2 + 1]!;
    if (tsSec - ts > maxAgeSec) return null;
    return isFinitePositive(close) ? close : null;
  }

  function queryPrice(asset: string, tsSec: number, maxAgeSec: number): number | null {
    if (closed) return null;
    const series = loadSeries(asset);
    if (series !== null) {
      return querySeriesPrice(series, tsSec, maxAgeSec);
    }
    try {
      const row = db
        .query<{ close: number }, [string, number, number]>(
          `SELECT close FROM prices
           WHERE asset = ? AND ts <= ? AND ts >= ?
           ORDER BY ts DESC LIMIT 1`,
        )
        .get(asset, tsSec, tsSec - maxAgeSec);
      if (!row) return null;
      return isFinitePositive(row.close) ? row.close : null;
    } catch {
      return null;
    }
  }

  const lookup = {
    priceAt(asset: string, tsSec: number): number | null {
      return queryPrice(asset, tsSec, defaultMaxAgeSec);
    },
    priceAtWithin(asset: string, tsSec: number, maxAgeSec: number): number | null {
      return queryPrice(asset, tsSec, maxAgeSec);
    },
    close(): void {
      if (closed) return;
      closed = true;
      seriesCache.clear();
      try {
        db.close();
      } catch {
        // Already closed, nothing to release.
      }
    },
  };
  return lookup;
}

interface WorkLeg {
  direction: "in" | "out";
  token: TokenAddress | null;
  symbol: string | null;
  decimals: number;
  amountBaseUnits: bigint;
  usdValue: number | null;
  usdSource: UsdSource;
  originalUsd: number | null;
  addedNative: boolean;
  replacedNative: boolean;
}

function toWorkLeg(leg: LegRow): WorkLeg {
  return {
    direction: leg.direction,
    token: leg.token,
    symbol: leg.symbol,
    decimals: leg.decimals,
    amountBaseUnits: leg.amountBaseUnits,
    usdValue: leg.usdValue,
    usdSource: leg.usdValue !== null ? "provided" : null,
    originalUsd: leg.usdValue,
    addedNative: false,
    replacedNative: false,
  };
}

interface SideTotals {
  legs: WorkLeg[];
  allPriced: boolean;
  sum: number | null;
}

function sideTotals(legs: WorkLeg[], direction: "in" | "out"): SideTotals {
  const sideLegs = legs.filter((leg) => leg.direction === direction);
  let sum = 0;
  let allPriced = sideLegs.length > 0;
  for (const leg of sideLegs) {
    if (leg.usdValue === null) {
      allPriced = false;
      continue;
    }
    sum += leg.usdValue;
  }
  return {
    legs: sideLegs,
    allPriced,
    sum: allPriced && Number.isFinite(sum) ? sum : null,
  };
}

function compareLegs(a: WorkLeg, b: WorkLeg): number {
  const directionOrder: Record<"in" | "out", number> = { in: 0, out: 1 };
  const byDirection = directionOrder[a.direction] - directionOrder[b.direction];
  if (byDirection !== 0) return byDirection;
  const tokenA = a.token ?? "";
  const tokenB = b.token ?? "";
  if (tokenA !== tokenB) return tokenA < tokenB ? -1 : 1;
  const symbolA = a.symbol ?? "";
  const symbolB = b.symbol ?? "";
  if (symbolA !== symbolB) return symbolA < symbolB ? -1 : 1;
  return 0;
}

function toEnrichedLeg(leg: WorkLeg): EnrichedLeg {
  return {
    direction: leg.direction,
    token: leg.token,
    symbol: leg.symbol,
    decimals: leg.decimals,
    amountBaseUnits: leg.amountBaseUnits.toString(),
    amountHuman: formatHumanAmount(leg.amountBaseUnits, leg.decimals),
    usdValue: leg.usdValue,
    usdSource: leg.usdSource,
  };
}

function tokenIdentity(network: Network, token: string | null): string {
  if (token === null) return "native";
  const trimmed = token.trim();
  if (trimmed === "") return "native";
  if (network !== "solana" && /^0x0{40}$/i.test(trimmed)) return "native";
  return tokenKey(network, trimmed);
}

function notFilled(reason: string): ReceiptEvidenceFallback {
  return { status: "not_filled", filledLegs: 0, reason };
}

/**
 * Conservative USD fallback from persisted same-tx receipt evidence.
 *
 * The evidence must be a successful resolved-wallet swap with a two-leg
 * exchange rate, and every trade leg must match one evidence leg on
 * direction, token identity (address/mint/native), base-unit amount and
 * decimals. Only still-null USD values are filled; anything ambiguous or
 * mismatched leaves the leg null and records a reason.
 */
function applyReceiptEvidence(
  network: Network,
  wallet: Address,
  legs: WorkLeg[],
  evidence: ReceiptEvidenceRecord,
): ReceiptEvidenceFallback {
  if (evidence.network !== network) return notFilled("network_mismatch");
  if (evidence.wallet === null || addrKey(evidence.wallet) !== addrKey(wallet)) {
    return notFilled("wallet_mismatch");
  }
  if (evidence.status !== "success") return notFilled("evidence_not_successful");
  if (evidence.action !== "swap") return notFilled("not_swap");
  const rate = evidence.exchangeRate;
  if (rate === null) return notFilled("exchange_rate_unavailable");
  if (evidence.legs.length !== 2) return notFilled("evidence_ambiguous");
  const evidenceIn = evidence.legs.filter((leg) => leg.direction === "in");
  const evidenceOut = evidence.legs.filter((leg) => leg.direction === "out");
  if (evidenceIn.length !== 1 || evidenceOut.length !== 1) {
    return notFilled("evidence_ambiguous");
  }
  if (
    tokenIdentity(network, evidenceIn[0]!.token) !==
      tokenIdentity(network, rate.inToken) ||
    tokenIdentity(network, evidenceOut[0]!.token) !==
      tokenIdentity(network, rate.outToken)
  ) {
    return notFilled("evidence_inconsistent");
  }
  if (legs.length === 0) return notFilled("no_trade_legs");

  type EvidenceMatch = {
    leg: WorkLeg;
    human: string;
    price: number | null;
  };
  const byKey = new Map<
    string,
    { amountBaseUnits: bigint; human: string; price: number | null }
  >();
  for (const evidenceLeg of evidence.legs) {
    const key = `${evidenceLeg.direction}:${tokenIdentity(network, evidenceLeg.token)}`;
    if (byKey.has(key)) return notFilled("evidence_ambiguous");
    let amountBaseUnits: bigint;
    try {
      amountBaseUnits = BigInt(evidenceLeg.amountBaseUnits);
    } catch {
      return notFilled("evidence_inconsistent");
    }
    byKey.set(key, {
      amountBaseUnits,
      human:
        evidenceLeg.direction === "in"
          ? rate.inAmountHuman
          : rate.outAmountHuman,
      price: evidenceLeg.direction === "in" ? rate.usdPerIn : rate.usdPerOut,
    });
  }

  const matches: EvidenceMatch[] = [];
  for (const leg of legs) {
    const key = `${leg.direction}:${tokenIdentity(network, leg.token)}`;
    const evidenceLeg = byKey.get(key);
    if (evidenceLeg === undefined) return notFilled("token_mismatch");
    if (leg.amountBaseUnits !== evidenceLeg.amountBaseUnits) {
      return notFilled("amount_mismatch");
    }
    if (!Number.isSafeInteger(leg.decimals) || leg.decimals <= 0) {
      return notFilled("decimals_unknown");
    }
    const human = formatHumanAmount(leg.amountBaseUnits, leg.decimals);
    if (human !== evidenceLeg.human) return notFilled("decimals_mismatch");
    matches.push({ leg, human, price: evidenceLeg.price });
  }

  const unpriced = matches.filter((match) => match.leg.usdValue === null);
  if (unpriced.length === 0) return notFilled("usd_already_present");

  let filledLegs = 0;
  let priceUnavailable = false;
  for (const match of unpriced) {
    const price = match.price;
    if (price === null || !Number.isFinite(price) || price <= 0) {
      priceUnavailable = true;
      continue;
    }
    const human = Number(match.human);
    const usd = human * price;
    if (!Number.isFinite(usd) || usd < 0) {
      priceUnavailable = true;
      continue;
    }
    match.leg.usdValue = usd;
    match.leg.usdSource = "receipt_evidence";
    filledLegs += 1;
  }
  if (filledLegs > 0) {
    return { status: "filled", filledLegs, reason: null };
  }
  return notFilled(priceUnavailable ? "price_unavailable" : "no_fill");
}

function enrichOneTrade(
  trade: TradeRecord,
  options: EnrichOptions,
  nativeByTx: Map<string, NativeTransfer[]>,
  maxAgeSec: number,
  storedVolume: number | null,
  receiptEvidence: ReceiptEvidenceRecord | null,
): {
  record: EnrichedTradeRecord;
  legsToUpsert: WorkLeg[];
  legChanges: number;
  tradeChanged: boolean;
  labelToWrite: string | null;
  volumeToWrite: number | null;
} {
  const network = options.network;
  const wallet = options.wallet;
  const legs: WorkLeg[] = trade.legs.map(toWorkLeg);

  let nativeChanged = false;
  const hasTokenLeg = trade.legs.some((leg) => leg.token !== null);
  if (hasTokenLeg) {
    const transfers = nativeByTx.get(addrKey(trade.txHash)) ?? [];
    let nativeIn = 0n;
    let nativeOut = 0n;
    let validTransfers = 0;
    for (const transfer of transfers) {
      if (transfer.network !== network) continue;
      if (addrKey(transfer.wallet) !== addrKey(wallet)) continue;
      if (addrKey(transfer.txHash) !== addrKey(trade.txHash)) continue;
      if (transfer.isError === true) continue;
      if (transfer.valueBaseUnits <= 0n) continue;
      validTransfers += 1;
      if (addrKey(transfer.from) === addrKey(wallet)) nativeOut += transfer.valueBaseUnits;
      if (addrKey(transfer.to) === addrKey(wallet)) nativeIn += transfer.valueBaseUnits;
    }
    if (validTransfers > 0) {
      const cancelled = nativeIn > 0n && nativeIn === nativeOut;
      if (!cancelled) {
        const native = NATIVE_ASSETS[network];
        for (const [direction, sum] of [
          ["in", nativeIn],
          ["out", nativeOut],
        ] as const) {
          if (sum <= 0n) continue;
          const existing = legs.find(
            (leg) => leg.token === null && leg.direction === direction,
          );
          if (existing) {
            if (existing.amountBaseUnits !== sum) {
              existing.amountBaseUnits = sum;
              existing.symbol = native.symbol;
              existing.decimals = native.decimals;
              existing.usdValue = null;
              existing.usdSource = null;
              existing.originalUsd = null;
              existing.replacedNative = true;
              nativeChanged = true;
            }
            continue;
          }
          legs.push({
            direction,
            token: null,
            symbol: native.symbol,
            decimals: native.decimals,
            amountBaseUnits: sum,
            usdValue: null,
            usdSource: null,
            originalUsd: null,
            addedNative: true,
            replacedNative: false,
          });
          nativeChanged = true;
        }
      }
    }
  }
  const hasIn = legs.some((leg) => leg.direction === "in");
  const hasOut = legs.some((leg) => leg.direction === "out");
  const pairing: Pairing = hasIn && hasOut ? "paired" : hasIn || hasOut ? "partial" : "unknown";
  const semantics = deriveTradeSemantics(network, legs, {
    method: trade.method,
    feeNative: trade.feeNative,
  });
  const action = semantics.action;
  const flags = semantics.flags;

  // Fill only null leg USD values.
  for (const leg of legs) {
    if (leg.usdValue !== null) continue;
    if (leg.decimals <= 0) continue;
    const human = Number(formatHumanAmount(leg.amountBaseUnits, leg.decimals));
    if (isStableToken(network, leg.token)) {
      if (Number.isFinite(human)) {
        leg.usdValue = human;
        leg.usdSource = "stable";
      }
      continue;
    }
    const asset = canonicalAsset(network, { token: leg.token, symbol: leg.symbol });
    if (asset === null) continue;
    const price = lookupPrice(options.prices, asset, trade.blockTimestamp, maxAgeSec);
    if (price === null) continue;
    const usd = human * price;
    if (Number.isFinite(usd)) {
      leg.usdValue = usd;
      leg.usdSource = "series";
    }
  }

  // Propagate a known swap side's total to a single unpriced leg on the other side.
  if (action === "swap") {
    const inTotals = sideTotals(legs, "in");
    const outTotals = sideTotals(legs, "out");
    if (
      inTotals.allPriced &&
      inTotals.sum !== null &&
      !outTotals.allPriced &&
      outTotals.legs.length === 1 &&
      outTotals.legs[0]!.decimals > 0 &&
      outTotals.legs[0]!.usdValue === null
    ) {
      outTotals.legs[0]!.usdValue = inTotals.sum;
      outTotals.legs[0]!.usdSource = "swap_implied";
    } else if (
      outTotals.allPriced &&
      outTotals.sum !== null &&
      !inTotals.allPriced &&
      inTotals.legs.length === 1 &&
      inTotals.legs[0]!.decimals > 0 &&
      inTotals.legs[0]!.usdValue === null
    ) {
      inTotals.legs[0]!.usdValue = outTotals.sum;
      inTotals.legs[0]!.usdSource = "swap_implied";
    }
  }

  // Opt-in conservative fallback from persisted same-tx receipt evidence.
  // Runs after normal pricing and swap-implied propagation, so it can only
  // fill legs still missing a USD value.
  const receiptEvidenceReport =
    options.receiptEvidence === true && receiptEvidence !== null
      ? applyReceiptEvidence(network, wallet, legs, receiptEvidence)
      : undefined;

  // Volume: all-or-none on one side, preserving existing source volume.
  // A stored non-null volume is replaced only when a derived native leg
  // changed and a fresh computed volume exists (the old value may be stale
  // enrichment output; source volumes are never overwritten otherwise).
  const outTotals = sideTotals(legs, "out");
  const inTotals = sideTotals(legs, "in");
  const computedVolume = action === "wrap_unwrap" ? null : (outTotals.sum ?? inTotals.sum);
  let volumeUsd = storedVolume !== null ? storedVolume : computedVolume;
  let replaceVolume = false;
  if (
    nativeChanged &&
    computedVolume !== null &&
    storedVolume !== null &&
    computedVolume !== storedVolume
  ) {
    volumeUsd = computedVolume;
    replaceVolume = true;
  }

  // A pre-existing source-provided side wins over the derived semantics.
  const side: "buy" | "sell" | null = trade.side ?? semantics.side;
  // Fee USD from the native asset price when the source did not provide one.
  let feeUsd: number | null = trade.feeUsd;
  if (feeUsd === null && trade.feeNative !== null) {
    const native = NATIVE_ASSETS[network];
    const price = lookupPrice(options.prices, native.asset, trade.blockTimestamp, maxAgeSec);
    if (price !== null) {
      const value = (Number(trade.feeNative) / 10 ** native.decimals) * price;
      if (Number.isFinite(value)) feeUsd = value;
    }
  }

  // Method label decoding.
  const rawMethod = trade.method;
  let methodLabel: string | null = null;
  if (rawMethod !== null && rawMethod !== "") {
    const decoded = options.methodLabels?.get(rawMethod.toLowerCase());
    if (decoded !== undefined) methodLabel = decoded;
    else if (!SELECTOR.test(rawMethod)) methodLabel = rawMethod;
  }
  const isSelector = rawMethod !== null && SELECTOR.test(rawMethod);
  const labelToWrite = isSelector && methodLabel !== null ? methodLabel : null;

  // Leg changes: native legs added/replaced, or a null USD filled.
  const legsToUpsert: WorkLeg[] = [];
  let legChanges = 0;
  for (const leg of legs) {
    const usdFilled = leg.originalUsd === null && leg.usdValue !== null;
    if (leg.addedNative) {
      legChanges += 1;
      legsToUpsert.push(leg);
    } else if (leg.replacedNative) {
      legChanges += 1;
      legsToUpsert.push(leg);
    } else if (usdFilled) {
      legChanges += 1;
      legsToUpsert.push(leg);
    }
  }

  const methodChanged =
    labelToWrite !== null && (rawMethod === null || rawMethod !== labelToWrite);
  const tradeChanged =
    legChanges > 0 ||
    trade.side !== side ||
    (trade.feeUsd === null && feeUsd !== null) ||
    (storedVolume === null && volumeUsd !== null) ||
    replaceVolume ||
    methodChanged;
  const volumeToWrite = replaceVolume ? volumeUsd : null;

  legs.sort(compareLegs);
  const record: EnrichedTradeRecord = {
    network: trade.network,
    wallet: trade.wallet,
    txHash: trade.txHash,
    blockNumber: trade.blockNumber,
    blockTimestamp: trade.blockTimestamp,
    isoTime: new Date(trade.blockTimestamp * 1000).toISOString(),
    action,
    side,
    pairing,
    method: rawMethod,
    methodLabel,
    volumeUsd,
    feeNative: trade.feeNative,
    feeUsd,
    legs: legs.map(toEnrichedLeg),
    flags,
    source: trade.source,
    ...(receiptEvidenceReport !== undefined
      ? { receiptEvidence: receiptEvidenceReport }
      : {}),
  };

  return {
    record,
    legsToUpsert,
    legChanges,
    tradeChanged,
    labelToWrite,
    volumeToWrite,
  };
}

export function enrichWallet(store: Store, options: EnrichOptions): EnrichResult {
  const persist = options.persist !== false;
  const maxAgeSec = options.maxPriceAgeSec ?? 1800;
  const nativeByTx = new Map<string, NativeTransfer[]>();
  for (const transfer of options.nativeTransfers ?? []) {
    const key = addrKey(transfer.txHash);
    const list = nativeByTx.get(key);
    if (list) list.push(transfer);
    else nativeByTx.set(key, [transfer]);
  }

  const receiptEvidenceByTx = new Map<string, ReceiptEvidenceRecord>();
  if (options.receiptEvidence === true) {
    for (const evidence of store.listSwapEvidence(options.network, options.wallet)) {
      if (evidence.wallet === null) continue;
      if (addrKey(evidence.wallet) !== addrKey(options.wallet)) continue;
      receiptEvidenceByTx.set(addrKey(evidence.txHash), evidence);
    }
  }

  const trades = store.listTradesInWindow(
    options.network,
    options.wallet,
    options.sinceSec,
    options.untilSec,
  );

  // One query for all raw stored volumes in the same window; enrichment then
  // never issues a per-trade SELECT.
  const storedVolumes = new Map<string, number | null>();
  const volumeRows = store.db
    .query<
      { tx_hash: string; volume_usd: number | null },
      [Network, string, number, number]
    >(
      `SELECT tx_hash, volume_usd FROM trades
       WHERE network = ? AND wallet = ? AND block_timestamp >= ? AND block_timestamp <= ?`,
    )
    .all(options.network, options.wallet, options.sinceSec, options.untilSec);
  for (const row of volumeRows) storedVolumes.set(row.tx_hash, row.volume_usd);

  const records: EnrichedTradeRecord[] = [];
  let updatedTrades = 0;
  let updatedLegs = 0;

  for (const trade of trades) {
    const storedVolume = storedVolumes.has(trade.txHash)
      ? storedVolumes.get(trade.txHash)!
      : trade.volumeUsd;
    const enriched = enrichOneTrade(
      trade,
      options,
      nativeByTx,
      maxAgeSec,
      storedVolume,
      receiptEvidenceByTx.get(addrKey(trade.txHash)) ?? null,
    );
    records.push(enriched.record);

    if (!persist) continue;

    for (const leg of enriched.legsToUpsert) {
      if (leg.replacedNative) {
        store.replaceNativeLeg(
          trade.network,
          trade.wallet,
          trade.txHash,
          leg.direction,
          leg.amountBaseUnits,
          leg.usdValue,
        );
      } else {
        store.upsertLeg({
          network: trade.network,
          wallet: trade.wallet,
          txHash: trade.txHash,
          direction: leg.direction,
          token: leg.token,
          symbol: leg.symbol,
          decimals: leg.decimals,
          amountBaseUnits: leg.amountBaseUnits,
          usdValue: leg.usdValue,
        });
      }
    }

    store.upsertTrade({
      network: trade.network,
      wallet: trade.wallet,
      txHash: trade.txHash,
      blockNumber: trade.blockNumber,
      blockTimestamp: trade.blockTimestamp,
      source: trade.source,
      method: trade.method,
      nonce: trade.nonce,
      gasUsed: trade.gasUsed,
      gasLimit: trade.gasLimit,
      gasPrice: trade.gasPrice,
      feeUsd: enriched.record.feeUsd,
      feeNative: trade.feeNative,
      volumeUsd: enriched.record.volumeUsd,
      side: enriched.record.side,
    });

    if (enriched.volumeToWrite !== null) {
      store.setTradeVolume(
        trade.network,
        trade.wallet,
        trade.txHash,
        enriched.volumeToWrite,
      );
    }

    if (enriched.labelToWrite !== null) {
      store.setTradeMethod(
        trade.network,
        trade.wallet,
        trade.txHash,
        enriched.labelToWrite,
      );
    }

    if (enriched.legChanges > 0) updatedLegs += enriched.legChanges;
    if (enriched.tradeChanged) updatedTrades += 1;
  }

  return { records, updatedTrades, updatedLegs };
}

export function renderTradeRecordLine(record: EnrichedTradeRecord): string {
  return JSON.stringify(record, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}
