/**
 * Dedupe, merge, score, filter, and tier selection.
 *
 * Dedupe key: `(network, address)`. Metrics are never summed: for each
 * field the best observed value wins (max for PnL/ROI/volume/win-rate/
 * trades, min for rank), and every contributing source stays in the
 * evidence list.
 */
import { observedAtEpoch } from "./normalize";
import {
  TIER_LIMITS,
  TIER_NAMES,
  type CandidateEvidence,
  type CandidateFilter,
  type MergedCandidate,
  type ObservedAt,
  type SourceCandidate,
  type TierSelection,
} from "./types";

export const SCORE_WEIGHTS = {
  sources: 15,
  pnlUsd: 25,
  roiPct: 15,
  volumeUsd: 15,
  winRate: 15,
  rank: 15,
} as const;

export const SCORE_NEUTRAL = 0.5;

export const SCORE_FORMULA =
  "score = 5*min(sourceCount,3) + 25*M(pnlUsd/1_000_000) + 15*M(roiPct/200) + 15*M(volumeUsd/10_000_000) + 15*M(winRate) + 15*M(1 - log10(rank)/4), where M(x) = 0.5 when the metric is missing, else clamp01(x); score range 0..100, rounded to 6 decimals.";

const PNL_CAP = 1_000_000;
const ROI_CAP = 200;
const VOLUME_CAP = 10_000_000;
const RANK_LOG_DECADES = 4;

export interface ScoreInput {
  sourceCount: number;
  rank?: number;
  pnlUsd?: number;
  roiPct?: number;
  volumeUsd?: number;
  winRate?: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Deterministic score in 0..100. Missing metrics contribute the neutral
 * midpoint (0.5) of their component instead of zero, so a wallet that only
 * appears on a leaderboard is not treated as if it had zero PnL/volume.
 */
export function scoreCandidate(input: ScoreInput): number {
  const sourceCount = Math.max(0, Math.floor(input.sourceCount));
  const sources = (SCORE_WEIGHTS.sources * Math.min(sourceCount, 3)) / 3;
  const pnl =
    SCORE_WEIGHTS.pnlUsd *
    (input.pnlUsd === undefined ? SCORE_NEUTRAL : clamp01(input.pnlUsd / PNL_CAP));
  const roi =
    SCORE_WEIGHTS.roiPct *
    (input.roiPct === undefined ? SCORE_NEUTRAL : clamp01(input.roiPct / ROI_CAP));
  const volume =
    SCORE_WEIGHTS.volumeUsd *
    (input.volumeUsd === undefined ? SCORE_NEUTRAL : clamp01(input.volumeUsd / VOLUME_CAP));
  const win =
    SCORE_WEIGHTS.winRate *
    (input.winRate === undefined ? SCORE_NEUTRAL : clamp01(input.winRate));
  const rank =
    SCORE_WEIGHTS.rank *
    (input.rank === undefined || input.rank < 1
      ? SCORE_NEUTRAL
      : clamp01(1 - Math.log10(input.rank) / RANK_LOG_DECADES));
  const total = sources + pnl + roi + volume + win + rank;
  return Math.round(total * 1e6) / 1e6;
}

/** Deterministic source priority: verified, confidence, sourceId, URL, recency. */
function comparePriority(a: SourceCandidate, b: SourceCandidate): number {
  if (a.verified !== b.verified) return a.verified ? -1 : 1;
  if (a.confidence !== b.confidence) return b.confidence - a.confidence;
  if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1;
  if (a.sourceUrl !== b.sourceUrl) return a.sourceUrl < b.sourceUrl ? -1 : 1;
  const aEpoch = observedAtEpoch(a.observedAt);
  const bEpoch = observedAtEpoch(b.observedAt);
  if (aEpoch !== bEpoch) {
    if (aEpoch === null) return 1;
    if (bEpoch === null) return -1;
    return bEpoch - aEpoch;
  }
  return 0;
}

/** Output order: score desc, then network asc, then address asc. */
export function compareMerged(a: MergedCandidate, b: MergedCandidate): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.network !== b.network) return a.network < b.network ? -1 : 1;
  if (a.address !== b.address) return a.address < b.address ? -1 : 1;
  return 0;
}

export function sortMerged(candidates: readonly MergedCandidate[]): MergedCandidate[] {
  return [...candidates].sort(compareMerged);
}

function maxDefined(values: Array<number | undefined>): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (value === undefined) continue;
    if (best === undefined || value > best) best = value;
  }
  return best;
}

function minDefined(values: Array<number | undefined>): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (value === undefined) continue;
    if (best === undefined || value < best) best = value;
  }
  return best;
}

function mergeGroup(group: SourceCandidate[]): MergedCandidate {
  const ordered = [...group].sort(comparePriority);
  const first = ordered[0]!;
  const network = first.network;
  const address = first.address;
  const canonicalId = `${network}:${address}`;

  const bySource = new Map<string, SourceCandidate>();
  for (const candidate of ordered) {
    const current = bySource.get(candidate.sourceId);
    if (current === undefined || comparePriority(candidate, current) < 0) {
      bySource.set(candidate.sourceId, candidate);
    }
  }
  const sourceIds = [...bySource.keys()].sort();
  const evidenceList: CandidateEvidence[] = sourceIds.map((id) => {
    const source = bySource.get(id)!;
    return {
      sourceId: source.sourceId,
      sourceUrl: source.sourceUrl,
      verified: source.verified,
      confidence: source.confidence,
      observedAt: source.observedAt,
    };
  });

  let bestObservedAt: ObservedAt = null;
  let bestObservedEpoch: number | null = null;
  let bestObservedSource: SourceCandidate | null = null;
  for (const candidate of ordered) {
    const epoch = observedAtEpoch(candidate.observedAt);
    if (epoch === null) continue;
    if (
      bestObservedEpoch === null ||
      epoch > bestObservedEpoch ||
      (epoch === bestObservedEpoch &&
        bestObservedSource !== null &&
        comparePriority(candidate, bestObservedSource) < 0)
    ) {
      bestObservedEpoch = epoch;
      bestObservedAt = candidate.observedAt;
      bestObservedSource = candidate;
    }
  }

  const labelled = ordered.find((candidate) => candidate.label !== undefined);
  const rank = minDefined(group.map((candidate) => candidate.rank));
  const pnlUsd = maxDefined(group.map((candidate) => candidate.pnlUsd));
  const roiPct = maxDefined(group.map((candidate) => candidate.roiPct));
  const volumeUsd = maxDefined(group.map((candidate) => candidate.volumeUsd));
  const winRate = maxDefined(group.map((candidate) => candidate.winRate));
  const tradeCount = maxDefined(group.map((candidate) => candidate.tradeCount));
  const confidence = Math.max(...group.map((candidate) => candidate.confidence));
  const verified = group.some((candidate) => candidate.verified);
  const score = scoreCandidate({
    sourceCount: sourceIds.length,
    rank,
    pnlUsd,
    roiPct,
    volumeUsd,
    winRate,
  });

  const merged: MergedCandidate = {
    network,
    address,
    canonicalId,
    score,
    sourceIds,
    sourceCount: sourceIds.length,
    sources: evidenceList,
    ...(rank !== undefined ? { rank } : {}),
    ...(pnlUsd !== undefined ? { pnlUsd } : {}),
    ...(roiPct !== undefined ? { roiPct } : {}),
    ...(volumeUsd !== undefined ? { volumeUsd } : {}),
    ...(winRate !== undefined ? { winRate } : {}),
    ...(tradeCount !== undefined ? { tradeCount } : {}),
    ...(labelled?.label !== undefined ? { label: labelled.label } : {}),
    observedAt: bestObservedAt,
    confidence,
    verified,
    raw: sourceIds.map((id) => ({ sourceId: id, raw: bySource.get(id)!.raw })),
  };
  return merged;
}

/** Group by `(network, address)`, merge, score, and sort deterministically. */
export function mergeCandidates(candidates: readonly SourceCandidate[]): MergedCandidate[] {
  const groups = new Map<string, SourceCandidate[]>();
  for (const candidate of candidates) {
    const key = `${candidate.network}:${candidate.address}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [candidate]);
    else group.push(candidate);
  }
  const merged: MergedCandidate[] = [];
  for (const group of groups.values()) merged.push(mergeGroup(group));
  return sortMerged(merged);
}

/**
 * Apply CLI filters. A threshold on an absent metric excludes the
 * candidate (missing is not treated as satisfying a minimum).
 */
export function applyFilters(
  candidates: readonly MergedCandidate[],
  filter: CandidateFilter,
): MergedCandidate[] {
  const networks = filter.networks !== undefined && filter.networks.length > 0 ? filter.networks : null;
  return candidates.filter((candidate) => {
    if (networks !== null && !networks.includes(candidate.network)) return false;
    if (filter.minScore !== undefined && candidate.score < filter.minScore) return false;
    if (
      filter.minPnlUsd !== undefined &&
      (candidate.pnlUsd === undefined || candidate.pnlUsd < filter.minPnlUsd)
    ) {
      return false;
    }
    if (
      filter.minVolumeUsd !== undefined &&
      (candidate.volumeUsd === undefined || candidate.volumeUsd < filter.minVolumeUsd)
    ) {
      return false;
    }
    if (
      filter.minTrades !== undefined &&
      (candidate.tradeCount === undefined || candidate.tradeCount < filter.minTrades)
    ) {
      return false;
    }
    if (
      filter.minOnchainPnlUsd !== undefined &&
      (candidate.onchain === undefined ||
        candidate.onchain.realizedPnlUsd === null ||
        candidate.onchain.realizedPnlUsd < filter.minOnchainPnlUsd)
    ) {
      return false;
    }
    if (
      filter.minOnchainTrades !== undefined &&
      (candidate.onchain === undefined || candidate.onchain.trades < filter.minOnchainTrades)
    ) {
      return false;
    }
    if (filter.requireOnchain === true && candidate.onchain === undefined) return false;
    if (filter.requireVerified === true && !candidate.verified) return false;
    return true;
  });
}

/** Top-N tiers of canonical `${network}:${address}` lines. */
export function selectTiers(candidates: readonly MergedCandidate[]): TierSelection {
  const sorted = sortMerged(candidates);
  const tiers = {} as TierSelection;
  for (const name of TIER_NAMES) {
    tiers[name] = sorted.slice(0, TIER_LIMITS[name]).map((candidate) => candidate.canonicalId);
  }
  return tiers;
}
