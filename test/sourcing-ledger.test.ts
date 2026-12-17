import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LedgerJoinError,
  buildLedgerEvidenceMap,
  evidenceFromLedgerReport,
  joinLedgerEvidence,
  ledgerKey,
  loadLedgerEvidence,
  parseLedgerReports,
  scoreOnchain,
} from "../src/sourcing/ledger-join";
import { applyFilters, mergeCandidates } from "../src/sourcing/merge";
import type { LedgerReport } from "../src/recon/ledger";
import type { MergedCandidate, SourceCandidate } from "../src/sourcing/types";
import { main } from "../tools/leaderboard";

const EVM_A = "0x5b43453fce04b92e190f391a83136bfbecedefd1";
const EVM_A_UPPER = "0x5B43453FCE04B92E190F391A83136BFBECEDEFD1";
const EVM_B = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sourcing-ledger-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeReport(overrides: Partial<LedgerReport> = {}): LedgerReport {
  return {
    network: "eth",
    wallet: EVM_A,
    tradeCount: 42,
    legCount: 80,
    positions: [
      { status: "closed", pnlUsd: 500 },
      { status: "closed", pnlUsd: -100 },
      { status: "closed", pnlUsd: null },
      { status: "open", pnlUsd: null },
    ],
    lots: [],
    openInventory: [],
    realizedPnl: {
      byToken: {},
      total: {
        costBasisUsd: 1000,
        proceedsUsd: 1400,
        pnlUsd: 400,
        pnlPct: 40,
        disposals: 2,
        complete: true,
        pnlUnavailableReasons: [],
      },
      disposals: [],
      unpricedOutflows: [],
      unmatchedOutflows: [],
    },
    unmatchedOutflows: [],
    unpricedOutflows: [],
    skippedLegs: [],
    nonTradeTrades: [],
    sessionSummaries: [],
    periodBalances: [],
    asOf: null,
    ...overrides,
  } as LedgerReport;
}

function makeCandidate(address: string, pnlUsd = 100000): SourceCandidate {
  return {
    network: "eth",
    address,
    sourceId: "board",
    sourceUrl: "https://board.example.test",
    observedAt: null,
    raw: { address },
    confidence: 0.7,
    verified: true,
    pnlUsd,
    evidence: {
      sourceId: "board",
      sourceUrl: "https://board.example.test",
      verified: true,
      confidence: 0.7,
      observedAt: null,
    },
  };
}

describe("ledger join", () => {
  test("parses JSONL reports and skips records missing network/wallet", () => {
    const content = [
      JSON.stringify(makeReport()),
      JSON.stringify({ network: "eth", wallet: null }),
      "",
    ].join("\n");
    const parsed = parseLedgerReports(content);
    expect(parsed.reports).toHaveLength(1);
    expect(parsed.skipped).toBe(1);
  });

  test("rejects malformed JSON lines with line number", () => {
    expect(() => parseLedgerReports('{"network":"eth"}\n{not-json')).toThrow(LedgerJoinError);
    expect(() => parseLedgerReports('{"network":"eth"}\n{not-json')).toThrow(/line 2/);
  });

  test("parses pretty-printed JSON arrays and single objects", () => {
    const prettyArray = JSON.stringify(
      [makeReport({ wallet: EVM_A }), makeReport({ wallet: EVM_B, tradeCount: 7 })],
      null,
      2,
    );
    const fromArray = parseLedgerReports(prettyArray);
    expect(fromArray.skipped).toBe(0);
    expect(fromArray.reports.map((report) => report.wallet)).toEqual([EVM_A, EVM_B]);
    expect(fromArray.reports[1]!.tradeCount).toBe(7);

    const prettyObject = JSON.stringify(
      makeReport({ wallet: EVM_B, tradeCount: 3 }),
      null,
      2,
    );
    const fromObject = parseLedgerReports(prettyObject);
    expect(fromObject.skipped).toBe(0);
    expect(fromObject.reports).toHaveLength(1);
    expect(fromObject.reports[0]).toMatchObject({ wallet: EVM_B, tradeCount: 3 });
  });

  test("derives on-chain evidence and win rate only from closed priced positions", () => {
    const evidence = evidenceFromLedgerReport(makeReport(), "onchain");
    expect(evidence).not.toBeNull();
    expect(evidence!.realizedPnlUsd).toBe(400);
    expect(evidence!.realizedPnlComplete).toBe(true);
    expect(evidence!.trades).toBe(42);
    expect(evidence!.positions).toBe(4);
    expect(evidence!.closedPositions).toBe(3);
    expect(evidence!.openPositions).toBe(1);
    expect(evidence!.winRate).toBe(0.5);
    expect(evidence!.score).toBe(
      scoreOnchain({
        realizedPnlUsd: 400,
        realizedPnlComplete: true,
        trades: 42,
        positions: 4,
        closedPositions: 3,
        openPositions: 1,
        winRate: 0.5,
        unmatchedOutflows: 0,
        unpricedOutflows: 0,
      }),
    );
  });

  test("joins by canonical network/address and combines scores 50/50", () => {
    const merged = mergeCandidates([makeCandidate(EVM_A)]);
    const original = merged[0]!;
    const evidence = buildLedgerEvidenceMap([makeReport()], "onchain");
    const joined = joinLedgerEvidence(merged, evidence);
    expect(joined.matched).toBe(1);
    const candidate = joined.candidates[0]!;
    expect(candidate.claimedScore).toBe(original.score);
    expect(candidate.onchain?.realizedPnlUsd).toBe(400);
    expect(candidate.score).toBe(
      Math.round(((original.score + candidate.onchain!.score) / 2) * 1e6) / 1e6,
    );
    // Re-joining is idempotent: claimedScore is preserved.
    const again = joinLedgerEvidence(joined.candidates, evidence);
    expect(again.candidates[0]!.score).toBe(candidate.score);
  });

  test("matches EVM addresses case-insensitively and leaves unmatched candidates unchanged", () => {
    const merged = mergeCandidates([
      makeCandidate(EVM_A),
      makeCandidate(EVM_B),
    ]);
    const evidence = new Map([
      [
        ledgerKey("eth", EVM_A_UPPER),
        {
          sourceId: "onchain",
          realizedPnlUsd: 400,
          realizedPnlComplete: true,
          trades: 42,
          positions: 4,
          closedPositions: 3,
          openPositions: 1,
          winRate: 0.5,
          unmatchedOutflows: 0,
          unpricedOutflows: 0,
          score: 50,
        },
      ],
    ]);
    const joined = joinLedgerEvidence(merged, evidence);
    expect(joined.matched).toBe(1);
    const b = joined.candidates.find((candidate) => candidate.address === EVM_B);
    expect(b?.onchain).toBeUndefined();
    expect(b?.score).toBe(merged.find((candidate) => candidate.address === EVM_B)!.score);
  });

  test("filters candidates by joined ledger evidence", () => {
    const merged = mergeCandidates([
      makeCandidate(EVM_A, 100000),
      makeCandidate(EVM_B, 200000),
    ]);
    const evidence = buildLedgerEvidenceMap([makeReport()], "onchain");
    const joined = joinLedgerEvidence(merged, evidence).candidates;
    expect(applyFilters(joined, { requireOnchain: true }).map((c) => c.address)).toEqual([EVM_A]);
    expect(applyFilters(joined, { minOnchainTrades: 40 }).map((c) => c.address)).toEqual([EVM_A]);
    expect(applyFilters(joined, { minOnchainPnlUsd: 500 })).toEqual([]);
  });

  test("CLI --ledger joins evidence and --require-onchain filters", async () => {
    const dir = makeTempDir();
    const input = join(dir, "board.csv");
    writeFileSync(
      input,
      "address,network,pnlUsd\n" + `${EVM_A},eth,100000\n` + `${EVM_B},eth,200000\n`,
    );
    const ledger = join(dir, "ledger.jsonl");
    writeFileSync(ledger, `${JSON.stringify(makeReport())}\n`);
    const out = join(dir, "out");
    let stdout = "";
    let stderr = "";
    const code = await main(
      [
        "--input",
        input,
        "--ledger",
        ledger,
        "--require-onchain",
        "--out",
        out,
      ],
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      },
    );
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const summary = JSON.parse(stdout.trim());
    expect(summary.ledger).toMatchObject({ wallets: 1, matched: 1, skipped: 0 });
    expect(summary.counts.selectedCandidates).toBe(1);
    const candidate = JSON.parse(
      readFileSync(join(out, "candidates.jsonl"), "utf8").trim(),
    ) as MergedCandidate;
    expect(candidate.address).toBe(EVM_A);
    expect(candidate.onchain?.trades).toBe(42);
    const report = readFileSync(join(out, "sourcing-report.md"), "utf8");
    expect(report).toContain(`Ledger: \`${ledger}\``);
    expect(report).toContain("require-onchain: yes");
  });

  test("loadLedgerEvidence reads a file into keyed evidence", () => {
    const dir = makeTempDir();
    const path = join(dir, "ledger.jsonl");
    writeFileSync(path, `${JSON.stringify(makeReport())}\n`);
    const loaded = loadLedgerEvidence(path);
    expect(loaded.wallets).toBe(1);
    expect(loaded.skipped).toBe(0);
    expect(loaded.evidence.get(ledgerKey("eth", EVM_A))?.trades).toBe(42);
  });
});
