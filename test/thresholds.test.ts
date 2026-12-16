import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  BOT_GAS_PRICE_CV,
  BOT_INTERVAL_CV,
  BOT_METHOD_CONCENTRATION,
  BOT_MAX_IDLE_HOURS,
  BOT_MIN_HOUR_ENTROPY,
  BOT_SIZE_CONCENTRATION,
  BOT_SIZE_CV,
  BOT_TRADES_PER_DAY,
} from "../src/stages/features";
import { classifyWithFeatures } from "../src/stages/classify";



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
      pairedTradeCount: number;
      intervalCv: number;
      sizeCv: number | null;
      sizeConcentration: number | null;
      hourEntropy: number;
      maxIdleHours?: number | null;
      tradesPerDay: number;
      gasPriceCv: number;
      methodDiversity: number | null;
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
    expect(fitted.fitted.maxIdleHours).toBe(BOT_MAX_IDLE_HOURS);
    expect(fitted.fitted.tradesPerDay).toBe(BOT_TRADES_PER_DAY);
    expect(fitted.fitted.gasPriceCv).toBe(BOT_GAS_PRICE_CV);
    expect(fitted.fitted.methodDiversity).toBe(BOT_METHOD_CONCENTRATION);
  });

  test("the engine agrees with the fit on the labelled set", () => {
    // The fit has its own copy of the rules. The engine must reach the
    // same verdict, or the numbers the fit reports are not the numbers
    // the engine uses.
    const judged = labelled.wallets.filter((wallet) => wallet.features.tradeCount >= 12);
    expect(judged.length).toBeGreaterThanOrEqual(100);

    let correct = 0;
    for (const wallet of judged) {
      const verdict = classifyWithFeatures(
        {
          tradeCount: wallet.features.tradeCount,
          pairedTradeCount: wallet.features.pairedTradeCount,
          activeDays: 0,
          tradesPerDay: wallet.features.tradesPerDay,
          medianIntervalMs: wallet.features.medianIntervalMs,
          intervalCv: wallet.features.intervalCv,
          p90IntervalMs: wallet.features.medianIntervalMs,
          medianTradeUsd: wallet.features.medianTradeUsd,
          sizeCv: wallet.features.sizeCv,
          sizeConcentration: wallet.features.sizeConcentration,
          hourOfDayEntropy: wallet.features.hourEntropy,
          maxIdleHours: wallet.features.maxIdleHours ?? 24,
          distinctTokens: 0,
          gasPriceCv: wallet.features.gasPriceCv,
          methodDiversity: wallet.features.methodDiversity,
          buyRatio: 0,
          totalVolumeUsd: wallet.features.medianTradeUsd * wallet.features.tradeCount,
          sampleSpanSeconds: wallet.features.sampleSpanSeconds,
          positionCount: 0,
          holdingTimeMedianSeconds: 0,
          holdingTimeCv: 0,
          addToPositionRatio: 0,
        },
        wallet.address,
      );
      if (verdict.classification === wallet.label) correct += 1;
    }

    const accuracy = correct / judged.length;
    const humans = judged.filter((wallet) => wallet.label === "human").length;
    const bots = judged.length - humans;
    const majority = Math.max(humans, bots) / judged.length;

    // The fit must beat both a coin flip and the larger class.
    expect(accuracy).toBeGreaterThan(majority);
    expect(accuracy).toBeGreaterThan(0.7);
  });
});
