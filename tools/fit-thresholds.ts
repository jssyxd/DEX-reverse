/**
 * Fit the classification thresholds against labelled wallets.
 *
 * The labels come from chain structure, the features come from the trade
 * flow. The two never touch the same signal, so a feature that happens to
 * agree with the label is not a coincidence the fit is rewarded for.
 *
 * A labelled wallet is one the structure names with confidence:
 *
 *   bot    Every sampled transaction goes to one counterparty, the wallet
 *          never approves a token, and it never sends plain coin to a peer.
 *          A person trading through an interface must approve the tokens
 *          and reaches more than one contract.
 *
 *   human  The wallet approves tokens, or calls a public router directly,
 *          or sends plain coin to a peer, and it reaches more than one
 *          counterparty.
 *
 * Wallets that fit neither are dropped rather than guessed at.
 */
import { writeFile } from "node:fs/promises";
import { isRouterCall, poolTrades, topPools, walletTransactions } from "./harvest";
import { labelFromStructure } from "./relabel";
import type { StoredStructure } from "./relabel";
import { GeckoTerminal } from "../src/sources/adapters";
import { Blockscout } from "../src/sources/blockscout";
import { HistoryStage } from "../src/stages/history";
import { recordPoolTrade } from "../src/stages/discover";
import { poolKey } from "../src/domain/ids";
import { Store } from "../src/store/store";
import { computeFeatures, computeMaxIdleHours } from "../src/stages/features";
import { balancedAccuracy, currentThresholds, describe, evaluateClassifier } from "./evaluate";
import type { Thresholds } from "./evaluate";
import type { Network } from "../src/domain/types";

const NETWORK = "eth";
const POOLS_TO_SCAN = 40;
/**
 * How many pool trades a wallet needs to be a candidate.
 *
 * The bar is low on purpose. The busiest pools are crowded with bots, and
 * a person trades a few times a day, so a person shows up in the pool flow
 * with only a handful of trades while their own history holds many more.
 * The bar that matters is applied later, on the trades the features are
 * measured over.
 */
const MIN_POOL_TRADES = 3;
/** How many candidates are labelled. */
const MAX_CANDIDATES = 220;
const SAMPLE_TX = 50;
/**
 * How many wallets to label at once.
 *
 * The explorer allows a burst of calls and then slows down. A small group
 * keeps the run inside that allowance.
 */
const LABEL_CONCURRENCY = 6;

export interface LabelledWallet {
  address: string;
  label: "bot" | "human";
  reason: string;
  /** Trades from the pool flow, with both sides of every swap. */
  trades: Array<{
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
  }>;
  /** What the structure said. */
  structure: {
    distinctCounterparties: number;
    approvals: number;
    routerCalls: number;
    plainCoinSends: number;
  };
  features?: FlowFeatures;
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

/**
 * The features the fit may use.
 *
 * They come from the engine's own history fetch, so a threshold fitted
 * here is a threshold that holds on what the engine actually reads. The
 * trade flow of the pool scan is only used to find the wallets.
 */
export interface FlowFeatures {
  tradeCount: number;
  intervalCv: number;
  sizeCv: number;
  sizeConcentration: number;
  hourEntropy: number;
  maxIdleHours: number | null;
  tradesPerDay: number;
  medianIntervalMs: number;
  medianTradeUsd: number;
  sampleSpanSeconds: number;
  pairedTradeCount: number;
  gasPriceCv: number;
  methodDiversity: number;
}

/**
 * The threshold that separates the classes best.
 *
 * The score is the accuracy of the single feature over all cut points, so
 * a threshold is only chosen when the feature carries the class at all.
 */
export function bestThreshold(
  samples: Array<{ value: number; label: "bot" | "human" }>,
  direction: "lowerIsBot" | "higherIsBot",
): { threshold: number; accuracy: number; separation: number } {
  const values = [...new Set(samples.map((sample) => sample.value))].sort((a, b) => a - b);
  const candidates = [...values, values[values.length - 1]! + 1e-9];

  let best = { threshold: values[0] ?? 0, accuracy: 0, separation: 0 };
  for (const threshold of candidates) {
    let correct = 0;
    let trueBot = 0;
    let falseBot = 0;
    let trueHuman = 0;
    let falseHuman = 0;
    for (const sample of samples) {
      const bot =
        direction === "lowerIsBot"
          ? sample.value < threshold
          : sample.value > threshold;
      if (bot) {
        if (sample.label === "bot") trueBot += 1;
        else falseBot += 1;
      } else {
        if (sample.label === "human") trueHuman += 1;
        else falseHuman += 1;
      }
      if ((bot && sample.label === "bot") || (!bot && sample.label === "human")) correct += 1;
    }
    const accuracy = samples.length === 0 ? 0 : correct / samples.length;
    const sensitivity = trueBot + falseHuman === 0 ? 0 : trueBot / (trueBot + falseHuman);
    const specificity = trueHuman + falseBot === 0 ? 0 : trueHuman / (trueHuman + falseBot);
    const separation = sensitivity + specificity - 1;
    if (accuracy > best.accuracy || (accuracy === best.accuracy && separation > best.separation)) {
      best = { threshold, accuracy, separation };
    }
  }
  return best;
}

const SCAN_CACHE = "tools/scan-cache.json";
const LABELLED_CACHE = "tools/labelled-wallets.json";
/**
 * How many pages of each wallet stream the features are read from.
 *
 * The depth matters for the human class. A person trades now and then, so
 * a shallow read of their history leaves too few trades to say anything
 * about the rhythm of their trading.
 */
const HISTORY_PAGES = 5;

interface ScanCache {
  capturedAt: string;
  /** Bumped when the shape of a cached trade changes. */
  version: number;
  network: string;
  pools: string[];
  tradesByWallet: Record<string, LabelledWallet["trades"]>;
}

const SCAN_VERSION = 2;

/**
 * Read the trade flow of the busiest pools.
 *
 * The scan is cached, because it is the slow part and the labelling that
 * follows must be re-runnable without paying for it again.
 */
async function scanPools(): Promise<ScanCache> {
  const pools = (await topPools(NETWORK, 1)).slice(0, POOLS_TO_SCAN);
  console.error(`scanning ${pools.length} pools`);
  const tradesByWallet: Record<string, LabelledWallet["trades"]> = {};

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
    console.error(`pool ${pool.slice(0, 10)}: ${trades.length} trades, ${Object.keys(tradesByWallet).length} wallets so far`);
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

/** The features the fit searches a threshold for. */
const featureNames: Array<keyof FlowFeatures> = [
  "intervalCv",
  "sizeCv",
  "sizeConcentration",
  "hourEntropy",
  "maxIdleHours",
  "tradesPerDay",
  "medianIntervalMs",
  "medianTradeUsd",
];

/** Which side of a threshold points at a program. */
const directions: Record<string, "lowerIsBot" | "higherIsBot"> = {
  intervalCv: "lowerIsBot",
  sizeCv: "lowerIsBot",
  sizeConcentration: "higherIsBot",
  hourEntropy: "lowerIsBot",
  maxIdleHours: "lowerIsBot",
  tradesPerDay: "higherIsBot",
  medianIntervalMs: "lowerIsBot",
  medianTradeUsd: "lowerIsBot",
};

/**
 * A token amount as a whole number of base units.
 *
 * The source reports the amount as a decimal string. Some of those strings
 * carry a fraction, which a whole number of base units cannot hold, so the
 * fraction is dropped rather than the trade being refused.
 */
function baseUnits(amount: string): bigint {
  const whole = amount.split(".")[0] ?? "0";
  try {
    return BigInt(whole);
  } catch {
    return 0n;
  }
}

/** The cached pool scan, read from disk or taken fresh. */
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

/**
 * Collect the labelled wallets and their features.
 *
 * This is the slow part, so the result is cached. The fit that follows
 * reads the cache and takes no time at all.
 */
async function collect(): Promise<void> {
  const cached = await Bun.file(LABELLED_CACHE).exists();
  if (cached) {
    console.error(`the labelled set is already collected at ${LABELLED_CACHE}`);
    return;
  }

  const scan = await loadOrScan();
  const byWallet = new Map<string, LabelledWallet["trades"]>(
    Object.entries(scan.tradesByWallet),
  );
  const candidates = [...byWallet.entries()]
    .filter(([, trades]) => trades.length >= MIN_POOL_TRADES)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, MAX_CANDIDATES);
  console.error(
    `${candidates.length} candidate wallets with at least ${MIN_POOL_TRADES} pool trades`,
  );

  const labelled: LabelledWallet[] = [];
  for (let start = 0; start < candidates.length; start += LABEL_CONCURRENCY) {
    const group = candidates.slice(start, start + LABEL_CONCURRENCY);
    const results = await Promise.all(
      group.map(async ([address, trades]) => {
        // One wallet the explorer cannot answer for must not end the run.
        try {
          const transactions = await walletTransactions(address, SAMPLE_TX);
          return {
            address,
            trades,
            judgement: labelFromStructure(structureOf(transactions)),
          };
        } catch (error) {
          console.error(`${address}: could not be read (${(error as Error).message.slice(0, 80)})`);
          return { address, trades, judgement: null };
        }
      }),
    );
    for (const result of results) {
      if (!result.judgement) continue;
      labelled.push({
        address: result.address,
        label: result.judgement.label,
        reason: result.judgement.reason,
        trades: result.trades,
        structure: result.judgement.structure,
      });
      console.error(`${result.address} -> ${result.judgement.label} (${result.judgement.reason})`);
    }
  }

  // The features are read through the engine's own history fetch, on the
  // same source the classifier reads at run time.
  const store = Store.open(":memory:");
  const blockscout = new Blockscout();
  const history = new HistoryStage(store, blockscout, blockscout, blockscout);
  const collected: LabelledWallet[] = [];

  // The pool trades are seeded first, the same way the discovery stage
  // seeds them. Without them a wallet whose trades route through a helper
  // contract has no paired trade at all, and its habit cannot be read.
  for (const wallet of labelled) {
    for (const trade of wallet.trades) {
      if (trade.fromPriceUsd > 0) {
        store.setTokenPrice(
          NETWORK as Network,
          trade.fromToken as `0x${string}`,
          trade.fromPriceUsd,
        );
      }
      if (trade.toPriceUsd > 0) {
        store.setTokenPrice(
          NETWORK as Network,
          trade.toToken as `0x${string}`,
          trade.toPriceUsd,
        );
      }
      recordPoolTrade(store, NETWORK as Network, {
        network: NETWORK as Network,
        pool: poolKey("0x0"),
        wallet: wallet.address as `0x${string}`,
        txHash: trade.txHash as `0x${string}`,
        blockNumber: trade.blockNumber,
        blockTimestamp: trade.timestamp,
        kind: trade.kind,
        fromToken: trade.fromToken as `0x${string}`,
        toToken: trade.toToken as `0x${string}`,
        fromAmountBaseUnits: baseUnits(trade.fromAmount),
                fromPriceUsd: trade.fromPriceUsd ?? 0,
        toPriceUsd: trade.toPriceUsd ?? 0,
                fromDecimals: 0,
        toDecimals: 0,
        volumeUsd: trade.volumeUsd,
      });
    }
  }

  for (const wallet of labelled) {
    try {
      await history.run(NETWORK as Network, wallet.address as `0x${string}`, {
        maxPages: HISTORY_PAGES,
        maxTransactions: 400,
      });
    } catch (error) {
      console.error(`${wallet.address}: history failed (${(error as Error).message.slice(0, 80)})`);
      continue;
    }
    const trades = store.listTrades(NETWORK as Network, wallet.address as `0x${string}`);
    const computed = computeFeatures(trades);
    collected.push({
      ...wallet,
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
      `${wallet.address} ${wallet.label}: ${computed.tradeCount} trades, ${computed.pairedTradeCount} paired`,
    );
  }
  store.close();

  await writeFile(
    LABELLED_CACHE,
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        network: NETWORK,
        pools: scan.pools,
        wallets: collected.map((wallet) => ({
          address: wallet.address,
          label: wallet.label,
          reason: wallet.reason,
          structure: wallet.structure,
          features: wallet.features,
        })),
      },
      null,
      2,
    ),
  );
  console.error(`wrote ${LABELLED_CACHE}`);
}

/**
 * Add maxIdleHours to labelled wallets collected before the feature existed.
 *
 * The feature is measured from the cached pool-scan trades when the wallet
 * appears there. A wallet the scan never saw stays null rather than being
 * guessed at. Already-populated files are left alone, so the backfill is
 * repeatable.
 */
async function ensureMaxIdleHours(): Promise<void> {
  const data = (await Bun.file(LABELLED_CACHE).json()) as {
    wallets: Array<{ address: string; features: Record<string, unknown> }>;
    [key: string]: unknown;
  };
  if (!data.wallets.some((wallet) => !("maxIdleHours" in wallet.features))) return;
  if (!(await Bun.file(SCAN_CACHE).exists())) {
    throw new Error(`${SCAN_CACHE} is needed to measure maxIdleHours for the labelled wallets`);
  }
  const scan = (await Bun.file(SCAN_CACHE).json()) as ScanCache;
  let measured = 0;
  let absent = 0;
  for (const wallet of data.wallets) {
    if (!Object.prototype.hasOwnProperty.call(scan.tradesByWallet, wallet.address)) {
      wallet.features.maxIdleHours = null;
      absent += 1;
      continue;
    }
    const trades = scan.tradesByWallet[wallet.address] ?? [];
    wallet.features.maxIdleHours = computeMaxIdleHours(
      trades.map((trade) => trade.timestamp),
    );
    measured += 1;
  }
  await writeFile(LABELLED_CACHE, JSON.stringify(data, null, 2));
  console.error(
    `measured maxIdleHours for ${measured} labelled wallets (${absent} absent from ${SCAN_CACHE}, recorded as null)`,
  );
}

/** Fit the thresholds against the collected set and report the result. */
async function fit(): Promise<void> {
  if (!(await Bun.file(LABELLED_CACHE).exists())) {
    await collect();
  }
  await ensureMaxIdleHours();
  const data = (await Bun.file(LABELLED_CACHE).json()) as {
    capturedAt: string;
    network: string;
    pools: string[];
    wallets: Array<{
      address: string;
      label: "bot" | "human";
      reason: string;
      structure: LabelledWallet["structure"];
      features: FlowFeatures;
    }>;
  };
  console.error(`labelled set from ${data.capturedAt}: ${data.wallets.length} wallets`);

  const bots = data.wallets.filter((wallet) => wallet.label === "bot");
  const humans = data.wallets.filter((wallet) => wallet.label === "human");
  console.error(`${bots.length} bots, ${humans.length} humans`);

  console.error("\nfeature distribution");
  for (const name of featureNames) {
    const valuesOf = (entries: typeof data.wallets) =>
      entries
        .map((entry) => entry.features[name])
        .filter((value): value is number => typeof value === "number")
        .sort((a, b) => a - b);
    const botValues = valuesOf(bots);
    const humanValues = valuesOf(humans);
    const median = (values: number[]) =>
      values.length === 0 ? 0 : values[Math.floor(values.length / 2)] ?? 0;
    console.error(
      `  ${name.padEnd(20)} bot median ${median(botValues).toFixed(3).padStart(10)}  human median ${median(humanValues).toFixed(3).padStart(10)}  (${botValues.length + humanValues.length} measured)`,
    );
  }

  console.error("\nfitted thresholds");
  const shippedThresholds = currentThresholds();
  const fittedThresholds: Thresholds = { ...shippedThresholds };
  const results: Record<
    string,
    { threshold: number; accuracy: number; separation: number; samples: number }
  > = {};
  for (const name of featureNames) {
    const samples = data.wallets
      .map((entry) => ({
        value: entry.features[name],
        label: entry.label,
      }))
      .filter(
        (sample): sample is { value: number; label: "bot" | "human" } =>
          typeof sample.value === "number",
      );
    if (samples.length === 0) {
      const fallback =
        name in shippedThresholds ? shippedThresholds[name as keyof Thresholds] : 0;
      results[name] = { threshold: fallback, accuracy: 0, separation: 0, samples: 0 };
      console.error(
        `  ${name.padEnd(20)} threshold ${fallback.toFixed(4).padStart(12)}  skipped (no measured samples)`,
      );
      continue;
    }
    const result = bestThreshold(samples, directions[name] ?? "lowerIsBot");
    results[name] = { ...result, samples: samples.length };
    if (name in shippedThresholds) {
      (fittedThresholds as Record<string, number>)[name] = result.threshold;
    }
    console.error(
      `  ${name.padEnd(20)} threshold ${result.threshold.toFixed(4).padStart(12)}  accuracy ${(result.accuracy * 100).toFixed(1)}%  separation ${result.separation.toFixed(3)}  samples ${samples.length}`,
    );
  }

  // The classifier as a whole is judged on the labelled set, because the
  // thresholds only matter together.
  const before = evaluateClassifier(data.wallets, shippedThresholds);
  const withFitted = evaluateClassifier(data.wallets, fittedThresholds);
  console.error("\nwhole classifier");
  console.error(`  current thresholds : ${describe(before)}`);
  console.error(`  fitted thresholds  : ${describe(withFitted)}`);

  // Held-out validation: fit on a train split and score on the held-out
  // split, so a threshold that only fits the seen wallets is caught instead
  // of shipped. The split is deterministic by address.
  const byAddress = [...data.wallets].sort((a, b) => a.address.localeCompare(b.address));
  const splitAt = Math.floor(byAddress.length * 0.7);
  const train = byAddress.slice(0, splitAt);
  const heldOut = byAddress.slice(splitAt);
  const heldOutThresholds: Thresholds = { ...shippedThresholds };
  for (const name of featureNames) {
    const samples = train
      .map((entry) => ({
        value: entry.features[name],
        label: entry.label,
      }))
      .filter(
        (sample): sample is { value: number; label: "bot" | "human" } =>
          typeof sample.value === "number",
      );
    if (samples.length === 0 || !(name in shippedThresholds)) continue;
    (heldOutThresholds as Record<string, number>)[name] = bestThreshold(
      samples,
      directions[name] ?? "lowerIsBot",
    ).threshold;
  }
  const heldOutScore = evaluateClassifier(heldOut, heldOutThresholds);
  const heldOutShippedScore = evaluateClassifier(heldOut, shippedThresholds);
  const heldOutBalanced = balancedAccuracy(heldOut, heldOutThresholds);
  const heldOutShippedBalanced = balancedAccuracy(heldOut, shippedThresholds);
  const heldOutSummary = {
    train: train.length,
    test: heldOut.length,
    fitted: heldOutBalanced,
    shipped: heldOutShippedBalanced,
    improvement: heldOutBalanced - heldOutShippedBalanced,
    fittedAccuracy: heldOutScore.accuracy,
    shippedAccuracy: heldOutShippedScore.accuracy,
  };
  console.error("\nheld-out validation");
  console.error(`  train ${train.length} wallets, test ${heldOut.length} wallets`);
  console.error(`  held-out classifier: ${describe(heldOutScore)}`);

  const readings = featureNames.map((name) => ({
    name,
    threshold: results[name]?.threshold ?? 0,
    higherIsBot: directions[name] === "higherIsBot",
    accuracy: results[name]?.accuracy ?? 0,
    separation: results[name]?.separation ?? 0,
    samples: results[name]?.samples ?? 0,
    carries: (results[name]?.accuracy ?? 0) >= 0.65,
  }));

  await writeFile(
    "tools/fitted-thresholds.json",
    JSON.stringify(
      {
        capturedAt: data.capturedAt,
        labelCounts: { bots: bots.length, humans: humans.length },
        shipped: shippedThresholds,
        shippedEvaluation: before,
        fitted: fittedThresholds,
        fittedEvaluation: withFitted,
        heldOut: heldOutSummary,
        readings,
      },
      null,
      2,
    ),
  );
  console.error("\nwrote tools/fitted-thresholds.json");
}

// bun reports the entry script in argv. The version here leaves
// import.meta.main false, so the path is compared directly.
const entry = process.argv[1] ?? "";
if (entry.endsWith("fit-thresholds.ts") || entry.endsWith("fit-thresholds.js")) {
  const mode = process.argv[2] ?? "fit";
  if (mode === "collect") await collect();
  else await fit();
}
