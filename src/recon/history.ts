/**
 * Deep 2-year wallet history fetcher.
 *
 * Walks the flow and transaction streams newest-first, stores in-window
 * items through the existing Store upserts, and persists one cursor per
 * stream after every completed page so a stopped fetch resumes where it
 * left off.
 */
import type { Store } from "../store/store";
import type { ChainHistory } from "../sources/chain-history";
import type { Page } from "../sources/ports";
import type { Address, Network } from "../domain/types";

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
  oldestTs: number | null;
  newestTs: number | null;
  /** True when both streams saw an item older than sinceSec or were exhausted. */
  reachedSince: boolean;
  /** Stopped at a page/record cap before reaching since. */
  truncated: boolean;
  errors: string[];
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

  let flowPages = 0;
  let txPages = 0;
  let flowsStored = 0;
  let txsStored = 0;
  let legsStored = 0;
  let oldestTs: number | null = null;
  let newestTs: number | null = null;
  const errors: string[] = [];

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
    const page = await fetchWithRetry(retry, errors, () =>
      history.walletFlows(network, wallet, flowCursor),
    );
    if (page === null) {
      flowError = true;
      break;
    }
    flowPages += 1;

    let capInPage = false;
    for (const flow of page.items) {
      if (flow.blockTimestamp < sinceSec) {
        flowReached = true;
        continue;
      }
      if (flow.blockTimestamp > untilSec) continue;
      if (flowsStored + txsStored >= maxRecords) {
        flowCapHit = true;
        capInPage = true;
        break;
      }
      store.upsertTrade({
        network,
        wallet,
        txHash: flow.txHash,
        blockNumber: flow.blockNumber,
        blockTimestamp: flow.blockTimestamp,
        source: "blockscout",
      });
      store.upsertLeg({
        network,
        wallet,
        txHash: flow.txHash,
        direction: flow.direction,
        token: flow.token,
        symbol: flow.symbol,
        decimals: flow.decimals,
        amountBaseUnits: flow.amountBaseUnits,
        usdValue: flow.usdValue,
      });
      flowsStored += 1;
      legsStored += 1;
      noteTs(flow.blockTimestamp);
    }

    // A cap hit mid-page leaves the remaining items for the next resume:
    // keep the previous cursor so they are fetched again (upserts dedupe).
    if (!capInPage) {
      flowCursor = page.next;
      store.setCursor(flowScope, flowCursor);
    }
    if (capInPage) break;
    if (page.next === null || page.items.length === 0) flowReached = true;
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
    const page = await fetchWithRetry(retry, errors, () =>
      history.walletTransactions(network, wallet, txCursor),
    );
    if (page === null) {
      txError = true;
      break;
    }
    txPages += 1;

    let capInPage = false;
    for (const tx of page.items) {
      if (tx.blockTimestamp < sinceSec) {
        txReached = true;
        continue;
      }
      if (tx.blockTimestamp > untilSec) continue;
      if (flowsStored + txsStored >= maxRecords) {
        txCapHit = true;
        capInPage = true;
        break;
      }
      store.upsertTrade({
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
      txsStored += 1;
      noteTs(tx.blockTimestamp);
    }

    if (!capInPage) {
      txCursor = page.next;
      store.setCursor(txScope, txCursor);
    }
    if (capInPage) break;
    if (page.next === null || page.items.length === 0) txReached = true;
    if (txReached) break;
  }
  const txPageCap = txPages >= maxTxPages && !txReached && !txError && !txCapHit;

  const reachedSince = flowReached && txReached;
  const truncated = !reachedSince && (flowPageCap || txPageCap || flowCapHit || txCapHit);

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
    oldestTs,
    newestTs,
    reachedSince,
    truncated,
    errors,
  };
}
