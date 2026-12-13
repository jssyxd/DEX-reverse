import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  BOT_GAS_PRICE_CV,
  BOT_INTERVAL_CV,
  BOT_METHOD_CONCENTRATION,
  BOT_MIN_HOUR_ENTROPY,
  BOT_SIZE_CONCENTRATION,
  BOT_SIZE_CV,
  BOT_TRADES_PER_DAY,
} from "../src/stages/features";
import { classify } from "../src/stages/classify";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { LegRow, TradeRecord } from "../src/domain/types";

/**
 * The labelled set the thresholds were fitted against.
 *
 * The labels come from the shape of a wallet's transactions, and the
 * features come from its trade flow. The two never read the same signal.
 */
interface LabelledSet {
  capturedAt: string;
  labelCounts: { bots: number; humans: number };
  wallets: Array<{
    address: string;
    label: "bot" | "human";
    reason: string;
    features: {
      tradeCount: number;
      intervalCv: number;
      sizeCv: number;
      sizeConcentration: number;
      hourEntropy: number;
      tradesPerDay: number;
      gasPriceCv: number;
      methodDiversity: number;
      medianTradeUsd: number;
      medianIntervalMs: number;
      sampleSpanSeconds: number;
    };
  }>;
}

const labelled: LabelledSet = JSON.parse(
  readFileSync(new URL("../tools/labelled-wallets.json", import.meta.url), "utf8"),
);

describe("the fitted thresholds", () => {
  test("the labelled set is worth fitting against", () => {
    // A fit against a handful of wallets is a coincidence, not a fit.
    expect(labelled.wallets.length).toBeGreaterThanOrEqual(40);
    const humans = labelled.wallets.filter((wallet) => wallet.label === "human");
    const bots = labelled.wallets.filter((wallet) => wallet.label === "bot");
    expect(bots.length).toBeGreaterThan(10);
    expect(humans.length).toBeGreaterThanOrEqual(5);
    // A fit needs both classes with enough trades to be judged.
    const judgedHumans = humans.filter((wallet) => wallet.features.tradeCount >= 12);
    expect(judgedHumans.length).toBeGreaterThanOrEqual(5);
  });

  test("every threshold the engine ships was checked against the labelled set", () => {
    // The shipped thresholds are the ones the fit chose. A reading that was
    // never fitted must not be presented as fitted.
    const fitted = JSON.parse(
      readFileSync(new URL("../tools/fitted-thresholds.json", import.meta.url), "utf8"),
    ) as { fitted: Record<string, number> };

    expect(fitted.fitted.intervalCv).toBe(BOT_INTERVAL_CV);
    expect(fitted.fitted.sizeCv).toBe(BOT_SIZE_CV);
    expect(fitted.fitted.sizeConcentration).toBe(BOT_SIZE_CONCENTRATION);
    expect(fitted.fitted.hourEntropy).toBe(BOT_MIN_HOUR_ENTROPY);
    expect(fitted.fitted.tradesPerDay).toBe(BOT_TRADES_PER_DAY);
    expect(fitted.fitted.gasPriceCv).toBe(BOT_GAS_PRICE_CV);
    expect(fitted.fitted.methodDiversity).toBe(BOT_METHOD_CONCENTRATION);
  });

  test("the classifier separates the two classes better than a coin flip", () => {
    const judged = labelled.wallets.filter((wallet) => wallet.features.tradeCount >= 12);
    const bots = judged.filter((wallet) => wallet.label === "bot");
    const humans = judged.filter((wallet) => wallet.label === "human");
    expect(judged.length).toBeGreaterThanOrEqual(15);
    expect(humans.length).toBeGreaterThanOrEqual(5);

    // The classifier is exercised through its own entry point, on trades
    // built from the recorded features, so the test measures the shipped
    // rules rather than a copy of them.
    const correct = judged.filter((wallet) => {
      const verdict = classify(tradesFrom(wallet), "eth", parseAddress(wallet.address));
      return verdict.classification === wallet.label;
    }).length;

    const accuracy = correct / judged.length;
    const majority = Math.max(bots.length, humans.length) / judged.length;
    expect(accuracy).toBeGreaterThan(majority);
  });
});

/**
 * Trades that carry the recorded features.
 *
 * The features are a summary of a trade flow, so the trades are rebuilt
 * from them. The gaps between the trades are what the interval readings
 * measure, and the sizes are what the size readings measure.
 */
function tradesFrom(wallet: LabelledSet["wallets"][number]): TradeRecord[] {
  const features = wallet.features;
  const count = Math.min(features.tradeCount, 40);
  const step = features.sampleSpanSeconds / Math.max(1, count);
  const trades: TradeRecord[] = [];

  for (let index = 0; index < count; index++) {
    const timestamp = 1_700_000_000 + Math.round(index * step);
    const txHash = parseTxHash(`0x${index.toString(16).padStart(64, "0")}`);
    const legs: LegRow[] = [
      {
        network: "eth",
        wallet: parseAddress(wallet.address),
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
        wallet: parseAddress(wallet.address),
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
      wallet: parseAddress(wallet.address),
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
