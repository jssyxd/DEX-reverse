/**
 * Tiered candidate-wallet discovery from GeckoTerminal top pools and their
 * recent trades.
 *
 * Only the pool list and per-pool trade windows are read. Token decimals and
 * prices are not resolved here: discovery ranks wallets by the USD volume the
 * trade items already carry.
 */
import type { Network, PoolKey, TokenAddress } from "../domain/types";
import type { Store } from "../store/store";
import { parseGeckoPool, parseGeckoTrade, type GeckoTradeDraft } from "../sources/adapters";
import { GECKOTERMINAL_MIN_INTERVAL_MS, fetchJson } from "../net/http";

const DEFAULT_TARGETS = [10, 100, 1000, 2000];
const GECKO_BASE = "https://api.geckoterminal.com/api/v2";
const POOLS_PER_PAGE = 20;

interface GeckoList {
  data?: unknown[];
}

export interface TierAddress {
  rank: number;
  address: string;
  tradeCount: number;
  buyCount: number;
  sellCount: number;
  totalVolumeUsd: number;
  distinctPools: number;
  firstSeenAt: number;
  lastSeenAt: number;
  source?: "pool" | "holder";
  holderTokens?: string[];
}

export interface TierSnapshot {
  target: number;
  reached: boolean;
  count: number;
  addresses: TierAddress[];
}

export interface TierDiscoveryReport {
  network: Network;
  generatedAt: string;
  targets: number[];
  poolsScanned: number;
  poolsFailed: number;
  tradesSeen: number;
  uniqueWallets: number;
  tiers: TierSnapshot[];
  failureReasons: string[];
  source?: "pools" | "holders";
}

export interface DiscoverTierOptions {
  network: Network;
  targets?: number[];
  maxPools: number;
  poolPages?: number;
  minIntervalMs?: number;
  onProgress?: (progress: {
    poolsScanned: number;
    poolsFailed: number;
    tradesSeen: number;
    uniqueWallets: number;
  }) => void;
  /** Called once for each successfully scanned pool with its parsed trades. */
  onTrades?: (
    trades: GeckoTradeDraft[],
    context: { network: Network; pool: PoolKey },
  ) => void | Promise<void>;
}

function humanAmountUsd(value: string | null, priceUsd: number): number | null {
  if (value === null || value === "" || priceUsd <= 0) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return amount * priceUsd;
}

/**
 * Persist discovered pool trades into the store so later history/RPC stages
 * know which tokens a wallet touched and retain paired swap records.
 *
 * Discovery trades carry human-decimal amounts without token decimals, so
 * legs start with unknown units (decimals 0, amount 0). A later history
 * flow upsert fills the canonical decimals and base units; the paired
 * token directions, USD volume and cached pool prices are kept now.
 */
export function persistDiscoveredTrades(
  store: Store,
  network: Network,
  pool: PoolKey,
  trades: GeckoTradeDraft[],
): void {
  for (const trade of trades) {
    if (trade.fromPriceUsd > 0) {
      store.setTokenPrice(network, trade.fromToken, trade.fromPriceUsd);
    }
    if (trade.toPriceUsd > 0) {
      store.setTokenPrice(network, trade.toToken, trade.toPriceUsd);
    }
    store.upsertTrade({
      network,
      wallet: trade.wallet,
      txHash: trade.txHash,
      blockNumber: trade.blockNumber,
      blockTimestamp: trade.blockTimestamp,
      volumeUsd: trade.volumeUsd,
      side: trade.kind,
      source: "geckoterminal",
    });
    store.upsertLeg({
      network,
      wallet: trade.wallet,
      txHash: trade.txHash,
      direction: "out",
      token: trade.fromToken as TokenAddress,
      symbol: null,
      decimals: 0,
      amountBaseUnits: 0n,
      usdValue: humanAmountUsd(trade.fromAmountHuman, trade.fromPriceUsd),
    });
    store.upsertLeg({
      network,
      wallet: trade.wallet,
      txHash: trade.txHash,
      direction: "in",
      token: trade.toToken as TokenAddress,
      symbol: null,
      decimals: 0,
      amountBaseUnits: 0n,
      usdValue: humanAmountUsd(trade.toAmountHuman, trade.toPriceUsd),
    });
    store.linkPool(network, trade.wallet, trade.txHash, trade.pool ?? pool);
  }
}

interface WalletAggregate {
  address: string;
  tradeCount: number;
  buyCount: number;
  sellCount: number;
  totalVolumeUsd: number;
  pools: Set<string>;
  firstSeenAt: number;
  lastSeenAt: number;
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/)[0] ?? message;
}

export function aggregateWalletTrades(
  network: Network,
  trades: GeckoTradeDraft[],
  targets: number[] = DEFAULT_TARGETS,
): { ranked: TierAddress[]; tiers: TierSnapshot[]; uniqueWallets: number } {
  void network;
  const byWallet = new Map<string, WalletAggregate>();

  for (const trade of trades) {
    const address = trade.wallet as string;
    let entry = byWallet.get(address);
    if (!entry) {
      entry = {
        address,
        tradeCount: 0,
        buyCount: 0,
        sellCount: 0,
        totalVolumeUsd: 0,
        pools: new Set<string>(),
        firstSeenAt: trade.blockTimestamp,
        lastSeenAt: trade.blockTimestamp,
      };
      byWallet.set(address, entry);
    }
    entry.tradeCount += 1;
    if (trade.kind === "buy") entry.buyCount += 1;
    else entry.sellCount += 1;
    entry.totalVolumeUsd += trade.volumeUsd;
    entry.pools.add(trade.pool as string);
    if (trade.blockTimestamp < entry.firstSeenAt) entry.firstSeenAt = trade.blockTimestamp;
    if (trade.blockTimestamp > entry.lastSeenAt) entry.lastSeenAt = trade.blockTimestamp;
  }

  const sorted = [...byWallet.values()].sort((a, b) => {
    if (b.totalVolumeUsd !== a.totalVolumeUsd) return b.totalVolumeUsd - a.totalVolumeUsd;
    if (b.tradeCount !== a.tradeCount) return b.tradeCount - a.tradeCount;
    if (a.address < b.address) return -1;
    if (a.address > b.address) return 1;
    return 0;
  });

  const ranked = sorted.map(
    (wallet, index): TierAddress => ({
      rank: index + 1,
      address: wallet.address,
      tradeCount: wallet.tradeCount,
      buyCount: wallet.buyCount,
      sellCount: wallet.sellCount,
      totalVolumeUsd: wallet.totalVolumeUsd,
      distinctPools: wallet.pools.size,
      firstSeenAt: wallet.firstSeenAt,
      lastSeenAt: wallet.lastSeenAt,
      source: "pool",
    }),
  );

  const sortedTargets = [...targets].sort((a, b) => a - b);
  const tiers = sortedTargets.map((target): TierSnapshot => {
    const addresses = ranked.slice(0, target);
    return {
      target,
      reached: ranked.length >= target,
      count: addresses.length,
      addresses,
    };
  });

  return { ranked, tiers, uniqueWallets: ranked.length };
}

export async function discoverTiers(options: DiscoverTierOptions): Promise<TierDiscoveryReport> {
  const { network, maxPools, onProgress } = options;
  const targets = [...(options.targets ?? DEFAULT_TARGETS)].sort((a, b) => a - b);
  const poolPages = options.poolPages ?? Math.ceil(maxPools / POOLS_PER_PAGE);
  const envInterval = Number(process.env.RECON_GECKO_INTERVAL_MS);
  const parsedEnvInterval = Number.isFinite(envInterval) ? envInterval : undefined;
  const demoKey = process.env.COINGECKO_DEMO_API_KEY?.trim();
  const apiBase = demoKey
    ? "https://api.coingecko.com/api/v3/onchain"
    : GECKO_BASE;
  const extraHeaders: Record<string, string> = demoKey
    ? { "x-cg-demo-api-key": demoKey }
    : {};
  const minIntervalMs =
    options.minIntervalMs ??
    parsedEnvInterval ??
    (demoKey ? 650 : GECKOTERMINAL_MIN_INTERVAL_MS);

  const drafts: GeckoTradeDraft[] = [];
  const failureReasons: string[] = [];
  let poolsScanned = 0;
  let poolsFailed = 0;
  let tradesSeen = 0;

  let page = 1;
  while (poolsScanned + poolsFailed < maxPools && page <= poolPages) {
    const url = `${apiBase}/networks/${network}/pools?page=${page}`;
    let body: GeckoList;
    try {
      body = await fetchJson<GeckoList>(url, {
        minIntervalMs,
        headers: extraHeaders,
      });
    } catch (error) {
      failureReasons.push(firstLine(error));
      break;
    }

    const poolItems = Array.isArray(body.data) ? body.data : [];
    if (poolItems.length === 0) break;

    for (const rawPool of poolItems) {
      if (poolsScanned + poolsFailed >= maxPools) break;
      let scanned: { pool: PoolKey; drafts: GeckoTradeDraft[] } | null = null;
      try {
        const pool = parseGeckoPool(rawPool, network);
        const tradesUrl = `${apiBase}/networks/${network}/pools/${pool.pool}/trades`;
        const tradesBody = await fetchJson<GeckoList>(tradesUrl, {
          minIntervalMs,
          headers: extraHeaders,
        });
        const tradeItems = Array.isArray(tradesBody.data) ? tradesBody.data : [];
        const poolDrafts: GeckoTradeDraft[] = [];
        for (const rawTrade of tradeItems) {
          let draft: GeckoTradeDraft | null;
          try {
            draft = parseGeckoTrade(rawTrade, network, pool.pool);
          } catch {
            continue;
          }
          if (!draft) continue;
          poolDrafts.push(draft);
        }
        scanned = { pool: pool.pool, drafts: poolDrafts };
      } catch (error) {
        poolsFailed += 1;
        failureReasons.push(firstLine(error));
      }
      if (scanned !== null) {
        poolsScanned += 1;
        await options.onTrades?.(scanned.drafts, {
          network,
          pool: scanned.pool,
        });
        drafts.push(...scanned.drafts);
        tradesSeen += scanned.drafts.length;
      }

      const aggregate = aggregateWalletTrades(network, drafts, targets);
      onProgress?.({
        poolsScanned,
        poolsFailed,
        tradesSeen,
        uniqueWallets: aggregate.uniqueWallets,
      });
    }

    if (poolItems.length !== POOLS_PER_PAGE) break;
    page += 1;
  }

  const aggregate = aggregateWalletTrades(network, drafts, targets);
  return {
    network,
    generatedAt: new Date().toISOString(),
    targets,
    poolsScanned,
    poolsFailed,
    tradesSeen,
    uniqueWallets: aggregate.uniqueWallets,
    tiers: aggregate.tiers,
    failureReasons,
    source: "pools",
  };
}
