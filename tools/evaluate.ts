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
  tradesPerDay: number;
  gasPriceCv: number;
  methodDiversity: number;
}

/** The thresholds the engine ships with. */
export function currentThresholds(): Thresholds {
  return {
    intervalCv: BOT_INTERVAL_CV,
    sizeCv: BOT_SIZE_CV,
    sizeConcentration: BOT_SIZE_CONCENTRATION,
    hourEntropy: BOT_MIN_HOUR_ENTROPY,
    tradesPerDay: BOT_TRADES_PER_DAY,
    gasPriceCv: BOT_GAS_PRICE_CV,
    methodDiversity: BOT_METHOD_CONCENTRATION,
  };
}

export interface EvaluatedWallet {
  address: string;
  label: "bot" | "human";
  features: {
    tradeCount: number;
    intervalCv: number;
    sizeCv: number;
    sizeConcentration: number;
    hourEntropy: number;
    tradesPerDay: number;
    gasPriceCv: number;
    methodDiversity: number;
  };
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
  features: Evaluation["features"][number],
  thresholds: Thresholds,
): {
  botShare: number;
  worstSeverity: number;
  fired: number;
} {
  const readings = [
    {
      weight: 3,
      fires: features.intervalCv < thresholds.intervalCv,
      severity: clamp01(1 - features.intervalCv / thresholds.intervalCv),
    },
    {
      weight: 2,
      fires: features.sizeCv < thresholds.sizeCv,
      severity: clamp01(1 - features.sizeCv / thresholds.sizeCv),
    },
    {
      weight: 2,
      fires: features.sizeConcentration > thresholds.sizeConcentration,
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
      weight: 2,
      fires: features.gasPriceCv < thresholds.gasPriceCv,
      severity: clamp01(1 - features.gasPriceCv / thresholds.gasPriceCv),
    },
    {
      weight: 2,
      fires: features.methodDiversity > thresholds.methodDiversity,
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
