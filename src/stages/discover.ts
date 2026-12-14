/**
 * Stage 1: bulk address discovery.
 *
 * Walks the highest-volume pools of a network, reads the recent trades in
 * them, and ranks the wallets that show up. Every trade is stored, so the
 * candidates are a view over the facts rather than a second copy of them.
 */
import type { Store } from "../store/store";
import type { Address, Candidate, Network } from "../domain/types";
import type { PoolSource, PoolTradeSource, TradeTick } from "../sources/ports";

export interface DiscoverOptions {
  networks: Network[];
  /** How many pool pages to read per network. */
  poolPages?: number;
  /**
   * How many pools to read per network. The free tier of the source allows
   * roughly 30 calls a minute, and each pool costs one call, so this caps
   * the run time.
   */
  maxPools?: number;
  /** How many top wallets to keep per network. */
  topN?: number;
}

export interface DiscoverSummary {
  network: Network;
  poolsScanned: number;
  /** Pools whose trades could not be read, usually a rate limit. */
  poolsFailed: number;
  /** Why the failed pools could not be read. */
  failureReasons: string[];
  tradesSeen: number;
  candidatesFound: number;
  /** Addresses that appeared in more than one pool. */
  multiPoolAddresses: number;
}

/**
 * Record one trade seen in a pool.
 *
 * The pool source reports both sides of the swap, the token the wallet sent
 * and the token it received. Storing both keeps the trade paired, which the
 * wallet-level view of the explorer cannot do for a wallet whose trades
 * route through a helper contract.
 *
 * The discovery stage and the threshold fit both call this, so the two
 * cannot drift apart.
 */
export function recordPoolTrade(
  store: Store,
  network: Network,
  trade: TradeTick,
): void {
  // The price of each token comes with the trade, so it is recorded now
  // rather than looked up later at the cost of a rate limited call.
  if (trade.fromPriceUsd > 0) {
    store.setTokenPrice(network, trade.fromToken, trade.fromPriceUsd);
  }
  if (trade.toPriceUsd > 0) {
    store.setTokenPrice(network, trade.toToken, trade.toPriceUsd);
  }
  // The trade's own value and its two amounts give the price of each token
  // as well, for the chains whose pool source does not report a price.
  if (trade.fromDecimals > 0 && trade.toDecimals > 0 && trade.volumeUsd > 0) {
    const fromAmount = Number(trade.fromAmountBaseUnits) / 10 ** trade.fromDecimals;
    const toAmount = Number(trade.toAmountBaseUnits) / 10 ** trade.toDecimals;
    if (fromAmount > 0) {
      store.setTokenPrice(network, trade.fromToken, trade.volumeUsd / fromAmount);
    }
    if (toAmount > 0) {
      store.setTokenPrice(network, trade.toToken, trade.volumeUsd / toAmount);
    }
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
    token: trade.fromToken,
    symbol: null,
    decimals: trade.fromDecimals,
    amountBaseUnits: trade.fromAmountBaseUnits,
    usdValue: null,
  });
  store.upsertLeg({
    network,
    wallet: trade.wallet,
    txHash: trade.txHash,
    direction: "in",
    token: trade.toToken,
    symbol: null,
    decimals: trade.toDecimals,
    amountBaseUnits: trade.toAmountBaseUnits,
    usdValue: null,
  });
}

export class DiscoverStage {
  constructor(
    private readonly store: Store,
    private readonly pools: PoolSource,
    private readonly poolTrades: PoolTradeSource,
  ) {}

  async run(options: DiscoverOptions): Promise<DiscoverSummary[]> {
    const summaries: DiscoverSummary[] = [];
    for (const network of options.networks) {
      summaries.push(await this.runNetwork(network, options));
    }
    return summaries;
  }

  private async runNetwork(
    network: Network,
    options: DiscoverOptions,
  ): Promise<DiscoverSummary> {
    const poolPages = options.poolPages ?? 1;
    const maxPools = options.maxPools ?? 10;
    const topN = options.topN ?? 50;
    let poolsScanned = 0;
    let poolsFailed = 0;
    const failureReasons: string[] = [];
    let tradesSeen = 0;

    for (let page = 1; page <= poolPages; page++) {
      const poolPage = await this.pools.topPools(network, page);
      for (const pool of poolPage.items) {
        if (poolsScanned + poolsFailed >= maxPools) break;
        // One pool that cannot be read, usually a rate limit, must not end
        // the whole discovery. The run reports the failure and moves on.
        let trades;
        try {
          trades = await this.poolTrades.poolTrades(network, pool.pool);
        } catch (error) {
          poolsFailed += 1;
          failureReasons.push(
            error instanceof Error ? error.message.split("\n")[0] ?? "unknown error" : "unknown error",
          );
          continue;
        }
        poolsScanned += 1;

        for (const trade of trades.items) {
          tradesSeen += 1;
          recordPoolTrade(this.store, network, trade);
          this.store.linkPool(network, trade.wallet, trade.txHash, pool.pool);
        }

        // The candidates are rebuilt after each pool, so a run that is cut
        // short still leaves a usable ranking behind.
        this.store.rebuildCandidates(network);
      }
      if (poolPage.next === null || poolsScanned + poolsFailed >= maxPools) break;
    }

    this.store.rebuildCandidates(network);
    const ranked = this.store.listCandidates(network, topN);

    return {
      network,
      poolsScanned,
      poolsFailed,
      failureReasons,
      tradesSeen,
      candidatesFound: ranked.length,
      multiPoolAddresses: ranked.filter((candidate) => candidate.distinctPools > 1).length,
    };
  }

  /** The ranked wallets of one network. */
  top(network: Network, limit: number): Candidate[] {
    return this.store.listCandidates(network, limit);
  }
}

export type { Address };
