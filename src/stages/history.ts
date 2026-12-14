/**
 * Stage 2: per-address trade history.
 *
 * Reads a wallet's token movements and its transactions and stores them as
 * one trade per transaction. The two streams arrive separately from the
 * source, so each is persisted on its own and joined when the trades are
 * read back. Every write is keyed by something the source guarantees to be
 * stable, so an interrupted fetch resumes without duplicating a leg or
 * losing one.
 */
import type { Store } from "../store/store";
import type { Address, Network, TokenAddress } from "../domain/types";
import { nativeTokenAddress } from "../domain/ids";
import type {
  FlowTick,
  TokenPriceSource,
  TxTick,
  WalletFlowSource,
  WalletTxSource,
} from "../sources/ports";

export interface HistoryOptions {
  /** Stop after this many pages of either stream. */
  maxPages?: number;
  /** Stop after this many transactions per wallet. */
  maxTransactions?: number;
  /**
   * How many wallets to fetch at once.
   *
   * The explorer allows a burst of calls and then slows down, so a small
   * group keeps the run inside that allowance.
   */
  concurrency?: number;
}

export interface HistorySummary {
  network: Network;
  wallet: Address;
  pagesFetched: number;
  flowsSeen: number;
  transactionsSeen: number;
  tradesStored: number;
  /** Transactions where both the incoming and the outgoing token were seen. */
  pairedTrades: number;
  /** Transactions where only one side of the swap was visible. */
  partialTrades: number;
  /** Trades whose USD value could not be resolved. */
  unpricedTrades: number;
}

export class HistoryStage {
  constructor(
    private readonly store: Store,
    private readonly flows: WalletFlowSource,
    private readonly transactions: WalletTxSource,
    private readonly prices: TokenPriceSource,
  ) {}

  async run(
    network: Network,
    wallet: Address,
    options: HistoryOptions = {},
  ): Promise<HistorySummary> {
    const maxPages = options.maxPages ?? 10;
    const maxTransactions = options.maxTransactions ?? 500;

    const flowPages = await this.readFlows(network, wallet, maxPages);
    const txPages = await this.readTransactions(network, wallet, maxPages);

    const trades = this.store.listTrades(network, wallet).slice(0, maxTransactions);

    return {
      network,
      wallet,
      pagesFetched: flowPages.pages + txPages.pages,
      flowsSeen: flowPages.count,
      transactionsSeen: txPages.count,
      tradesStored: trades.length,
      pairedTrades: trades.filter((trade) => trade.pairing === "paired").length,
      partialTrades: trades.filter((trade) => trade.pairing === "partial").length,
      unpricedTrades: trades.filter((trade) => trade.volumeUsd === null).length,
    };
  }

  private async readFlows(
    network: Network,
    wallet: Address,
    maxPages: number,
  ): Promise<{ pages: number; count: number }> {
    const scope = `flows:${network}:${wallet}`;
    let cursor = this.store.getCursor(scope);
    let pages = 0;
    let count = 0;

    while (pages < maxPages) {
      const page = await this.flows.walletFlows(network, wallet, cursor);
      pages += 1;
      count += page.items.length;

      for (const flow of page.items) {
        await this.storeFlow(network, wallet, flow);
      }

      cursor = page.next;
      this.store.setCursor(scope, cursor);
      if (cursor === null) break;
    }
    return { pages, count };
  }

  /**
   * Store one movement, priced when the token has a rate.
   *
   * The token's decimals come from the same endpoint as its price, so a
   * movement of a token the source does not know keeps decimals of zero and
   * a null USD value rather than a wrong one.
   */
  private async storeFlow(
    network: Network,
    wallet: Address,
    flow: FlowTick,
  ): Promise<void> {
    let decimals = flow.decimals;
    let usdValue = flow.usdValue;

    // The native coin is priced too: resolve a null token to the chain's
    // native token address so its movement gets a real USD value instead of
    // the blanket null it had. The leg itself still stores `token` null;
    // only the pricing key differs.
    const priceToken = flow.token ?? nativeTokenAddress(network);
    if (priceToken !== null && usdValue === null) {
      const cached = this.store.hasTokenPrice(network, priceToken)
        ? this.store.getTokenPrice(network, priceToken)
        : undefined;
      const info =
        cached === undefined
          ? await this.prices.tokenInfo(network, priceToken)
          : { usdRate: cached, decimals: flow.decimals };
      // A source that does not know the decimals leaves them alone, which is
      // different from saying the token has none.
      if (info.decimals !== null && info.decimals > 0) decimals = info.decimals;
      if (info.usdRate !== null) {
        usdValue = (Number(flow.amountBaseUnits) / 10 ** decimals) * info.usdRate;
      }
      // The answer is cached either way, so a token with no rate is asked
      // about once rather than once per movement.
      this.store.setTokenPrice(network, priceToken, info.usdRate);
    }

    // The transaction that carried the movement is stored as well. The
    // explorer's transaction list only names the transactions where the
    // wallet is the sender or the recipient, so a token arriving from a
    // contract has no parent there, and without this its movement would
    // belong to no transaction at all.
    this.store.upsertTrade({
      network,
      wallet,
      txHash: flow.txHash,
      blockNumber: flow.blockNumber,
      blockTimestamp: flow.blockTimestamp,
      source: "blockscout",
    });
    this.store.upsertLeg({
      network,
      wallet,
      txHash: flow.txHash,
      direction: flow.direction,
      token: flow.token,
      symbol: flow.symbol,
      decimals,
      amountBaseUnits: flow.amountBaseUnits,
      usdValue,
    });
  }

  private async readTransactions(
    network: Network,
    wallet: Address,
    maxPages: number,
  ): Promise<{ pages: number; count: number }> {
    const scope = `txs:${network}:${wallet}`;
    let cursor = this.store.getCursor(scope);
    let pages = 0;
    let count = 0;

    while (pages < maxPages) {
      const page = await this.transactions.walletTransactions(network, wallet, cursor);
      pages += 1;
      count += page.items.length;

      for (const tx of page.items) {
        this.storeTx(network, wallet, tx);
      }

      cursor = page.next;
      this.store.setCursor(scope, cursor);
      if (cursor === null) break;
    }
    return { pages, count };
  }

  private storeTx(network: Network, wallet: Address, tx: TxTick): void {
    this.store.upsertTrade({
      network,
      wallet,
      txHash: tx.txHash,
      blockNumber: tx.blockNumber,
      blockTimestamp: tx.blockTimestamp,
      method: tx.method,
      nonce: tx.nonce,
      gasUsed: tx.gasUsed,
      gasLimit: tx.gasLimit,
      gasPrice: tx.gasPrice,
      feeUsd: tx.feeUsd,
      feeNative: tx.feeNative,
      source: "blockscout",
    });
  }
}
