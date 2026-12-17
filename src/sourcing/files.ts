/**
 * Deterministic output artifacts for a sourcing run:
 * candidates.jsonl, sourcing-summary.json, tier-*.txt, sourcing-report.md.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCORE_FORMULA } from "./merge";
import { ONCHAIN_SCORE_FORMULA } from "./ledger-join";
import {
  TIER_NAMES,
  type MergedCandidate,
  type SourcingSummary,
  type TierSelection,
} from "./types";

export const CANDIDATES_FILENAME = "candidates.jsonl";
export const SUMMARY_FILENAME = "sourcing-summary.json";
export const REPORT_FILENAME = "sourcing-report.md";

export interface OutputArtifacts {
  summary: SourcingSummary;
  candidates: MergedCandidate[];
  tiers: TierSelection;
}

export function tierFilename(name: (typeof TIER_NAMES)[number]): string {
  return `${name}.txt`;
}

export function renderCandidatesJsonl(candidates: readonly MergedCandidate[]): string {
  if (candidates.length === 0) return "";
  return `${candidates.map((candidate) => JSON.stringify(candidate)).join("\n")}\n`;
}

export function renderSummaryJson(summary: SourcingSummary): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}

/** Tier files hold only canonical `${network}:${address}` lines. */
export function renderTierFile(ids: readonly string[]): string {
  return ids.length === 0 ? "" : `${ids.join("\n")}\n`;
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function fixed(value: number, digits: number): string {
  return value.toFixed(digits);
}

export function renderReportMarkdown(artifacts: OutputArtifacts): string {
  const { summary, candidates, tiers } = artifacts;
  const lines: string[] = [];
  lines.push("# DEX leaderboard sourcing report", "");

  lines.push("## Inputs", "");
  if (summary.inputs.length === 0) {
    lines.push("- none");
  } else {
    for (const input of summary.inputs) lines.push(`- \`${input}\``);
  }
  lines.push("");
  lines.push(`Manifest: ${summary.manifest === null ? "none" : `\`${summary.manifest}\``}`, "");
  lines.push(
    `Ledger: ${summary.ledger === undefined || summary.ledger === null ? "none" : `\`${summary.ledger.path}\` (wallets=${String(summary.ledger.wallets)}, matched=${String(summary.ledger.matched)}, skipped=${String(summary.ledger.skipped)})`}`,
    "",
  );

  lines.push("## Filters", "");
  const filters = summary.filters;
  lines.push(`- networks: ${filters.networks === null ? "any" : filters.networks.join(", ")}`);
  lines.push(`- min-score: ${filters.minScore === null ? "none" : String(filters.minScore)}`);
  lines.push(`- min-pnl-usd: ${filters.minPnlUsd === null ? "none" : String(filters.minPnlUsd)}`);
  lines.push(`- min-volume-usd: ${filters.minVolumeUsd === null ? "none" : String(filters.minVolumeUsd)}`);
  lines.push(`- min-trades: ${filters.minTrades === null ? "none" : String(filters.minTrades)}`);
  lines.push(
    `- min-onchain-pnl-usd: ${filters.minOnchainPnlUsd === undefined || filters.minOnchainPnlUsd === null ? "none" : String(filters.minOnchainPnlUsd)}`,
  );
  lines.push(
    `- min-onchain-trades: ${filters.minOnchainTrades === undefined || filters.minOnchainTrades === null ? "none" : String(filters.minOnchainTrades)}`,
  );
  lines.push(`- require-onchain: ${filters.requireOnchain === true ? "yes" : "no"}`);
  lines.push(`- require-verified: ${filters.requireVerified ? "yes" : "no"}`, "");

  lines.push("## Counts", "");
  lines.push("| Metric | Count |", "| --- | ---: |");
  lines.push(`| Candidates from sources | ${summary.counts.candidatesFromSources} |`);
  lines.push(`| Merged candidates | ${summary.counts.mergedCandidates} |`);
  lines.push(`| Selected candidates | ${summary.counts.selectedCandidates} |`);
  lines.push(`| Row errors | ${summary.counts.rowErrors} |`);
  lines.push(`| Source errors | ${summary.counts.sourceErrors} |`);
  lines.push("");

  lines.push("## Tier sizes", "");
  lines.push("| Tier | Addresses |", "| --- | ---: |");
  for (const name of TIER_NAMES) {
    lines.push(`| \`${tierFilename(name)}\` | ${String(tiers[name].length)} |`);
  }
  lines.push("");

  lines.push("## Sources", "");
  if (summary.sources.length === 0) {
    lines.push("- none");
  } else {
    lines.push(
      "| Source | Kind | Platform / input | Verified | Confidence | Candidates | Errors |",
      "| --- | --- | --- | --- | ---: | ---: | ---: |",
    );
    for (const source of summary.sources) {
      const label = source.platform ?? source.input ?? "";
      const status = source.error === undefined ? "" : ` error: ${source.error}`;
      lines.push(
        `| \`${escapeCell(source.sourceId)}\` | ${source.kind} | ${escapeCell(label)}${escapeCell(status)} | ${source.verified ? "yes" : "no"} | ${fixed(source.confidence, 2)} | ${String(source.candidateCount)} | ${String(source.errorCount)} |`,
      );
    }
  }
  lines.push("");

  const manifestSources = summary.sources.filter((source) => source.caveats !== undefined);
  if (manifestSources.length > 0) {
    lines.push("## Manifest coverage", "");
    lines.push(
      "| Source | Platform | Network | Kind | Runnable | Verified | Requires env | Caveats | URL |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const source of manifestSources) {
      lines.push(
        `| \`${escapeCell(source.sourceId)}\` | ${escapeCell(source.platform ?? "")} | ${escapeCell(source.network ?? "")} | ${source.kind} | ${source.runnable === true ? "yes" : "no"} | ${source.verified ? "yes" : "no"} | ${escapeCell((source.requiresEnv ?? []).join(", "))} | ${escapeCell(source.caveats ?? "")} | ${escapeCell(source.url ?? "")} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Top candidates", "");
  if (candidates.length === 0) {
    lines.push("- none");
  } else {
    const top = candidates.slice(0, 25);
    lines.push(`Showing ${String(top.length)} of ${String(candidates.length)} selected candidates.`, "");
    lines.push(
      "| # | Candidate | Score | Claimed PnL USD | On-chain PnL USD | On-chain trades | ROI % | Volume USD | Win rate | Trades | Rank | Sources |",
      "| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    );
    top.forEach((candidate, index) => {
      lines.push(
        [
          `| ${String(index + 1)}`,
          `\`${escapeCell(candidate.canonicalId)}\``,
          fixed(candidate.score, 2),
          candidate.pnlUsd === undefined ? "-" : fixed(candidate.pnlUsd, 2),
          candidate.onchain === undefined || candidate.onchain.realizedPnlUsd === null
            ? "-"
            : fixed(candidate.onchain.realizedPnlUsd, 2),
          candidate.onchain === undefined ? "-" : String(candidate.onchain.trades),
          candidate.roiPct === undefined ? "-" : fixed(candidate.roiPct, 2),
          candidate.volumeUsd === undefined ? "-" : fixed(candidate.volumeUsd, 2),
          candidate.winRate === undefined ? "-" : `${fixed(candidate.winRate * 100, 2)}%`,
          candidate.tradeCount === undefined ? "-" : String(candidate.tradeCount),
          candidate.rank === undefined ? "-" : String(candidate.rank),
          escapeCell(candidate.sourceIds.join(", ")),
        ].join(" | ") + " |",
      );
    });
  }
  lines.push("");

  lines.push("## Row errors", "");
  if (summary.rowErrors.length === 0) {
    lines.push("- none");
  } else {
    for (const error of summary.rowErrors) {
      const field = error.field === undefined ? "" : ` [${error.field}]`;
      const page = error.page === undefined ? "" : `page ${String(error.page)} `;
      lines.push(
        `- \`${escapeCell(error.sourceId)}\` ${page}row ${String(error.row)}${field}: ${escapeCell(error.message)}`,
      );
    }
  }
  lines.push("");

  lines.push("## Source errors", "");
  if (summary.sourceErrors.length === 0) {
    lines.push("- none");
  } else {
    for (const error of summary.sourceErrors) {
      lines.push(`- \`${escapeCell(error.sourceId)}\`: ${escapeCell(error.message)}`);
    }
  }
  lines.push("");

  lines.push("## Scoring", "");
  lines.push(SCORE_FORMULA, "");
  lines.push(ONCHAIN_SCORE_FORMULA, "");
  lines.push(
    "- Deduplication key: `(network, address)`.",
    "- Metrics are combined per field (max for PnL/ROI/volume/win-rate/trades, min for rank); they are never summed across incompatible sources.",
    "- Tie-break for output order and tiers: score desc, network asc, address asc (ASCII).",
    "- Tier files contain only canonical `${network}:${address}` lines.",
    "",
  );

  return lines.join("\n");
}

export interface WrittenOutputs {
  outDir: string;
  files: string[];
}

/** Write all artifacts under `outDir` with deterministic bytes. */
export function writeSourcingOutputs(outDir: string, artifacts: OutputArtifacts): WrittenOutputs {
  mkdirSync(outDir, { recursive: true });
  const files: string[] = [];
  const write = (name: string, content: string): void => {
    writeFileSync(join(outDir, name), content, "utf8");
    files.push(name);
  };
  write(CANDIDATES_FILENAME, renderCandidatesJsonl(artifacts.candidates));
  write(SUMMARY_FILENAME, renderSummaryJson(artifacts.summary));
  for (const name of TIER_NAMES) {
    write(tierFilename(name), renderTierFile(artifacts.tiers[name]));
  }
  write(REPORT_FILENAME, renderReportMarkdown(artifacts));
  return { outDir, files };
}
