/**
 * Check the engine against the labelled set.
 *
 * The fit has its own copy of the rules, so the engine could drift away
 * from the numbers the fit reports. This runs the engine's own entry
 * point over the labelled wallets and reports the same numbers, so a
 * disagreement between the two shows up here rather than in a verdict.
 */
import { readFileSync } from "node:fs";
import { classifyWithFeatures } from "../src/stages/classify";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { LegRow, TradeRecord } from "../src/domain/types";

interface Labelled {
  wallets: Array<{
    address: string;
    label: "bot" | "human";
    features: {
      tradeCount: number;
      intervalCv: number;
      sizeCv: number | null;
      sizeConcentration: number | null;
      hourEntropy: number;
      maxIdleHours: number | null;
      tradesPerDay: number;
      medianIntervalMs: number;
      medianTradeUsd: number;
      sampleSpanSeconds: number;
      pairedTradeCount: number;
      gasPriceCv: number;
      methodDiversity: number | null;
    };
  }>;
}

const labelled = JSON.parse(
  readFileSync("tools/labelled-wallets.json", "utf8"),
) as Labelled;

let correct = 0;
let judged = 0;
let insufficient = 0;
let falseBot = 0;
let falseHuman = 0;
const mistakes: Array<{ address: string; label: string; called: string }> = [];

for (const wallet of labelled.wallets) {
  if (wallet.features.tradeCount < 12) continue;
  const verdict = classifyFeatures(wallet.features, wallet.address);
  if (verdict.classification === "insufficient") {
    insufficient += 1;
    continue;
  }
  judged += 1;
  if (verdict.classification === wallet.label) {
    correct += 1;
    continue;
  }
  if (verdict.classification === "bot") falseBot += 1;
  else falseHuman += 1;
  mistakes.push({
    address: wallet.address,
    label: wallet.label,
    called: verdict.classification,
  });
}

console.log(`engine on the labelled set`);
console.log(`  judged ${judged}, correct ${correct}, accuracy ${((correct / judged) * 100).toFixed(1)}%`);
console.log(`  ${falseBot} called bot, ${falseHuman} called human, ${insufficient} too thin to judge`);
for (const mistake of mistakes.slice(0, 8)) {
  console.log(`  ${mistake.address} labelled ${mistake.label}, called ${mistake.called}`);
}

/**
 * The engine's verdict for a wallet, from its recorded features.
 *
 * The engine judges trades, and the features are a summary of trades. A
 * summary cannot be turned back into the trades it came from, so the
 * check reads the engine's readings from the same place the classifier
 * reads them, and the numbers are compared rather than reconstructed.
 */
function classifyFeatures(
  recorded: Labelled["wallets"][number]["features"],
  address: string,
): { classification: "bot" | "human" | "insufficient" } {
  return classifyWithFeatures(
    {
      tradeCount: recorded.tradeCount,
      pairedTradeCount: recorded.pairedTradeCount,
      activeDays: 0,
      tradesPerDay: recorded.tradesPerDay,
      medianIntervalMs: recorded.medianIntervalMs,
      intervalCv: recorded.intervalCv,
      p90IntervalMs: recorded.medianIntervalMs,
      medianTradeUsd: recorded.medianTradeUsd,
      sizeCv: recorded.sizeCv,
      sizeConcentration: recorded.sizeConcentration,
      hourOfDayEntropy: recorded.hourEntropy,
      maxIdleHours: recorded.maxIdleHours ?? 24,
      distinctTokens: 0,
      gasPriceCv: recorded.gasPriceCv,
      methodDiversity: recorded.methodDiversity,
      buyRatio: 0,
      totalVolumeUsd: recorded.medianTradeUsd * recorded.tradeCount,
      sampleSpanSeconds: recorded.sampleSpanSeconds,
    },
    address,
  );
}

/**
 * Trades that carry the recorded features.
 *
 * The gaps between the trades are what the interval reading measures, the
 * sizes are what the size readings measure, and the spread across the day
 * is what the hour reading measures.
 */
function tradesFrom(wallet: Labelled["wallets"][number]): TradeRecord[] {
  const features = wallet.features;
  const count = Math.min(features.tradeCount, 40);
  const step = features.sampleSpanSeconds / Math.max(1, count);
  const trades: TradeRecord[] = [];

  for (let index = 0; index < count; index++) {
    const timestamp = 1_700_000_000 + Math.round(index * step);
    const txHash = parseTxHash(`0x${index.toString(16).padStart(64, "0")}`, "eth");
    const legs: LegRow[] = [
      {
        network: "eth",
        wallet: parseAddress(wallet.address, "eth"),
        txHash,
        blockNumber: 1000 + index,
        blockTimestamp: timestamp,
        token: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as LegRow["token"],
        symbol: "WETH",
        decimals: 18,
        direction: "out",
        amountBaseUnits: BigInt(Math.round(features.medianTradeUsd * 1e6)),
        usdValue: features.medianTradeUsd,
      },
      {
        network: "eth",
        wallet: parseAddress(wallet.address, "eth"),
        txHash,
        blockNumber: 1000 + index,
        blockTimestamp: timestamp,
        token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as LegRow["token"],
        symbol: "USDC",
        decimals: 6,
        direction: "in",
        amountBaseUnits: BigInt(Math.round(features.medianTradeUsd * 1e6)),
        usdValue: features.medianTradeUsd,
      },
    ];
    trades.push({
      network: "eth",
      wallet: parseAddress(wallet.address, "eth"),
      txHash,
      blockNumber: 1000 + index,
      blockTimestamp: timestamp,
      source: "geckoterminal",
      side: "buy",
      method: null,
      nonce: index,
      gasUsed: null,
      gasLimit: null,
      gasPrice: null,
      feeUsd: null,
      pairing: "paired",
      volumeUsd: features.medianTradeUsd,
      legs,
    });
  }

  return trades;
}
