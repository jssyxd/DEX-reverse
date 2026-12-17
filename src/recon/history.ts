/**
 * Deep 2-year wallet history fetcher.
 *
 * Walks the flow and transaction streams newest-first, stores in-window
 * items through the existing Store upserts, and persists one cursor per
 * stream after every completed page so a stopped fetch resumes where it
 * left off.
 */
import type { LegInput, Store, TradeInput } from "../store/store";
import type { ChainHistory } from "../sources/chain-history";
import type { Page, TokenPriceSource } from "../sources/ports";
import type { Address, Network, SourceId } from "../domain/types";
import { nativeTokenAddress } from "../domain/ids";

export interface DeepHistoryOptions {
  /** Inclusive lower bound, unix seconds. */
  sinceSec: number;
  /** Inclusive upper bound, default Math.floor(Date.now()/1000). */
  untilSec?: number;
  /** Default 20. */
  maxFlowPages?: number;
  /** Default 20. */
  maxTxPages?: number;
  /** Cap on stored flows + stored txs combined; default Infinity. */
  maxRecords?: number;
  /** Per-page retries on thrown error, default 1 (so 2 attempts). */
  retry?: number;
  /** Per-wallet wall-clock budget in seconds; unset means no deadline. */
  maxSeconds?: number;
  /** Optional token price source for flows whose USD value is missing. */
  prices?: TokenPriceSource;
}

export interface WalletCoverage {
  network: Network;
  wallet: string;
  sinceSec: number;
  untilSec: number;
  flowPages: number;
  txPages: number;
  flowsStored: number;
  txsStored: number;
  legsStored: number;
  /** In-window trades rendered by `Store.listTradesInWindow`. */
  visibleTrades: number;
  oldestTs: number | null;
  newestTs: number | null;
  /** True only when both streams proved exhaustion or crossed sinceSec. */
  reachedSince: boolean;
  /** Stopped at a cap, error, or deadline before reaching since. */
  truncated: boolean;
  errors: string[];
  /** Provider that answered this wallet, when known. */
  source?: string;
}

async function fetchWithRetry<T>(
  retry: number,
  errors: string[],
  fetchPage: () => Promise<Page<T>>,
): Promise<Page<T> | null> {
  for (let attempt = 0; attempt <= retry; attempt++) {
    try {
      return await fetchPage();
    } catch (error) {
      if (attempt < retry) continue;
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return null;
}

export async function fetchWalletWindow(
  store: Store,
  history: ChainHistory,
  network: Network,
  wallet: Address,
  options: DeepHistoryOptions,
): Promise<WalletCoverage> {
  const sinceSec = options.sinceSec;
  const untilSec = options.untilSec ?? Math.floor(Date.now() / 1000);
  const maxFlowPages = options.maxFlowPages ?? 20;
  const maxTxPages = options.maxTxPages ?? 20;
  const maxRecords = options.maxRecords ?? Infinity;
  const retry = Math.max(0, options.retry ?? 1);
  const deadlineAt =
    options.maxSeconds !== undefined && options.maxSeconds > 0
      ? Date.now() + options.maxSeconds * 1000
      : null;
  const defaultSource: SourceId = network === "solana" ? "solana" : "blockscout";

  let flowPages = 0;
  let txPages = 0;
  let flowsStored = 0;
  let txsStored = 0;
  let legsStored = 0;
  let oldestTs: number | null = null;
  let newestTs: number | null = null;
  const errors: string[] = [];
  let flowSource: string | undefined;
  let txSource: string | undefined;
  let deadlineHit = false;

  const noteTs = (ts: number): void => {
    if (oldestTs === null || ts < oldestTs) oldestTs = ts;
    if (newestTs === null || ts > newestTs) newestTs = ts;
  };

  // ------------------------------------------------------------- flows
  const flowScope = `recon-flows:${network}:${wallet}`;
  let flowCursor = store.getCursor(flowScope);
  let flowReached = false;
  let flowError = false;
  let flowCapHit = false;

  while (flowPages < maxFlowPages) {
    if (flowsStored + txsStored >= maxRecords) {
      flowCapHit = true;
      break;
    }
    if (deadlineAt !== null && Date.now() >= deadlineAt) {
      deadlineHit = true;
      break;
    }
    const page = await fetchWithRetry(retry, errors, () =>
      history.walletFlows(network, wallet, flowCursor),
    );
    if (page === null) {
      flowError = true;
      break;
    }
    flowPages += 1;
    if (page.provider) flowSource = page.provider;

    const pendingTrades: TradeInput[] = [];
    const pendingLegs: LegInput[] = [];

    for (const flow of page.items) {
      if (flow.blockTimestamp < sinceSec) {
        flowReached = true;
        continue;
      }
      if (flow.blockTimestamp > untilSec) continue;
      let decimals = flow.decimals;
      let usdValue = flow.usdValue;
      if (usdValue === null) {
        const priceToken = flow.token ?? nativeTokenAddress(network);
        let usdRate: number | null = null;
        let infoDecimals: number | null = null;
        if (store.hasTokenPrice(network, priceToken)) {
          usdRate = store.getTokenPrice(network, priceToken);
        } else if (options.prices) {
          const info = await options.prices.tokenInfo(network, priceToken);
          usdRate = info.usdRate;
          infoDecimals = info.decimals;
          store.setTokenPrice(network, priceToken, usdRate);
        }
        if (infoDecimals !== null && infoDecimals > 0) decimals = infoDecimals;
        if (usdRate !== null && decimals > 0 && flow.amountBaseUnits > 0n) {
          usdValue = (Number(flow.amountBaseUnits) / 10 ** decimals) * usdRate;
        }
      }
      pendingTrades.push({
        network,
        wallet,
        txHash: flow.txHash,
        blockNumber: flow.blockNumber,
        blockTimestamp: flow.blockTimestamp,
        source: (flowSource ?? defaultSource) as SourceId,
      });
      pendingLegs.push({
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
      noteTs(flow.blockTimestamp);
    }
    store.withTransaction(() => {
      for (const trade of pendingTrades) store.upsertTrade(trade);
      for (const leg of pendingLegs) store.upsertLeg(leg);
      store.setCursor(flowScope, page.next);
    });
    flowsStored += pendingTrades.length;
    legsStored += pendingLegs.length;

    flowCursor = page.next;
    if (page.next === null) flowReached = true;
    if (flowReached) break;
  }
  const flowPageCap = flowPages >= maxFlowPages && !flowReached && !flowError && !flowCapHit;

  // -------------------------------------------------------- transactions
  const txScope = `recon-txs:${network}:${wallet}`;
  let txCursor = store.getCursor(txScope);
  let txReached = false;
  let txError = false;
  let txCapHit = false;

  while (txPages < maxTxPages) {
    if (flowsStored + txsStored >= maxRecords) {
      txCapHit = true;
      break;
    }
    if (deadlineAt !== null && Date.now() >= deadlineAt) {
      deadlineHit = true;
      break;
    }
    const page = await fetchWithRetry(retry, errors, () =>
      history.walletTransactions(network, wallet, txCursor),
    );
    if (page === null) {
      txError = true;
      break;
    }
    txPages += 1;
    if (page.provider) txSource = page.provider;

    const pendingTrades: TradeInput[] = [];

    for (const tx of page.items) {
      if (tx.blockTimestamp < sinceSec) {
        txReached = true;
        continue;
      }
      if (tx.blockTimestamp > untilSec) continue;
      pendingTrades.push({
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
        source: (txSource ?? defaultSource) as SourceId,
      });
      noteTs(tx.blockTimestamp);
    }

    store.withTransaction(() => {
      for (const trade of pendingTrades) store.upsertTrade(trade);
      store.setCursor(txScope, page.next);
    });
    txsStored += pendingTrades.length;

    txCursor = page.next;
    if (page.next === null) txReached = true;
    if (txReached) break;
  }
  const txPageCap = txPages >= maxTxPages && !txReached && !txError && !txCapHit;

  const reachedSince = flowReached && txReached;
  const truncated =
    !reachedSince &&
    (flowPageCap ||
      txPageCap ||
      flowCapHit ||
      txCapHit ||
      flowError ||
      txError ||
      deadlineHit);
  const visibleTrades = store.listTradesInWindow(
    network,
    wallet,
    sinceSec,
    untilSec,
  ).length;

  return {
    network,
    wallet,
    sinceSec,
    untilSec,
    flowPages,
    txPages,
    flowsStored,
    txsStored,
    legsStored,
    visibleTrades,
    oldestTs,
    newestTs,
    reachedSince,
    truncated,
    errors,
    source: flowSource ?? txSource ?? defaultSource,
  };
}
