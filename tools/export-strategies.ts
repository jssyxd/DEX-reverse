/**
 * Export high-confidence bot rule hypotheses as candidate strategy inputs.
 *
 * The classifier's RuleHypothesis is a behavioural description with a match
 * rate (for example "Call one contract method for nearly every trade" at
 * 100%). Backtests consume candidates from this JSON instead of retyping
 * thresholds by hand. A verdict is included only when it is labelled bot and
 * its confidence meets the requested bar; wallets with no rule hypothesis are
 * omitted.
 *
 * Usage:
 *   bun run tools/export-strategies.ts --db data/recon/optimism/recon.db \
 *     [--min-confidence 0.8] [--out data/recon/strategies.json]
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Store } from "../src/store/store";
import type { RuleHypothesis } from "../src/domain/types";

export interface StrategyCandidate {
  network: string;
  address: string;
  confidence: number;
  rule: string;
  matchRate: number;
  kind: RuleHypothesis["kind"];
  features: Record<string, number | null>;
}

export interface StrategyGroup {
  rule: string;
  kind: RuleHypothesis["kind"];
  count: number;
  meanMatchRate: number;
  candidates: StrategyCandidate[];
}

export interface StrategyCatalog {
  generatedAt: string;
  minConfidence: number;
  sources: string[];
  candidates: StrategyCandidate[];
  groups: StrategyGroup[];
}

interface VerdictRow {
  network: string;
  address: string;
  classification: string;
  confidence: number;
  features_json: string;
  rule_hypotheses_json: string;
}

export function collectStrategies(
  dbPath: string,
  minConfidence: number,
): { candidates: StrategyCandidate[]; warnings: string[] } {
  const warnings: string[] = [];
  const store = Store.open(dbPath);
  try {
    const rows = store.db
      .query<VerdictRow, [number]>(
        `SELECT network, address, classification, confidence, features_json, rule_hypotheses_json
         FROM verdicts WHERE classification = 'bot' AND confidence >= ?
         ORDER BY confidence DESC, address ASC`,
      )
      .all(minConfidence);
    const candidates: StrategyCandidate[] = [];
    for (const row of rows) {
      let hypotheses: RuleHypothesis[] = [];
      try {
        const parsed = JSON.parse(row.rule_hypotheses_json) as unknown;
        if (Array.isArray(parsed)) hypotheses = parsed as RuleHypothesis[];
      } catch {
        warnings.push(`${row.network}:${row.address}: unreadable rule_hypotheses_json`);
        continue;
      }
      if (hypotheses.length === 0) continue;
      let features: Record<string, number | null> = {};
      try {
        const parsed = JSON.parse(row.features_json) as Record<string, unknown>;
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "number" || value === null) features[key] = value;
        }
      } catch {
        warnings.push(`${row.network}:${row.address}: unreadable features_json`);
      }
      for (const hypothesis of hypotheses) {
        candidates.push({
          network: row.network,
          address: row.address,
          confidence: row.confidence,
          rule: hypothesis.rule,
          matchRate: hypothesis.matchRate,
          kind: hypothesis.kind,
          features,
        });
      }
    }
    return { candidates, warnings };
  } finally {
    store.close();
  }
}

export function groupStrategies(candidates: StrategyCandidate[]): StrategyGroup[] {
  const byRule = new Map<string, StrategyGroup>();
  for (const candidate of candidates) {
    const key = `${candidate.kind}\u0000${candidate.rule}`;
    let group = byRule.get(key);
    if (!group) {
      group = {
        rule: candidate.rule,
        kind: candidate.kind,
        count: 0,
        meanMatchRate: 0,
        candidates: [],
      };
      byRule.set(key, group);
    }
    group.count += 1;
    group.meanMatchRate += candidate.matchRate;
    group.candidates.push(candidate);
  }
  const groups = [...byRule.values()];
  for (const group of groups) {
    group.meanMatchRate /= group.count;
    group.candidates.sort(
      (a, b) => b.confidence - a.confidence || b.matchRate - a.matchRate || a.address.localeCompare(b.address),
    );
  }
  return groups.sort(
    (a, b) =>
      b.count - a.count ||
      b.meanMatchRate - a.meanMatchRate ||
      a.rule.localeCompare(b.rule),
  );
}

interface Args {
  db: string[];
  minConfidence: number;
  out: string | null;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { db: [], minConfidence: 0.8, out: null };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--db") {
      const value = argv[++i];
      if (!value) throw new Error("missing value for --db");
      args.db.push(value);
    } else if (token === "--min-confidence") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        throw new Error("--min-confidence must be a number between 0 and 1");
      }
      args.minConfidence = value;
    } else if (token === "--out") {
      const value = argv[++i];
      if (!value) throw new Error("missing value for --out");
      args.out = value;
    } else if (token === "--help" || token === "-h") {
      process.stdout.write(
        "Usage: bun run tools/export-strategies.ts --db <recon.db> [--db <recon.db> ...] [--min-confidence 0.8] [--out <json>]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${token}`);
    }
  }
  if (args.db.length === 0) throw new Error("at least one --db is required");
  return args;
}

function runCli(): void {
  const args = parseArgs(process.argv.slice(2));
  const candidates: StrategyCandidate[] = [];
  const warnings: string[] = [];
  for (const dbPath of args.db) {
    // Validate the file exists before Store.open creates one by accident.
    readFileSync(dbPath);
    const result = collectStrategies(dbPath, args.minConfidence);
    candidates.push(...result.candidates);
    warnings.push(...result.warnings);
  }
  const catalog: StrategyCatalog = {
    generatedAt: new Date().toISOString(),
    minConfidence: args.minConfidence,
    sources: args.db,
    candidates,
    groups: groupStrategies(candidates),
  };
  const serialized = `${JSON.stringify(catalog, null, 2)}\n`;
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, serialized, "utf8");
    process.stderr.write(`wrote ${catalog.candidates.length} candidate(s) to ${args.out}\n`);
  } else {
    process.stdout.write(serialized);
  }
  for (const warning of warnings) process.stderr.write(`warning: ${warning}\n`);
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("export-strategies.ts") || entry.endsWith("export-strategies.js")) {
  try {
    runCli();
  } catch (error) {
    process.stderr.write(
      `export-strategies: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}
