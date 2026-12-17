/**
 * Stage 3: trading habit analysis.
 *
 * Turns a wallet's trades into a verdict about whether a person or a program
 * made them. Every verdict names the signals that produced it, and a wallet
 * with too little history gets the honest answer instead of a guess.
 */
import type { Store } from "../store/store";
import { candidateId } from "../domain/ids";
import { isClearlyNonTradingTrade } from "../recon/requirements";
import type {
  Address,
  Classification,
  Evidence,
  Features,
  Network,
  NonEmpty,
  RuleHypothesis,
  TradeRecord,
  Verdict,
} from "../domain/types";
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
  computeFeatures,
} from "./features";

export interface ClassifyOptions {
  /** Wallets with fewer trades than this are reported as insufficient. */
  minTrades?: number;
  /**
   * Exclude clearly non-trading records (dust and passive inbound/airdrop
   * transfers) before computing features. Default false keeps the historical
   * behavior for callers that do not opt in.
   */
  excludeNonTrading?: boolean;
}

/** Filtered trades plus the number of records that were removed. */
export type FilteredTrades = TradeRecord[] & { excludedTrades: number };

/**
 * Split out records that are clearly non-trading activity using the same
 * conservative predicate as `requirements` screening: dust, and one-sided
 * inbound transfers with no active-transaction evidence. Paired swaps are
 * always kept, including Solana records whose method metadata is absent.
 */
export function filterTradesForClassification(
  trades: readonly TradeRecord[],
  network: Network,
): FilteredTrades {
  const kept: TradeRecord[] = [];
  let excludedTrades = 0;
  for (const trade of trades) {
    if (isClearlyNonTradingTrade(network, trade)) excludedTrades += 1;
    else kept.push(trade);
  }
  return Object.assign(kept, { excludedTrades });
}

/** Verdict with the optional count of records removed by the filter. */
export interface ClassifyVerdict extends Verdict {
  /** Set when `excludeNonTrading` is enabled. */
  excludedTrades?: number;
}

/**
 * The verdict for a wallet, from its features alone.
 *
 * The classifier judges trades, because that is what it has at run time.
 * This entry point judges the features directly, so a check can measure
 * the engine against a labelled set whose features were measured
 * elsewhere, without rebuilding trades out of a summary of trades.
 */
export function classifyWithFeatures(
  features: Features,
  address: string,
): { classification: Classification; confidence: number; evidence: NonEmpty<Evidence> } {
  const readings = readingsOf(features).filter((reading) => reading.threshold > 0);
  const measured = readings.filter((reading) => reading.measured);
  const fired = measured.filter((reading) => reading.fires);
  const quiet = measured.filter((reading) => !reading.fires);

  const severity = fired.reduce((worst, reading) => Math.max(worst, reading.severity), 0);
  const totalWeight = measured.reduce((sum, reading) => sum + reading.weight, 0);
  const firedWeight = fired.reduce((sum, reading) => sum + reading.weight, 0);
  const botShare = totalWeight === 0 ? 0 : firedWeight / totalWeight;
  const classification: Classification =
    severity >= 0.6 || botShare >= 0.6 ? "bot" : "human";
  const confidence = Math.max(botShare, 1 - botShare);

  const supporting = classification === "bot" ? fired : quiet;
  const opposing = classification === "bot" ? quiet : fired;
  const evidence: Evidence[] = supporting
    .slice()
    .sort((a, b) => b.weight - a.weight)
    .map((reading) => ({
      kind: reading.kind,
      observed: reading.observed,
      threshold: reading.threshold,
      direction: classification === "bot" ? ("bot" as const) : ("human" as const),
      unit: reading.unit,
      note: classification === "bot" ? reading.note : reading.humanNote,
    }));
  const counter = opposing.slice().sort((a, b) => b.weight - a.weight)[0];
  if (counter) {
    const against = classification === "bot" ? counter.humanNote : counter.note;
    evidence.push({
      kind: counter.kind,
      observed: counter.observed,
      threshold: counter.threshold,
      direction: classification === "bot" ? ("human" as const) : ("bot" as const),
      unit: counter.unit,
      note: `Against that verdict: ${against.charAt(0).toLowerCase()}${against.slice(1)}`,
    });
  }

  return {
    classification,
    confidence,
    evidence: evidence as [Evidence, ...Evidence[]],
  };
}

export class ClassifyStage {
  constructor(private readonly store: Store) {}

  /** Judge a wallet that is already in the store. */
  run(network: Network, wallet: Address, options: ClassifyOptions = {}): ClassifyVerdict {
    const trades = this.store.listTrades(network, wallet);
    const verdict = classify(trades, network, wallet, options);
    this.store.upsertVerdict(verdict);
    return verdict;
  }
}

/**
 * The judgment itself, as a pure function of the trades.
 *
 * Each rule reads one dimension of the wallet's behavior and says how far
 * the reading is from what a person produces. A rule that fires produces a
 * severity, and the worst reading decides the verdict. That matters
 * because one impossible observation, such as six hundred trades in a day,
 * convicts on its own while a scatter of weak ones does not.
 */
export function classify(
  trades: TradeRecord[],
  network: Network,
  wallet: Address,
  options: ClassifyOptions = {},
): ClassifyVerdict {
  const minTrades = options.minTrades ?? MIN_TRADES_FOR_VERDICT;
  const filtered = options.excludeNonTrading
    ? filterTradesForClassification(trades, network)
    : null;
  const sample = filtered ?? trades;
  const features = computeFeatures(sample);

  if (features.tradeCount < minTrades) {
    const verdict: ClassifyVerdict = {
      candidateId: candidateId(network, wallet),
      network,
      address: wallet,
      classification: "insufficient",
      confidence: 0,
      features,
      evidence: [
        {
          kind: "thin-sample",
          observed: features.tradeCount,
          threshold: minTrades,
          direction: "human",
          unit: "trades",
          note: `Only ${features.tradeCount} trades were found, fewer than the ${minTrades} needed to tell a program from a person.`,
        },
      ],
      ruleHypotheses: [],
      computedAt: Date.now(),
    };
    if (filtered !== null) verdict.excludedTrades = filtered.excludedTrades;
    return verdict;
  }

  // A reading whose threshold is zero was found by the fit to carry no
  // signal, so it is not used at all. It neither fires nor counts.
  const readings = readingsOf(features).filter((reading) => reading.threshold > 0);
  // A reading that could not be taken is neither fired nor quiet. It says
  // nothing about the wallet, so it must not count for or against it.
  const measured = readings.filter((reading) => reading.measured);
  const fired = measured.filter((reading) => reading.fires);
  const quiet = measured.filter((reading) => !reading.fires);

  const severity = fired.reduce((worst, reading) => Math.max(worst, reading.severity), 0);
  const totalWeight = measured.reduce((sum, reading) => sum + reading.weight, 0);
  const firedWeight = fired.reduce((sum, reading) => sum + reading.weight, 0);
  const corroboration = totalWeight === 0 ? 0 : firedWeight / totalWeight;

  const classification: Classification =
    severity >= 0.6 || corroboration >= 0.6 ? "bot" : "human";
  const confidence =
    classification === "bot"
      ? Math.max(severity, corroboration)
      : 1 - Math.max(severity, corroboration);

  // The evidence is the readings that support the verdict, strongest first.
  // Every reading that fired is named, because a signal left out of the
  // evidence is a signal the reader cannot check. A counter-signal is
  // named too, so the reader sees what argued against the verdict.
  const supporting = classification === "bot" ? fired : quiet;
  const opposing = classification === "bot" ? quiet : fired;
  const evidence: Evidence[] = supporting
    .slice()
    .sort((a, b) => b.weight - a.weight)
    .map((reading) => ({
      kind: reading.kind,
      observed: reading.observed,
      threshold: reading.threshold,
      direction: classification === "bot" ? ("bot" as const) : ("human" as const),
      unit: reading.unit,
      note: classification === "bot" ? reading.note : reading.humanNote,
    }));

  // The strongest reading against the verdict is named too, so the reader
  // sees what argued the other way.
  const counter = opposing.slice().sort((a, b) => b.weight - a.weight)[0];
  if (counter) {
    const against = classification === "bot" ? counter.humanNote : counter.note;
    evidence.push({
      kind: counter.kind,
      observed: counter.observed,
      threshold: counter.threshold,
      direction: classification === "bot" ? ("human" as const) : ("bot" as const),
      unit: counter.unit,
      note: `Against that verdict: ${against.charAt(0).toLowerCase()}${against.slice(1)}`,
    });
  }

  const verdict: ClassifyVerdict = {
    candidateId: candidateId(network, wallet),
    network,
    address: wallet,
    classification,
    confidence,
    features,
    evidence: evidence as [Evidence, ...Evidence[]],
    ruleHypotheses: ruleHypothesesOf(features),
    computedAt: Date.now(),
  };
  if (filtered !== null) verdict.excludedTrades = filtered.excludedTrades;
  return verdict;
}

/**
 * Candidate rules read off the wallet's behavior, with the share of the book
 * each explains. Only a rule with a strong match is named, so the list is a
 * set of hypotheses to reproduce, not a dump of every weak signal.
 */
function ruleHypothesesOf(features: Features): RuleHypothesis[] {
  const hypotheses: RuleHypothesis[] = [];
  if (features.sizeConcentration !== null && features.sizeConcentration >= 0.6) {
    hypotheses.push({
      rule: "Trade a fixed position size",
      matchRate: features.sizeConcentration,
      kind: "size-concentration",
    });
  }
  if (features.methodDiversity !== null && features.methodDiversity >= 0.9) {
    hypotheses.push({
      rule: "Call one contract method for nearly every trade",
      matchRate: features.methodDiversity,
      kind: "method-repetition",
    });
  }
  if (features.hourOfDayEntropy <= 0.5) {
    hypotheses.push({
      rule: "Trade only in a fixed part of the day",
      matchRate: 1 - features.hourOfDayEntropy,
      kind: "hour-spread",
    });
  }
  if (features.holdingTimeCv > 0 && features.holdingTimeCv < 0.5) {
    hypotheses.push({
      rule: "Hold every position for a fixed time",
      matchRate: 1 / (1 + features.holdingTimeCv),
      kind: "holding-regularity",
    });
  }
  return hypotheses.sort((a, b) => b.matchRate - a.matchRate);
}

/** One dimension of the wallet's behavior, and how far it is from a person. */
interface Reading {
  kind: Evidence["kind"];
  weight: number;
  unit: string;
  /** False when the reading could not be taken at all. */
  measured: boolean;
  fires: boolean;
  /** How far past the threshold the reading sits, from 0 to 1. */
  severity: number;
  observed: number;
  threshold: number;
  /** What the reading says when it points at a program. */
  note: string;
  /** What the reading says when it points at a person. */
  humanNote: string;
}

/**
 * Read every dimension of the wallet's behavior.
 *
 * A reading fires when it points at a program. Its severity is how far past
 * the threshold it sits, so a wallet trading at 600 trades a day reads far
 * more severely than one at 50.
 */
function readingsOf(features: Features): Reading[] {
  const tradeRateSeverity = Number.isFinite(features.tradesPerDay)
    ? Math.min(1, Math.max(0, features.tradesPerDay / BOT_TRADES_PER_DAY - 1))
    : 0;

  return [
    {
      kind: "interval-regularity",
      weight: 3,
      unit: "coefficient of variation",
      measured: true,
      fires: features.intervalCv < BOT_INTERVAL_CV,
      severity:
        BOT_INTERVAL_CV <= 0 ? 0 : clamp01(1 - features.intervalCv / BOT_INTERVAL_CV),
      observed: features.intervalCv,
      threshold: BOT_INTERVAL_CV,
      note: `The gaps between trades barely vary (variation ${features.intervalCv.toFixed(2)} against a threshold of ${BOT_INTERVAL_CV}).`,
      humanNote: `The gaps between trades vary like a person's (variation ${features.intervalCv.toFixed(2)} against a threshold of ${BOT_INTERVAL_CV}).`,
    },
    {
      kind: "size-regularity",
      weight: 2,
      unit: "coefficient of variation",
      measured: features.sizeCv !== null,
      fires: features.sizeCv !== null && features.sizeCv < BOT_SIZE_CV,
      severity:
        features.sizeCv === null || BOT_SIZE_CV <= 0
          ? 0
          : clamp01(1 - features.sizeCv / BOT_SIZE_CV),
      observed: features.sizeCv ?? 0,
      threshold: BOT_SIZE_CV,
      note:
        features.sizeCv === null
          ? "The sizes of the trades could not be compared, because no price was found for them."
          : `Trade sizes are near identical (variation ${features.sizeCv.toFixed(2)} against a threshold of ${BOT_SIZE_CV}).`,
      humanNote:
        features.sizeCv === null
          ? "The sizes of the trades could not be compared, because no price was found for them."
          : `Trade sizes vary like a person's (variation ${features.sizeCv.toFixed(2)} against a threshold of ${BOT_SIZE_CV}).`,
    },
    {
      kind: "size-concentration",
      weight: 2,
      unit: "share of trades",
      measured: features.sizeConcentration !== null,
      fires:
        features.sizeConcentration !== null &&
        features.sizeConcentration > BOT_SIZE_CONCENTRATION,
      severity:
        features.sizeConcentration === null
          ? 0
          : clamp01(
              (features.sizeConcentration - BOT_SIZE_CONCENTRATION) /
                (1 - BOT_SIZE_CONCENTRATION),
            ),
      observed: features.sizeConcentration ?? 0,
      threshold: BOT_SIZE_CONCENTRATION,
      note:
        features.sizeConcentration === null
          ? "The sizes of the trades could not be compared, because no price was found for them."
          : `${(features.sizeConcentration * 100).toFixed(0)}% of the trades repeat the same size, which reads as a fixed amount rather than a decision each time.`,
      humanNote:
        features.sizeConcentration === null
          ? "The sizes of the trades could not be compared, because no price was found for them."
          : `Only ${(features.sizeConcentration * 100).toFixed(0)}% of the trades repeat the same size, so each one was a separate decision.`,
    },
    {
      kind: "hour-spread",
      weight: 1,
      unit: "normalized entropy",
      measured: true,
      fires: features.hourOfDayEntropy < BOT_MIN_HOUR_ENTROPY,
      severity:
        BOT_MIN_HOUR_ENTROPY <= 0
          ? 0
          : clamp01(1 - features.hourOfDayEntropy / BOT_MIN_HOUR_ENTROPY),
      observed: features.hourOfDayEntropy,
      threshold: BOT_MIN_HOUR_ENTROPY,
      note: `Trading is confined to a narrow band of the day (spread ${features.hourOfDayEntropy.toFixed(2)} against a threshold of ${BOT_MIN_HOUR_ENTROPY}).`,
      humanNote: `Trading spreads across the day the way a person's does (spread ${features.hourOfDayEntropy.toFixed(2)} against a threshold of ${BOT_MIN_HOUR_ENTROPY}).`,
    },
    {
      kind: "idle-window",
      weight: 1,
      unit: "hours",
      measured: true,
      fires: features.maxIdleHours < BOT_MAX_IDLE_HOURS,
      severity:
        BOT_MAX_IDLE_HOURS > 0
          ? clamp01(1 - features.maxIdleHours / BOT_MAX_IDLE_HOURS)
          : 0,
      observed: features.maxIdleHours,
      threshold: BOT_MAX_IDLE_HOURS,
      note: `The wallet trades around the clock with no long silent stretch (longest idle run ${features.maxIdleHours.toFixed(0)} hours against a threshold of ${BOT_MAX_IDLE_HOURS} hours).`,
      humanNote: `The wallet leaves a long stretch of the day without trades (longest idle run ${features.maxIdleHours.toFixed(0)} hours against a threshold of ${BOT_MAX_IDLE_HOURS} hours).`,
    },
    {
      kind: "gas-price-regularity",
      weight: 2,
      unit: "coefficient of variation",
      measured: true,
      fires: features.gasPriceCv < BOT_GAS_PRICE_CV,
      severity:
        BOT_GAS_PRICE_CV <= 0 ? 0 : clamp01(1 - features.gasPriceCv / BOT_GAS_PRICE_CV),
      observed: features.gasPriceCv,
      threshold: BOT_GAS_PRICE_CV,
      note: `Gas price barely moves across trades (variation ${features.gasPriceCv.toFixed(2)} against a threshold of ${BOT_GAS_PRICE_CV}), the sign of one fixed gas policy.`,
      humanNote: `Gas price moves from trade to trade the way a person's wallet would (variation ${features.gasPriceCv.toFixed(2)} against a threshold of ${BOT_GAS_PRICE_CV}).`,
    },
    {
      kind: "method-repetition",
      weight: 2,
      unit: "share of trades",
      measured: features.methodDiversity !== null,
      fires:
        features.methodDiversity !== null &&
        features.methodDiversity > BOT_METHOD_CONCENTRATION,
      severity:
        features.methodDiversity === null
          ? 0
          : clamp01(
              (features.methodDiversity - BOT_METHOD_CONCENTRATION) /
                (1 - BOT_METHOD_CONCENTRATION),
            ),
      observed: features.methodDiversity ?? 0,
      threshold: BOT_METHOD_CONCENTRATION,
      note:
        features.methodDiversity === null
          ? "The methods the wallet called could not be compared, because too few of them were named."
          : `One contract method accounts for ${(features.methodDiversity * 100).toFixed(0)}% of the trades, the shape of a single program.`,
      humanNote:
        features.methodDiversity === null
          ? "The methods the wallet called could not be compared, because too few of them were named."
          : `No single contract method dominates the trades (the busiest one is ${(features.methodDiversity * 100).toFixed(0)}% of them).`,
    },
    {
      kind: "trade-rate",
      weight: 2,
      unit: "trades per day",
      measured: true,
      fires: features.tradesPerDay > BOT_TRADES_PER_DAY,
      severity: tradeRateSeverity,
      observed: features.tradesPerDay,
      threshold: BOT_TRADES_PER_DAY,
      note: `The wallet trades ${features.tradesPerDay.toFixed(0)} times a day on average over the ${describeSpan(features.sampleSpanSeconds)} the sample covers, past the ${BOT_TRADES_PER_DAY} per day a person rarely reaches.`,
      humanNote: `The wallet trades ${features.tradesPerDay.toFixed(0)} times a day on average over the ${describeSpan(features.sampleSpanSeconds)} the sample covers, within the ${BOT_TRADES_PER_DAY} per day a person reaches.`,
    },
  ];
}

/** How long a sample covered, in words a reader can check. */
function describeSpan(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "sample";
  if (seconds < 3600) return `${Math.round(seconds / 60)} minutes`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)} hours`;
  return `${(seconds / 86400).toFixed(1)} days`;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
