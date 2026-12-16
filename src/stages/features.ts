/**
 * Feature extraction from a wallet's trades.
 *
 * Every measurement is a pure function of the trade list, so the same trades
 * always produce the same features. The thresholds live in one place so the
 * feature set and the rules that judge it cannot drift apart.
 */
import type { Features, TradeRecord } from "../domain/types";
import { measurePositionHabit, reconstructPositions } from "../domain/positions";

/** Below this many trades the wallet cannot be told apart from noise. */
export const MIN_TRADES_FOR_VERDICT = 12;

/**
 * How many swaps a wallet needs before the habit is measured over its
 * swaps alone. Below this, the one-sided movements are kept, because a
 * single swap says nothing about a rhythm.
 */
export const MIN_SWAPS_FOR_SWAP_SAMPLE = 3;

/**
 * How many priced trades a wallet needs before its sizes are measured.
 *
 * Below this, the size readings are not taken. A bot trades the tokens
 * that are moving now, which is exactly what the price feed does not
 * cover, so a wallet with no priced trades would otherwise look as though
 * it traded in identical sizes.
 */
export const MIN_PRICED_SAMPLE = 3;

/**
 * How many named methods a wallet needs before its method spread is
 * measured.
 */
export const MIN_METHOD_SAMPLE = 3;

/** A wallet trading more often than this many times a day is not a person. */
export const BOT_TRADES_PER_DAY = 45.3514739229025;

/** Inter-trade gap variation below this reads as machine timing. */
export const BOT_INTERVAL_CV = 1.155945436412283;

/** Trade size variation below this reads as machine sizing. */
export const BOT_SIZE_CV = 0.00037993414547210275;

/** Share of trades repeating the most common size that reads as machine sizing. */
export const BOT_SIZE_CONCENTRATION = 0.7272727272727273;

/** Gas price variation below this reads as a machine reusing one gas policy. */
export const BOT_GAS_PRICE_CV = 0;

/** One method used for nearly every trade reads as one bot program. */
export const BOT_METHOD_CONCENTRATION = 0.9494949494949495;

/** Hour-of-day entropy below this reads as a machine that never sleeps. */
export const BOT_MIN_HOUR_ENTROPY = 0.32642377379345094;

/** Fewer idle hours than this reads as a program that never sleeps. */
export const BOT_MAX_IDLE_HOURS = 23;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  const lower = sorted[middle - 1] ?? 0;
  const upper = sorted[middle] ?? 0;
  return (lower + upper) / 2;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Coefficient of variation. Zero when the values are all equal. */
function coefficientOfVariation(values: number[]): number {
  if (values.length < 2) return 0;
  const average = mean(values);
  if (average === 0) return 0;
  const variance = mean(values.map((value) => (value - average) ** 2));
  return Math.sqrt(variance) / Math.abs(average);
}

/**
 * Shannon entropy of the hour-of-day histogram, normalized so 1 means the
 * wallet trades evenly across all 24 hours and 0 means every trade landed in
 * the same hour.
 */
function hourOfDayEntropy(timestamps: number[]): number {
  if (timestamps.length === 0) return 0;
  const counts = new Array<number>(24).fill(0);
  for (const timestamp of timestamps) {
    const hour = new Date(timestamp * 1000).getUTCHours();
    counts[hour] = (counts[hour] ?? 0) + 1;
  }
  let entropy = 0;
  for (const count of counts) {
    if (count === 0) continue;
    const probability = count / timestamps.length;
    entropy -= probability * Math.log(probability);
  }
  return entropy / Math.log(24);
}

/**
 * Longest circular run of UTC hours with no trade, from 0 to 23.
 *
 * Zero when every hour is active or there are no trades at all. A wallet
 * that trades in one hour only leaves the other 23 silent, so the long way
 * round the clock is counted rather than the gap between the first and
 * last hour of the day.
 */
export function computeMaxIdleHours(timestamps: number[]): number {
  if (timestamps.length === 0) return 0;
  const active = new Array<boolean>(24).fill(false);
  for (const timestamp of timestamps) {
    active[new Date(timestamp * 1000).getUTCHours()] = true;
  }
  if (active.every(Boolean)) return 0;
  let longest = 0;
  for (let start = 0; start < 24; start++) {
    if (active[start]) continue;
    let run = 0;
    while (run < 24 && !active[(start + run) % 24]) run++;
    if (run > longest) longest = run;
  }
  return longest;
}

/**
 * Share of trades that repeat the most common trade size. A program
 * trading a fixed amount every time produces a share near one.
 */
function sizeConcentration(volumes: number[]): number {
  if (volumes.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const volume of volumes) {
    const key = volume.toFixed(2);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Math.max(...counts.values()) / volumes.length;
}

/**
 * Measure a wallet's trading habit.
 *
 * The measurement runs over the wallet's swaps, the transactions where it
 * both sent and received a token. A one-sided movement is a transfer, not
 * a trade, and mixing transfers into the gaps between trades would make
 * the rhythm of the wallet unreadable.
 */
export function computeFeatures(trades: TradeRecord[]): Features {
  const swaps = trades.filter((trade) => trade.pairing === "paired");
  const sample = swaps.length >= MIN_SWAPS_FOR_SWAP_SAMPLE ? swaps : trades;
  const sorted = [...sample].sort(
    (a, b) => a.blockTimestamp - b.blockTimestamp || a.txHash.localeCompare(b.txHash),
  );

  const intervals: number[] = [];
  for (let index = 1; index < sorted.length; index++) {
    const current = sorted[index];
    const previous = sorted[index - 1];
    if (!current || !previous) continue;
    const gap = (current.blockTimestamp - previous.blockTimestamp) * 1000;
    if (gap >= 0) intervals.push(gap);
  }

  const volumes = sorted
    .map((trade) => trade.volumeUsd)
    .filter((value): value is number => value !== null && value > 0);

  const gasPrices = sorted
    .map((trade) => trade.gasPrice)
    .filter((value): value is bigint => value !== null)
    .map((value) => Number(value));

  const activeDays = new Set(
    sorted.map((trade) => Math.floor(trade.blockTimestamp / 86400)),
  ).size;

  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const spanSeconds =
    first && last ? Math.max(1, last.blockTimestamp - first.blockTimestamp) : 1;
  const tradesPerDay = (sorted.length / spanSeconds) * 86400;

  // The method of a trade is known only when the explorer could name it.
  // A trade whose method is unknown is left out, because a wallet whose
  // methods are all unknown would look perfectly uniform.
  const knownMethods = sorted
    .map((trade) => trade.method)
    .filter((method): method is string => method !== null);
  const methodCounts = new Map<string, number>();
  for (const method of knownMethods) {
    methodCounts.set(method, (methodCounts.get(method) ?? 0) + 1);
  }
  const topMethodCount = Math.max(0, ...methodCounts.values());
  const methodDiversity =
    knownMethods.length >= MIN_METHOD_SAMPLE
      ? topMethodCount / knownMethods.length
      : null;

  const outLegs = sorted.flatMap((trade) =>
    trade.legs.filter((leg) => leg.direction === "out"),
  );
  const inLegs = sorted.flatMap((trade) =>
    trade.legs.filter((leg) => leg.direction === "in"),
  );

  // A trade's side comes from the source that named it. When no source
  // named a side, the legs decide: a wallet that received more value than
  // it sent was buying.
  const buys = sorted.filter((trade) => {
    if (trade.side === "buy") return true;
    if (trade.side === "sell") return false;
    const out = trade.legs.filter((leg) => leg.direction === "out");
    const inb = trade.legs.filter((leg) => leg.direction === "in");
    const outValue = out.reduce((sum, leg) => sum + (leg.usdValue ?? 0), 0);
    const inValue = inb.reduce((sum, leg) => sum + (leg.usdValue ?? 0), 0);
    return inValue > outValue;
  }).length;

  const positionHabit = measurePositionHabit(reconstructPositions(sorted));

  return {
    tradeCount: sorted.length,
    pairedTradeCount: sorted.filter((trade) => trade.pairing === "paired").length,
    activeDays,
    tradesPerDay,
    sampleSpanSeconds: spanSeconds,
    medianIntervalMs: median(intervals),
    intervalCv: coefficientOfVariation(intervals),
    p90IntervalMs: percentile(intervals, 0.9),
    medianTradeUsd: median(volumes),
    sizeCv: volumes.length >= MIN_PRICED_SAMPLE ? coefficientOfVariation(volumes) : null,
    sizeConcentration:
      volumes.length >= MIN_PRICED_SAMPLE ? sizeConcentration(volumes) : null,
    hourOfDayEntropy: hourOfDayEntropy(sorted.map((trade) => trade.blockTimestamp)),
    maxIdleHours: computeMaxIdleHours(sorted.map((trade) => trade.blockTimestamp)),
    distinctTokens: new Set(outLegs.map((leg) => leg.token)).size,
    gasPriceCv: coefficientOfVariation(gasPrices),
    methodDiversity,
    buyRatio: sorted.length === 0 ? 0 : buys / sorted.length,
    totalVolumeUsd: volumes.reduce((sum, value) => sum + value, 0),
    positionCount: positionHabit.positionCount,
    holdingTimeMedianSeconds: positionHabit.holdingTimeMedianSeconds,
    holdingTimeCv: positionHabit.holdingTimeCv,
    addToPositionRatio: positionHabit.addToPositionRatio,
  };
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor(fraction * sorted.length));
  return sorted[index] ?? 0;
}
