/**
 * Fit the thresholds of the whole classifier at once.
 *
 * A threshold only means something next to the other thresholds, so the
 * search optimises the accuracy of the whole verdict rather than one
 * reading at a time. Coordinate descent over the thresholds finds a
 * setting that beats any single feature fitted on its own.
 */
import { currentThresholds, evaluateClassifier, severityOf, verdictFor } from "./evaluate";
import type { Evaluation, EvaluatedWallet, Thresholds } from "./evaluate";

/** One threshold and the range the search may move it over. */
interface Knob {
  name: keyof Thresholds;
  values: number[];
}

/**
 * The values a threshold may take.
 *
 * The values come from the labelled set itself, so the search lands on a
 * cut that actually separates wallets rather than on a round number.
 */
export function knobsFor(wallets: EvaluatedWallet[], thresholds: Thresholds): Knob[] {
  const knobs: Knob[] = [];
  const names: Array<keyof Thresholds> = [
    "intervalCv",
    "sizeCv",
    "sizeConcentration",
    "hourEntropy",
    "tradesPerDay",
    "gasPriceCv",
    "methodDiversity",
  ];
  for (const name of names) {
    const values = [
      ...new Set(
        wallets
          .map((wallet) => wallet.features[name])
          .filter((value) => Number.isFinite(value)),
      ),
    ].sort((a, b) => a - b);
    // The current value is always in the set, so the search can only
    // improve on it.
    if (!values.includes(thresholds[name])) values.push(thresholds[name]);
    values.sort((a, b) => a - b);
    knobs.push({ name, values });
  }
  return knobs;
}

/**
 * How well one reading separates the two classes.
 *
 * The score is the balanced accuracy, the mean of the two per-class
 * accuracies. Raw accuracy would reward a reading that simply calls
 * everything a bot, because bots are the larger class in any pool the
 * engine looks at. A cut that separates nothing scores zero here.
 */
export function readingAccuracy(
  wallets: EvaluatedWallet[],
  name: keyof Thresholds,
  threshold: number,
  higherIsBot: boolean,
): number {
  let trueBot = 0;
  let botTotal = 0;
  let trueHuman = 0;
  let humanTotal = 0;

  for (const wallet of wallets) {
    if (wallet.features.tradeCount < 12) continue;
    const bot = higherIsBot
      ? wallet.features[name] >= threshold
      : wallet.features[name] < threshold;
    if (wallet.label === "bot") {
      botTotal += 1;
      if (bot) trueBot += 1;
    } else {
      humanTotal += 1;
      if (!bot) trueHuman += 1;
    }
  }

  if (botTotal === 0 || humanTotal === 0) return 0;
  return (trueBot / botTotal + trueHuman / humanTotal) / 2;
}

/**
 * The score of the whole classifier, the balanced accuracy of its
 * verdicts.
 */
export function balancedAccuracy(
  wallets: EvaluatedWallet[],
  thresholds: Thresholds,
): number {
  let trueBot = 0;
  let botTotal = 0;
  let trueHuman = 0;
  let humanTotal = 0;

  for (const wallet of wallets) {
    if (wallet.features.tradeCount < 12) continue;
    const called = verdictFor(wallet.features, thresholds);
    if (called === "insufficient") continue;
    if (wallet.label === "bot") {
      botTotal += 1;
      if (called === "bot") trueBot += 1;
    } else {
      humanTotal += 1;
      if (called === "human") trueHuman += 1;
    }
  }

  if (botTotal === 0 || humanTotal === 0) return 0;
  return (trueBot / botTotal + trueHuman / humanTotal) / 2;
}

/** Which side of a threshold points at a program, for each reading. */
export const HIGHER_IS_BOT: Record<keyof Thresholds, boolean> = {
  intervalCv: false,
  sizeCv: false,
  sizeConcentration: true,
  hourEntropy: false,
  tradesPerDay: true,
  gasPriceCv: false,
  methodDiversity: true,
};

/**
 * Search for the thresholds that judge the labelled set best.
 *
 * The search walks each threshold in turn, tries every candidate value,
 * and keeps the one that makes the whole verdict most accurate. It starts
 * from the thresholds the engine ships with, so the result is never worse
 * than what ships, and it repeats until nothing changes.
 */
export function optimiseThresholds(
  wallets: EvaluatedWallet[],
  start: Thresholds = currentThresholds(),
): { thresholds: Thresholds; evaluation: Evaluation; rounds: number } {
  const knobs = knobsFor(wallets, start);
  let thresholds: Thresholds = { ...start };
  let evaluation = evaluateClassifier(wallets, thresholds);
  let rounds = 0;

  for (; rounds < 20; rounds++) {
    let improved = false;

    for (const knob of knobs) {
      let bestValue = thresholds[knob.name];
      let bestEvaluation = evaluation;

      for (const value of knob.values) {
        const candidate: Thresholds = { ...thresholds, [knob.name]: value };
        const candidateScore = balancedAccuracy(wallets, candidate);
        const bestScore = balancedAccuracy(wallets, { ...thresholds, [knob.name]: bestValue });
        if (
          candidateScore > bestScore ||
          (candidateScore === bestScore &&
            evaluateClassifier(wallets, candidate).falseBot +
              evaluateClassifier(wallets, candidate).falseHuman <
              bestEvaluation.falseBot + bestEvaluation.falseHuman)
        ) {
          bestValue = value;
          bestEvaluation = evaluateClassifier(wallets, candidate);
        }
      }

      if (bestValue !== thresholds[knob.name]) {
        thresholds = { ...thresholds, [knob.name]: bestValue };
        evaluation = bestEvaluation;
        improved = true;
      }
    }

    if (!improved) break;
  }

  return { thresholds, evaluation, rounds };
}

/**
 * Report which readings carry the signal.
 *
 * A reading that cannot separate the classes on its own is reported as
 * such, because a threshold on it is a coin flip dressed as a rule.
 */
export function readingReport(
  wallets: EvaluatedWallet[],
  thresholds: Thresholds,
): Array<{
  name: keyof Thresholds;
  threshold: number;
  higherIsBot: boolean;
  accuracy: number;
  carries: boolean;
}> {
  return (Object.keys(HIGHER_IS_BOT) as Array<keyof Thresholds>).map((name) => {
    const accuracy = readingAccuracy(wallets, name, thresholds[name], HIGHER_IS_BOT[name]);
    return {
      name,
      threshold: thresholds[name],
      higherIsBot: HIGHER_IS_BOT[name],
      accuracy,
      carries: accuracy >= 0.65,
    };
  });
}

/**
 * Check whether a reading points the wrong way.
 *
 * The direction is judged at the threshold that suits the reading best,
 * not at the shipped one. A reading whose best cut is on the other side
 * of the threshold is a reading that fires on the wrong class, and no
 * threshold will fix it.
 */
export function directionCheck(
  wallets: EvaluatedWallet[],
  name: keyof Thresholds,
  threshold: number,
): {
  name: string;
  bestAccuracy: number;
  bestThreshold: number;
  bestHigherIsBot: boolean;
  inverted: boolean;
} {
  const values = [
    ...new Set(
      wallets.map((wallet) => wallet.features[name]).filter((value) => Number.isFinite(value)),
    ),
  ].sort((a, b) => a - b);
  if (!values.includes(threshold)) values.push(threshold);
  values.sort((a, b) => a - b);

  let best = {
    accuracy: 0,
    threshold: values[0] ?? 0,
    higherIsBot: HIGHER_IS_BOT[name],
  };
  for (const value of values) {
    for (const higherIsBot of [false, true]) {
      const accuracy = readingAccuracy(wallets, name, value, higherIsBot);
      if (accuracy > best.accuracy) {
        best = { accuracy, threshold: value, higherIsBot };
      }
    }
  }

  // The two directions are compared at their own best cut, so the
  // comparison is about the direction and not about where the cut sits.
  let bestInShippedDirection = 0;
  for (const value of values) {
    const accuracy = readingAccuracy(wallets, name, value, HIGHER_IS_BOT[name]);
    if (accuracy > bestInShippedDirection) bestInShippedDirection = accuracy;
  }
  const inverted =
    best.higherIsBot !== HIGHER_IS_BOT[name] &&
    best.accuracy > bestInShippedDirection + 0.05;

  return {
    name,
    bestAccuracy: best.accuracy,
    bestThreshold: best.threshold,
    bestHigherIsBot: best.higherIsBot,
    inverted,
  };
}

export { severityOf, verdictFor };
