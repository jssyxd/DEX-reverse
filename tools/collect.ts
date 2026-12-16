/**
 * Collect the labelled set of wallets.
 *
 * The wallets come from two frames. The busiest pools, where programs
 * dominate, and the holders of ordinary tokens, where people dominate.
 * Both frames are needed, because a fit needs both classes, and the class
 * of a person is rare in a pool and the class of a program is rare among
 * token holders.
 *
 * The label of a wallet comes from the shape of its transactions. The
 * features come from its trade flow. The two never read the same signal,
 * so a reading that agrees with the label is not agreeing with itself.
 *
 * Usage:
 *   bun run tools/collect.ts            the whole run, cached
 *   bun run tools/collect.ts --no-cache take a fresh reading
 */
import { writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { Blockscout } from "../src/sources/blockscout";
import { HistoryStage } from "../src/stages/history";
import { Store } from "../src/store/store";
import { computeFeatures } from "../src/stages/features";
import { recordPoolTrade } from "../src/stages/discover";
import { poolKey } from "../src/domain/ids";
import { isRouterCall, poolTrades, tokenHolders, topPools, walletTransactions } from "./harvest";
import { labelFromStructure } from "./relabel";
import type { StoredStructure } from "./relabel";
import type { Network } from "../src/domain/types";

const NETWORK = "eth" as Network;
const POOLS_TO_SCAN = 40;
/** Pages of holders to read per token. */
const HOLDER_PAGES = 4;
/** How many wallets to fetch at once. */
const CONCURRENCY = 4;
/**
 * Pages of each wallet stream the features are read from.
 *
 * Two pages hold a hundred movements, which is enough to say something
 * about the rhythm of a wallet that trades a dozen times or more.
 */
const HISTORY_PAGES = 2;
/** The trade flow of the pools, cached because the scan is slow. */
const SCAN_CACHE = "tools/scan-cache.json";
const LABELLED_CACHE = "tools/labelled-wallets.json";
/** Tokens whose holders are read. A mix of the busiest and the ordinary. */
const HOLDER_TOKENS = [
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", // WETH
  "0x514910771af9ca656af840dff83e8264ecf986ca", // LINK
  "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984", // UNI
];

interface PoolTrade {
  txHash: string;
  timestamp: number;
  kind: "buy" | "sell";
  fromToken: string;
  toToken: string;
  fromAmount: string;
  toAmount: string;
  volumeUsd: number;
  blockNumber: number;
  fromPriceUsd: number;
  toPriceUsd: number;
}

interface ScanCache {
  capturedAt: string;
  version: number;
  network: string;
  pools: string[];
  tradesByWallet: Record<string, PoolTrade[]>;
}

const SCAN_VERSION = 3;

/** The number of trades a recorded wallet was measured over. */
function tradeCountOf(wallet: Record<string, unknown>): number {
  const features = wallet.features;
  if (typeof features !== "object" || features === null) return 0;
  const count = (features as { tradeCount?: unknown }).tradeCount;
  return typeof count === "number" ? count : 0;
}

/** The structure of a wallet's transactions, as the label reads it. */
function structureOf(transactions: Array<{
  method: string | null;
  to: string;
  value: string;
}>): StoredStructure {
  const counterparties = new Set(transactions.map((tx) => tx.to));
  const approvals = transactions.filter((tx) => tx.method?.startsWith("approve(")).length;
  const routerCalls = transactions.filter((tx) => isRouterCall(tx.method)).length;
  const plainCoinSends = transactions.filter(
    (tx) => tx.method === null && BigInt(tx.value === "0" ? "0" : tx.value) > 0n,
  ).length;
  return {
    distinctCounterparties: counterparties.size,
    approvals,
    routerCalls,
    plainCoinSends,
  };
}

/** Read the trade flow of the busiest pools. */
async function scanPools(): Promise<ScanCache> {
  const pools = (await topPools(NETWORK, 1)).slice(0, POOLS_TO_SCAN);
  console.error(`scanning ${pools.length} pools`);
  const tradesByWallet: Record<string, PoolTrade[]> = {};

  for (const pool of pools) {
    const trades = await poolTrades(NETWORK, pool);
    for (const trade of trades) {
      const list = tradesByWallet[trade.wallet] ?? [];
      list.push({
        txHash: trade.txHash,
        timestamp: trade.timestamp,
        kind: trade.kind,
        fromToken: trade.fromToken,
        toToken: trade.toToken,
        fromAmount: trade.fromAmount,
        toAmount: trade.toAmount,
        volumeUsd: trade.volumeUsd,
        blockNumber: trade.blockNumber,
        fromPriceUsd: trade.fromPriceUsd,
        toPriceUsd: trade.toPriceUsd,
      });
      tradesByWallet[trade.wallet] = list;
    }
    console.error(
      `pool ${pool.slice(0, 10)}: ${trades.length} trades, ${Object.keys(tradesByWallet).length} wallets so far`,
    );
  }

  const cache: ScanCache = {
    capturedAt: new Date().toISOString(),
    version: SCAN_VERSION,
    network: NETWORK,
    pools,
    tradesByWallet,
  };
  await writeFile(SCAN_CACHE, JSON.stringify(cache));
  return cache;
}

async function loadOrScan(): Promise<ScanCache> {
  if (await Bun.file(SCAN_CACHE).exists()) {
    const cached = (await Bun.file(SCAN_CACHE).json()) as ScanCache;
    if (cached.version === SCAN_VERSION) {
      console.error(`using the cached scan from ${cached.capturedAt}`);
      return cached;
    }
    console.error(`the cached scan is version ${cached.version}, taking a fresh one`);
  }
  return scanPools();
}

async function main(): Promise<void> {
  const scan = await loadOrScan();

  // The candidates come from both frames. A wallet that trades in a busy
  // pool is a program far more often than a person, and a token holder
  // is a person far more often than a program.
  const candidates = new Map<string, "pool" | "holder">();
  for (const address of Object.keys(scan.tradesByWallet)) {
    candidates.set(address, "pool");
  }
  for (const token of HOLDER_TOKENS) {
    // A token the explorer does not serve must not end the run.
    let holders: Array<{ address: string; isContract: boolean }> = [];
    try {
      holders = await tokenHolders(token, HOLDER_PAGES);
    } catch (error) {
      console.error(`${token.slice(0, 10)}: holders unreadable (${(error as Error).message.slice(0, 60)})`);
      continue;
    }
    console.error(`${token.slice(0, 10)}: ${holders.length} holders`);
    for (const holder of holders) {
      if (holder.isContract) continue;
      if (!candidates.has(holder.address)) candidates.set(holder.address, "holder");
    }
  }
  // The run reads every candidate's history, so the number of candidates
  // is what the run costs. The two frames are kept apart, because one of
  // them alone cannot supply both classes.
  const poolCandidates = [...candidates.entries()].filter(([, frame]) => frame === "pool");
  const holderCandidates = [...candidates.entries()].filter(([, frame]) => frame === "holder");
  // Reading a wallet's history is the cost of the run, so the number of
  // wallets is kept to what fits in the time available. The holder frame
  // is read first, because it is the frame where a person is found.
  const POOL_TAKE = 300;
  const HOLDER_TAKE = 300;
  const selected = [
    ...holderCandidates.slice(0, HOLDER_TAKE),
    ...poolCandidates.slice(0, POOL_TAKE),
  ];
  console.error(
    `${candidates.size} candidate wallets, reading ${selected.length} of them ` +
      `(${Math.min(POOL_TAKE, poolCandidates.length)} from pools, ${Math.min(HOLDER_TAKE, holderCandidates.length)} from holders)`,
  );

  // The store holds the pool trades, so a wallet whose trades route
  // through a helper contract still has paired trades.
  const store = Store.open(":memory:");
  for (const [address, trades] of Object.entries(scan.tradesByWallet)) {
    for (const trade of trades) {
      if (trade.fromPriceUsd > 0) {
        store.setTokenPrice(NETWORK, trade.fromToken as `0x${string}`, trade.fromPriceUsd);
      }
      if (trade.toPriceUsd > 0) {
        store.setTokenPrice(NETWORK, trade.toToken as `0x${string}`, trade.toPriceUsd);
      }
      recordPoolTrade(store, NETWORK, {
        network: NETWORK,
        pool: poolKey("0x0"),
        wallet: address as `0x${string}`,
        txHash: trade.txHash as `0x${string}`,
        blockNumber: trade.blockNumber,
        blockTimestamp: trade.timestamp,
        kind: trade.kind,
        fromToken: trade.fromToken as `0x${string}`,
        toToken: trade.toToken as `0x${string}`,
        fromAmountBaseUnits: BigInt(trade.fromAmount.split(".")[0] ?? "0"),
                fromPriceUsd: trade.fromPriceUsd ?? 0,
        toPriceUsd: trade.toPriceUsd ?? 0,
                fromDecimals: 0,
        toDecimals: 0,
        volumeUsd: trade.volumeUsd,
      });
    }
  }

  const blockscout = new Blockscout();
  const history = new HistoryStage(store, blockscout, blockscout, blockscout);
  // A run that is cut short keeps its work. The wallets already recorded
  // are read back and skipped.
  const recorded = new Map<string, Record<string, unknown>>();
  if (await Bun.file(LABELLED_CACHE).exists()) {
    try {
      const previous = (await Bun.file(LABELLED_CACHE).json()) as {
        wallets?: Array<Record<string, unknown>>;
      };
      for (const wallet of previous.wallets ?? []) {
        const address = wallet.address;
        if (typeof address === "string") recorded.set(address, wallet);
      }
      console.error(`resuming with ${recorded.size} wallets already read`);
    } catch {
      // A cache that cannot be read is simply ignored.
    }
  }

  const results: Array<Record<string, unknown>> = [...recorded.values()];
  const queue = [...selected].filter(([address]) => !recorded.has(address));
  let done = 0;

  // The result is written as it grows, so a run that is cut short still
  // leaves the wallets it read behind.
  const writeResults = async (): Promise<void> => {
    await writeFile(
      LABELLED_CACHE,
      JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          network: NETWORK,
          pools: scan.pools,
          partial: results.length < selected.length,
          wallets: results,
        },
        null,
        2,
      ),
    );
  };
  await writeResults();


  async function worker(): Promise<void> {
    for (;;) {
      const entry = queue.shift();
      if (!entry) return;
      const [address, frame] = entry;
      done += 1;

      let structure: StoredStructure = {
        distinctCounterparties: 0,
        approvals: 0,
        routerCalls: 0,
        plainCoinSends: 0,
      };
      try {
        const transactions = await walletTransactions(address, 50);
        structure = structureOf(transactions);
      } catch {
        // A wallet the explorer cannot answer for keeps no label.
      }
      const judgement = labelFromStructure(structure);
      if (!judgement) continue;

      try {
        await history.run(NETWORK, address, {
          maxPages: HISTORY_PAGES,
          maxTransactions: 400,
        });
      } catch (error) {
        console.error(
          `${address}: history failed (${(error as Error).message.slice(0, 70)})`,
        );
        continue;
      }

      const trades = store.listTrades(NETWORK, address);
      const computed = computeFeatures(trades);
      results.push({
        address,
        label: judgement.label,
        reason: judgement.reason,
        frame,
        structure,
        features: {
          tradeCount: computed.tradeCount,
          intervalCv: computed.intervalCv,
          sizeCv: computed.sizeCv,
          sizeConcentration: computed.sizeConcentration,
          hourEntropy: computed.hourOfDayEntropy,
          maxIdleHours: computed.maxIdleHours,
          tradesPerDay: computed.tradesPerDay,
          medianIntervalMs: computed.medianIntervalMs,
          medianTradeUsd: computed.medianTradeUsd,
          sampleSpanSeconds: computed.sampleSpanSeconds,
          pairedTradeCount: computed.pairedTradeCount,
          gasPriceCv: computed.gasPriceCv,
          methodDiversity: computed.methodDiversity,
        },
      });
      console.error(
        `${address} ${judgement.label} (${frame}): ${computed.tradeCount} trades, ${computed.pairedTradeCount} paired [${done}/${selected.length}]`,
      );
      if (done % 10 === 0) await writeResults();
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  const bots = results.filter((wallet) => wallet.label === "bot").length;
  const humans = results.length - bots;
  const judged = results.filter((wallet) => tradeCountOf(wallet) >= 12);
  console.error(`\n${results.length} labelled: ${bots} bots, ${humans} humans`);
  console.error(
    `judgeable: ${judged.length} (${judged.filter((w) => w.label === "bot").length} bots, ${judged.filter((w) => w.label === "human").length} humans)`,
  );

  await writeFile(
    LABELLED_CACHE,
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        network: NETWORK,
        pools: scan.pools,
        wallets: results,
      },
      null,
      2,
    ),
  );
  console.error(`wrote ${LABELLED_CACHE}`);
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("collect.ts") || entry.endsWith("collect.js")) {
  await main();
}
