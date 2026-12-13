import { readFileSync, writeFileSync } from "node:fs";
import { currentThresholds, describe, evaluateClassifier, handSetThresholds } from "./evaluate";
import { directionCheck, optimiseThresholds, readingReport } from "./optimise";
import { crossValidate, summarise } from "./validate";
import type { EvaluatedWallet } from "./evaluate";

const data = JSON.parse(readFileSync("tools/labelled-wallets.json", "utf8")) as any;
const wallets: EvaluatedWallet[] = data.wallets.map((w: any) => ({
  address: w.address,
  label: w.label,
  features: {
    tradeCount: w.features.tradeCount,
    intervalCv: w.features.intervalCv,
    sizeCv: w.features.sizeCv,
    sizeConcentration: w.features.sizeConcentration,
    hourEntropy: w.features.hourEntropy,
    tradesPerDay: w.features.tradesPerDay,
    gasPriceCv: w.features.gasPriceCv ?? 0,
    methodDiversity: w.features.methodDiversity ?? null,
    medianTradeUsd: w.features.medianTradeUsd ?? 0,
    sizeCv: w.features.sizeCv ?? null,
    sizeConcentration: w.features.sizeConcentration ?? null,
  },
}));

const bots = wallets.filter((w) => w.label === "bot");
const humans = wallets.filter((w) => w.label === "human");
console.error(`${wallets.length} wallets: ${bots.length} bots, ${humans.length} humans`);

console.error("\ndirection check, at the best cut for each reading");
for (const name of [
  "intervalCv",
  "sizeCv",
  "sizeConcentration",
  "hourEntropy",
  "tradesPerDay",
  "gasPriceCv",
  "methodDiversity",
] as const) {
  const check = directionCheck(wallets, name, currentThresholds()[name]);
  console.error(
    `  ${check.name.padEnd(20)} best ${(check.bestAccuracy * 100).toFixed(1)}% at ${check.bestThreshold.toFixed(4)} (${check.bestHigherIsBot ? "high" : "low"} is bot)  ${check.inverted ? "SHIPPED DIRECTION IS WRONG" : ""}`,
  );
}

const before = evaluateClassifier(wallets, currentThresholds());
const handSet = evaluateClassifier(wallets, handSetThresholds());
console.error(`\nhand set thresholds ${describe(handSet)}`);

const { thresholds, evaluation, rounds } = optimiseThresholds(wallets);
console.error(`fitted thresholds   ${describe(evaluation)}   (${rounds} rounds)`);

// The thresholds are only worth their place if they beat the shipped ones
// on wallets the fit never saw.
const folds = crossValidate(wallets);
const heldOut = summarise(folds);
console.error("\nheld out check");
for (const fold of folds) {
  console.error(
    `  ${fold.heldOut} wallets held out: fitted ${(fold.balanced * 100).toFixed(1)}%, shipped ${(fold.shippedBalanced * 100).toFixed(1)}%`,
  );
}
console.error(
  `  mean: fitted ${(heldOut.fitted * 100).toFixed(1)}%, shipped ${(heldOut.shipped * 100).toFixed(1)}%, improvement ${(heldOut.improvement * 100).toFixed(1)} points`,
);

console.error("\nreadings on their own, at the fitted thresholds");
for (const reading of readingReport(wallets, thresholds)) {
  console.error(
    `  ${reading.name.padEnd(20)} threshold ${reading.threshold.toFixed(4).padStart(12)}  accuracy ${(reading.accuracy * 100).toFixed(1)}%  ${reading.carries ? "carries signal" : "no signal"}`,
  );
}

console.error("\nwhat changed");
for (const name of Object.keys(thresholds) as Array<keyof typeof thresholds>) {
  const from = handSetThresholds()[name];
  const to = thresholds[name];
  if (from !== to) console.error(`  ${name.padEnd(20)} ${from} -> ${to}`);
}

if (evaluation.mistakes.length > 0) {
  console.error("\nwrong calls");
  for (const mistake of evaluation.mistakes) {
    console.error(`  ${mistake.address} labelled ${mistake.label}, called ${mistake.called}`);
  }
}

writeFileSync(
  "tools/fitted-thresholds.json",
  JSON.stringify(
    {
      capturedAt: data.capturedAt,
      labelCounts: { bots: bots.length, humans: humans.length },
      shipped: currentThresholds(),
      shippedEvaluation: before,
      fitted: thresholds,
      fittedEvaluation: evaluation,
      heldOut,
      readings: readingReport(wallets, thresholds),
    },
    null,
    2,
  ),
);
console.error("\nwrote tools/fitted-thresholds.json");
