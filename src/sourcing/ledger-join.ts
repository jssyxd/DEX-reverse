/**
 * Join verified on-chain ledger reports onto sourcing candidates.
 *
 * Claimed leaderboard/social metrics are untrusted metadata. Ledger reports
 * are facts built from recon trade records, so they get their own score and
 * are combined 50/50 with the source-only score when present. Candidates
 * without ledger evidence keep their original score unchanged.
 */
import { readFileSync } from "node:fs";
import type { LedgerReport } from "../recon/ledger";
import { isRecord } from "./guards";
import type {
  MergedCandidate,
  OnchainLedgerEvidence,
} from "./types";

export class LedgerJoinError extends Error {}

export const ONCHAIN_SCORE_FORMULA =
  "onchainScore = 40*M(pnlUsd/1_000_000) + 25*M(winRate) + 20*clamp01(trades/500) + 15*(realizedPnlComplete?1:0), where M(x)=0.5 when x is null else clamp01(x); score=(claimedScore+onchainScore)/2 when ledger evidence is joined.";

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export interface LedgerParseResult {
  reports: LedgerReport[];
  /** JSON lines that were valid objects but lacked a usable network/wallet. */
  skipped: number;
}

/** Parse one ledger report or a JSONL/JSON-array file of reports. */
export function parseLedgerReports(content: string): LedgerParseResult {
  const trimmed = content.trim();
  if (trimmed === "") return { reports: [], skipped: 0 };
  let rawItems: unknown[];
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 1) {
    try {
      const parsed: unknown = JSON.parse(lines[0]!);
      rawItems = Array.isArray(parsed) ? parsed : [parsed];
    } catch (error) {
      throw new LedgerJoinError(
        `invalid ledger JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    rawItems = [];
    for (let index = 0; index < lines.length; index++) {
      try {
        rawItems.push(JSON.parse(lines[index]!));
      } catch (error) {
        throw new LedgerJoinError(
          `invalid ledger JSON on line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  const reports: LedgerReport[] = [];
  let skipped = 0;
  for (const item of rawItems) {
    if (!isRecord(item)) throw new LedgerJoinError("ledger report must be a JSON object");
    const network = typeof item.network === "string" && item.network !== "" ? item.network : null;
    const wallet = typeof item.wallet === "string" && item.wallet !== "" ? item.wallet : null;
    if (network === null || wallet === null) {
      skipped += 1;
      continue;
    }
    reports.push(item as unknown as LedgerReport);
  }
  return { reports, skipped };
}

export function ledgerKey(network: string, wallet: string): string {
  return `${network.toLowerCase()}:${network.toLowerCase() === "solana" ? wallet : wallet.toLowerCase()}`;
}

/** Derive unscored on-chain evidence from one parsed ledger report. */
export function evidenceFromLedgerReport(
  report: LedgerReport,
  sourceId: string,
): OnchainLedgerEvidence | null {
  if (report.network === null || report.network === undefined) return null;
  if (report.wallet === null || report.wallet === undefined || report.wallet === "") return null;
  const positions = Array.isArray(report.positions) ? report.positions : [];
  const closed = positions.filter((position) => position.status === "closed");
  const pricedClosed = closed.filter((position) => finiteNumber(position.pnlUsd) !== null);
  const wins = pricedClosed.filter((position) => (position.pnlUsd as number) > 0).length;
  const realized = report.realizedPnl?.total;
  const pnlUsd = finiteNumber(realized?.pnlUsd);
  const trades = Number.isFinite(report.tradeCount) && report.tradeCount >= 0 ? report.tradeCount : 0;
  const base: Omit<OnchainLedgerEvidence, "score"> = {
    sourceId,
    realizedPnlUsd: pnlUsd,
    realizedPnlComplete: realized?.complete === true,
    trades,
    positions: positions.length,
    closedPositions: closed.length,
    openPositions: positions.length - closed.length,
    winRate: pricedClosed.length > 0 ? wins / pricedClosed.length : null,
    unmatchedOutflows: Array.isArray(report.unmatchedOutflows) ? report.unmatchedOutflows.length : 0,
    unpricedOutflows: Array.isArray(report.unpricedOutflows) ? report.unpricedOutflows.length : 0,
  };
  return { ...base, score: scoreOnchain(base) };
}

export function scoreOnchain(
  input: Omit<OnchainLedgerEvidence, "score" | "sourceId">,
): number {
  const pnl = 40 * (input.realizedPnlUsd === null ? 0.5 : clamp01(input.realizedPnlUsd / 1_000_000));
  const win = 25 * (input.winRate === null ? 0.5 : clamp01(input.winRate));
  const trades = 20 * clamp01(input.trades / 500);
  const complete = input.realizedPnlComplete ? 15 : 0;
  return Math.round((pnl + win + trades + complete) * 1e6) / 1e6;
}

export function buildLedgerEvidenceMap(
  reports: readonly LedgerReport[],
  sourceId: string,
): Map<string, OnchainLedgerEvidence> {
  const map = new Map<string, OnchainLedgerEvidence>();
  for (const report of reports) {
    const evidence = evidenceFromLedgerReport(report, sourceId);
    if (evidence === null) continue;
    map.set(ledgerKey(report.network!, report.wallet!), evidence);
  }
  return map;
}

/** Read a ledger.jsonl (or JSON report array) into evidence keyed by network:address. */
export function loadLedgerEvidence(
  path: string,
  sourceId = "onchain-ledger",
): { evidence: Map<string, OnchainLedgerEvidence>; wallets: number; skipped: number } {
  const parsed = parseLedgerReports(readFileSync(path, "utf8"));
  const evidence = buildLedgerEvidenceMap(parsed.reports, sourceId);
  return { evidence, wallets: parsed.reports.length, skipped: parsed.skipped };
}

export interface LedgerJoinResult {
  candidates: MergedCandidate[];
  matched: number;
}

/** Attach ledger evidence and combine scores; unmatched candidates are unchanged. */
export function joinLedgerEvidence(
  candidates: readonly MergedCandidate[],
  evidence: ReadonlyMap<string, OnchainLedgerEvidence>,
): LedgerJoinResult {
  let matched = 0;
  const joined = candidates.map((candidate) => {
    const onchain = evidence.get(ledgerKey(candidate.network, candidate.address));
    if (onchain === undefined) return candidate;
    matched += 1;
    const claimed = candidate.claimedScore ?? candidate.score;
    const combined = Math.round(((claimed + onchain.score) / 2) * 1e6) / 1e6;
    return {
      ...candidate,
      claimedScore: claimed,
      onchain,
      score: combined,
    };
  });
  return { candidates: joined, matched };
}
