/**
 * Judge the classifier as a whole on a labelled set.
 *
 * The thresholds only mean something together, so the whole verdict is
 * scored rather than one reading at a time.
 */
import {
  BOT_GAS_PRICE_CV,
  BOT_INTERVAL_CV,
  BOT_METHOD_CONCENTRATION,
  BOT_MAX_IDLE_HOURS,
  BOT_MIN_HOUR_ENTROPY,
  BOT_SIZE_CONCENTRATION,
  BOT_SIZE_CV,
  BOT_TRADES_PER_DAY,
  MIN_TRADES_FOR_VERDICT,
} from "../src/stages/features";

export interface Thresholds {
  intervalCv: number;
  sizeCv: number;
  sizeConcentration: number;
  hourEntropy: number;
  maxIdleHours: number;
  tradesPerDay: number;
  gasPriceCv: number;
  methodDiversity: number;
}

/**
 * The thresholds the engine ships with.
 *
 * These are the values the fit chose, so the engine and the fit cannot
 * disagree about what the engine does.
 */
export function currentThresholds(): Thresholds {
  return {
    intervalCv: BOT_INTERVAL_CV,
    sizeCv: BOT_SIZE_CV,
    sizeConcentration: BOT_SIZE_CONCENTRATION,
    hourEntropy: BOT_MIN_HOUR_ENTROPY,
    maxIdleHours: BOT_MAX_IDLE_HOURS,
    tradesPerDay: BOT_TRADES_PER_DAY,
    gasPriceCv: BOT_GAS_PRICE_CV,
    methodDiversity: BOT_METHOD_CONCENTRATION,
  };
}

/**
 * The thresholds the engine shipped with before the fit.
 *
 * They are kept so the fit can report what it gained against the values
 * a person chose, rather than against itself.
 */
export function handSetThresholds(): Thresholds {
  return {
    intervalCv: 0.35,
    sizeCv: 0.25,
    sizeConcentration: 0.6,
    hourEntropy: 0.35,
    maxIdleHours: 12,
    tradesPerDay: 40,
    gasPriceCv: 0.1,
    methodDiversity: 0.9,
  };
}

export interface EvaluatedWallet {
  address: string;
  label: "bot" | "human";
  features: {
    tradeCount: number;
    intervalCv: number;
    sizeCv: number | null;
    sizeConcentration: number | null;
    hourEntropy: number;
    tradesPerDay: number;
    gasPriceCv: number;
    methodDiversity: number | null;
    /** The USD value of the median trade. Zero when no price could be found. */
    medianTradeUsd: number;
    /** Longest circular run of idle UTC hours, null when unmeasured. */
    maxIdleHours: number | null;
  };
}

/**
 * Whether a wallet's trades carry a USD value.
 *
 * A wallet whose tokens the price feed does not cover has no volume to
 * measure, so the readings that depend on a price say nothing about it.
 * A bot trades the tokens that are moving now, which is exactly what the
 * feed does not cover, so this is common among bots and must not be
 * mistaken for a habit.
 */
export function hasPricedVolume(wallet: EvaluatedWallet): boolean {
  return wallet.features.medianTradeUsd > 0;
}

/**
 * Whether a reading could be taken for a wallet.
 *
 * A reading that needs a price cannot be taken when no price was found,
 * and the method spread cannot be taken when too few methods were named.
 */
export function canMeasure(
  wallet: EvaluatedWallet,
  name: keyof Thresholds,
): boolean {
  const features = wallet.features;
  if (name === "sizeCv") return features.sizeCv !== null;
  if (name === "sizeConcentration") return features.sizeConcentration !== null;
  if (name === "methodDiversity") return features.methodDiversity !== null;
  if (name === "maxIdleHours") return typeof features.maxIdleHours === "number";
  return true;
}

export interface Evaluation {
  total: number;
  correct: number;
  accuracy: number;
  /** Wallets the classifier called one way and the label called the other. */
  falseBot: number;
  falseHuman: number;
  /** Wallets with too little history to judge. */
  insufficient: number;
  /** The wallets the classifier got wrong. */
  mistakes: Array<{ address: string; label: string; called: string }>;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * The severity of one reading, from zero to one.
 *
 * The same shape the classifier uses, so the evaluation measures the
 * classifier and not a different rule set.
 */
export function severityOf(
  features: EvaluatedWallet["features"],
  thresholds: Thresholds,
): {
  botShare: number;
  worstSeverity: number;
  fired: number;
} {
  // A reading that needs a price cannot fire when no price is known, so
  // an unpriceable wallet is not judged on the size of its trades.
  const readings = [
    {
      weight: 3,
      fires: features.intervalCv < thresholds.intervalCv,
      severity: clamp01(1 - features.intervalCv / thresholds.intervalCv),
    },
    {
      weight: 2,
      fires: features.sizeCv !== null && features.sizeCv < thresholds.sizeCv,
      severity: clamp01(1 - features.sizeCv / thresholds.sizeCv),
    },
    {
      weight: 2,
      fires:
        features.sizeConcentration !== null &&
        features.sizeConcentration > thresholds.sizeConcentration,
      severity: clamp01(
        (features.sizeConcentration - thresholds.sizeConcentration) /
          (1 - thresholds.sizeConcentration),
      ),
    },
    {
      weight: 1,
      fires: features.hourEntropy < thresholds.hourEntropy,
      severity: clamp01(1 - features.hourEntropy / thresholds.hourEntropy),
    },
    {
      weight: 1,
      fires:
        typeof features.maxIdleHours === "number" &&
        features.maxIdleHours < thresholds.maxIdleHours,
      severity:
        typeof features.maxIdleHours !== "number" || thresholds.maxIdleHours <= 0
          ? 0
          : clamp01(1 - features.maxIdleHours / thresholds.maxIdleHours),
    },
    {
      weight: 2,
      fires: features.gasPriceCv < thresholds.gasPriceCv,
      severity: clamp01(1 - features.gasPriceCv / thresholds.gasPriceCv),
    },
    {
      weight: 2,
      fires:
        features.methodDiversity !== null &&
        features.methodDiversity > thresholds.methodDiversity,
      severity: clamp01(
        (features.methodDiversity - thresholds.methodDiversity) /
          (1 - thresholds.methodDiversity),
      ),
    },
    {
      weight: 2,
      fires: features.tradesPerDay > thresholds.tradesPerDay,
      severity: clamp01(features.tradesPerDay / thresholds.tradesPerDay - 1),
    },
  ];

  const totalWeight = readings.reduce((sum, reading) => sum + reading.weight, 0);
  const firedWeight = readings
    .filter((reading) => reading.fires)
    .reduce((sum, reading) => sum + reading.weight, 0);
  const worstSeverity = readings
    .filter((reading) => reading.fires)
    .reduce((worst, reading) => Math.max(worst, reading.severity), 0);

  return {
    botShare: totalWeight === 0 ? 0 : firedWeight / totalWeight,
    worstSeverity,
    fired: readings.filter((reading) => reading.fires).length,
  };
}

/**
 * The score of the whole classifier, the balanced accuracy of its
 * verdicts.
 *
 * The balance matters because the bots are the larger class in any frame
 * of DEX activity. Raw accuracy would reward a set of thresholds that
 * calls everything a bot.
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

/** The verdict the classifier reaches for one wallet. */
export function verdictFor(
  features: Evaluation["features"][number],
  thresholds: Thresholds,
): "bot" | "human" | "insufficient" {
  if (features.tradeCount < MIN_TRADES_FOR_VERDICT) return "insufficient";
  const { botShare, worstSeverity } = severityOf(features, thresholds);
  return worstSeverity >= 0.6 || botShare >= 0.6 ? "bot" : "human";
}

/** Score the classifier against the labels. */
export function evaluateClassifier(
  wallets: EvaluatedWallet[],
  thresholds: Thresholds,
): Evaluation {
  let correct = 0;
  let falseBot = 0;
  let falseHuman = 0;
  let insufficient = 0;
  const mistakes: Evaluation["mistakes"] = [];

  for (const wallet of wallets) {
    const called = verdictFor(wallet.features, thresholds);
    if (called === "insufficient") {
      insufficient += 1;
      continue;
    }
    if (called === wallet.label) {
      correct += 1;
      continue;
    }
    if (called === "bot") falseBot += 1;
    else falseHuman += 1;
    mistakes.push({ address: wallet.address, label: wallet.label, called });
  }

  const judged = wallets.length - insufficient;
  return {
    total: wallets.length,
    correct,
    accuracy: judged === 0 ? 0 : correct / judged,
    falseBot,
    falseHuman,
    insufficient,
    mistakes,
  };
}

/** A short line describing an evaluation. */
export function describe(evaluation: Evaluation): string {
  return (
    `${(evaluation.accuracy * 100).toFixed(1)}% of ${evaluation.total - evaluation.insufficient} judged wallets ` +
    `(${evaluation.falseBot} called bot, ${evaluation.falseHuman} called human, ${evaluation.insufficient} too thin to judge)`
  );
}
