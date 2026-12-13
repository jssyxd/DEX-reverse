import { readFileSync, writeFileSync } from "node:fs";
import { currentThresholds, describe, evaluateClassifier } from "./evaluate";
import { directionCheck, optimiseThresholds, readingReport } from "./optimise";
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
    methodDiversity: w.features.methodDiversity ?? 0,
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
console.error(`\nshipped thresholds  ${describe(before)}`);

const { thresholds, evaluation, rounds } = optimiseThresholds(wallets);
console.error(`fitted thresholds   ${describe(evaluation)}   (${rounds} rounds)`);

console.error("\nreadings on their own, at the fitted thresholds");
for (const reading of readingReport(wallets, thresholds)) {
  console.error(
    `  ${reading.name.padEnd(20)} threshold ${reading.threshold.toFixed(4).padStart(12)}  accuracy ${(reading.accuracy * 100).toFixed(1)}%  ${reading.carries ? "carries signal" : "no signal"}`,
  );
}

console.error("\nwhat changed");
for (const name of Object.keys(thresholds) as Array<keyof typeof thresholds>) {
  const from = currentThresholds()[name];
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
      readings: readingReport(wallets, thresholds),
    },
    null,
    2,
  ),
);
console.error("\nwrote tools/fitted-thresholds.json");
