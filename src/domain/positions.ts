/**
 * Per-position reconstruction from a wallet's trades.
 *
 * The store keeps trades and legs, not positions. A position is rebuilt per
 * token: legs are sorted by time, the net base-unit quantity accumulates, and
 * a round trip from zero back to zero is one position. Holding time and
 * add-to-position counts come from that reconstruction.
 */
import type { LegRow, TradeRecord } from "../domain/types";

/** One round trip in one token, from zero holdings back to zero. */
export interface Position {
  token: LegRow["token"];
  openedAt: number;
  /** Null when the position is still open at the end of the sample. */
  closedAt: number | null;
  /** Number of in-legs that opened or added to the position. One is a plain entry. */
  adds: number;
  /** Seconds between open and close, null when still open. */
  holdingSeconds: number | null;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
    : (sorted[mid] ?? 0);
}

function coefficientOfVariation(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (mean === 0) return 0;
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

/**
 * Rebuild one position per token round trip.
 *
 * A position opens when a token's net quantity goes from zero to positive and
 * closes when it returns to zero. An in-leg while the position is open and the
 * net quantity grew is an add. Net quantity resets at each close, so an
 * overshoot beyond zero does not leak into the next round trip.
 */
export function reconstructPositions(trades: TradeRecord[]): Position[] {
  const byToken = new Map<string, LegRow[]>();
  for (const trade of trades) {
    for (const leg of trade.legs) {
      const key = leg.token ?? "<native>";
      const list = byToken.get(key) ?? [];
      list.push(leg);
      byToken.set(key, list);
    }
  }

  const positions: Position[] = [];
  for (const legs of byToken.values()) {
    legs.sort((a, b) => a.blockTimestamp - b.blockTimestamp);
    let net = 0n;
    let open: Position | null = null;
    for (const leg of legs) {
      const prevNet = net;
      net += leg.direction === "in" ? leg.amountBaseUnits : -leg.amountBaseUnits;

      if (open === null) {
        if (net > 0n) {
          open = {
            token: leg.token,
            openedAt: leg.blockTimestamp,
            closedAt: null,
            adds: 1,
            holdingSeconds: null,
          };
        }
        continue;
      }

      if (net <= 0n) {
        open.closedAt = leg.blockTimestamp;
        open.holdingSeconds = Math.max(0, leg.blockTimestamp - open.openedAt);
        positions.push(open);
        open = null;
        net = 0n;
      } else if (leg.direction === "in" && net > prevNet) {
        open.adds += 1;
      }
    }
    if (open !== null) positions.push(open);
  }
  return positions;
}

/** Holding-time and add-to-position measurements over a wallet's positions. */
export interface PositionFeatures {
  positionCount: number;
  /** Median holding time in seconds over closed positions. */
  holdingTimeMedianSeconds: number;
  /** Coefficient of variation of holding time. Low means fixed holding periods. */
  holdingTimeCv: number;
  /** Share of positions that added at least once. */
  addToPositionRatio: number;
}

/** Measure the holding habit from the reconstructed positions. */
export function measurePositionHabit(positions: Position[]): PositionFeatures {
  const holdingTimes = positions
    .filter((position) => position.holdingSeconds !== null)
    .map((position) => position.holdingSeconds as number);
  return {
    positionCount: positions.length,
    holdingTimeMedianSeconds: median(holdingTimes),
    holdingTimeCv: coefficientOfVariation(holdingTimes),
    addToPositionRatio:
      positions.length === 0
        ? 0
        : positions.filter((position) => position.adds > 1).length / positions.length,
  };
}
