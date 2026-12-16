/**
 * Write the fitted thresholds into the engine.
 *
 * The thresholds live in one file, and the fit writes them there, so the
 * numbers the engine uses are the numbers the fit chose. The file is
 * rewritten from the fitted values and nothing else.
 */
import { readFileSync, writeFileSync } from "node:fs";

const FEATURES = "src/stages/features.ts";

interface Fitted {
  capturedAt: string;
  labelCounts: { bots: number; humans: number };
  fitted: Record<string, number>;
  fittedEvaluation: { accuracy: number; falseBot: number; falseHuman: number; insufficient: number };
}

/** The threshold constants the features file holds. */
const CONSTANTS: Record<string, string> = {
  BOT_INTERVAL_CV: "intervalCv",
  BOT_SIZE_CV: "sizeCv",
  BOT_SIZE_CONCENTRATION: "sizeConcentration",
  BOT_MIN_HOUR_ENTROPY: "hourEntropy",
  BOT_MAX_IDLE_HOURS: "maxIdleHours",
  BOT_TRADES_PER_DAY: "tradesPerDay",
  BOT_GAS_PRICE_CV: "gasPriceCv",
  BOT_METHOD_CONCENTRATION: "methodDiversity",
};

const fitted = JSON.parse(readFileSync("tools/fitted-thresholds.json", "utf8")) as Fitted;
let source = readFileSync(FEATURES, "utf8");

for (const [constant, feature] of Object.entries(CONSTANTS)) {
  const value = fitted.fitted[feature];
  if (typeof value !== "number") {
    throw new Error(`the fit did not produce a threshold for ${feature}`);
  }
  const pattern = new RegExp(`export const ${constant} = [^;]+;`);
  if (!pattern.test(source)) {
    throw new Error(`${FEATURES} does not hold ${constant}`);
  }
  source = source.replace(pattern, `export const ${constant} = ${value};`);
}

writeFileSync(FEATURES, source);
console.error(`wrote the fitted thresholds into ${FEATURES}`);
for (const [constant, feature] of Object.entries(CONSTANTS)) {
  console.error(`  ${constant.padEnd(28)} ${fitted.fitted[feature]}`);
}
