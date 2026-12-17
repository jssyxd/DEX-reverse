/**
 * Public DEX leaderboard / community address sourcing CLI.
 *
 * Reads local CSV/JSON/JSONL exports (optionally mapped with --config),
 * loads the public source manifest, fetches runnable json-api manifest
 * entries with optional environment-backed headers, merges/dedupes,
 * scores, filters, and writes deterministic tier lists.
 *
 * One summary JSON line goes to stdout on success; errors go to stderr
 * with a non-zero exit code.
 */
import { basename } from "node:path";
import { loadFileSource } from "../src/sourcing/file-adapter";
import { writeSourcingOutputs } from "../src/sourcing/files";
import { fetchHtmlSource } from "../src/sourcing/html-adapter";
import { fetchJsonApiSource } from "../src/sourcing/json-api-adapter";
import {
  loadFileSourceConfig,
  loadManifest,
} from "../src/sourcing/manifest";
import { applyFilters, mergeCandidates, selectTiers, sortMerged } from "../src/sourcing/merge";
import { defaultConfidence, normalizeNetwork } from "../src/sourcing/normalize";
import {
  type CandidateFilter,
  type FileSourceConfig,
  type HtmlSpec,
  type JsonApiSpec,
  type RowError,
  type SourceCandidate,
  type SourceError,
  type SourceManifestEntry,
  type SourceNetwork,
  type SourceSummary,
  type SourcingSummary,
} from "../src/sourcing/types";

export class CliError extends Error {}

export const USAGE = `Usage: bun run tools/leaderboard.ts [options]

Sources:
  --manifest <path>        Load a source manifest (e.g. config/sourcing-sources.json).
                           Runnable json-api and html entries are fetched; manual/file
                           entries are listed in sourcing-report.md and sourcing-summary.json.
  --input <path>           Load a CSV, JSON, or JSONL export (repeatable).
  --config <path>          JSON mapping/metadata for --input files:
                           { sourceId?, sourceUrl?, network?, verified?,
                             confidence?, mapping? }. Omit sourceId when using
                           multiple --input files (basenames become source ids).
  --out <dir>              Write candidates.jsonl, sourcing-summary.json,
                           tier-10.txt, tier-100.txt, tier-1000.txt,
                           tier-2000.txt, and sourcing-report.md.

Filters:
  --network <net[,net]>    Keep only these networks (repeatable; "unknown" allowed).
  --min-score <n>          Minimum score, 0..100.
  --min-pnl-usd <n>        Minimum PnL USD (candidates missing pnlUsd are excluded).
  --min-volume-usd <n>     Minimum volume USD (missing volumeUsd excluded).
  --min-trades <n>         Minimum trade count (missing tradeCount excluded).
  --require-verified       Keep only candidates with verified source evidence.

Other:
  --help, -h               Print this usage and exit 0.

Output:
  One summary JSON line is always printed to stdout. With --out, all files are
  deterministic for a given input (no timestamps, fixed ordering). Header secrets
  for json-api/html manifest sources come only from environment variables named
  in the manifest; neither env names nor values are printed in source errors.
  Per-source candidate/error counts are included in the stdout summary.`;

const VALUE_FLAGS: Record<string, true> = {
  manifest: true,
  input: true,
  config: true,
  out: true,
  network: true,
  "min-score": true,
  "min-pnl-usd": true,
  "min-volume-usd": true,
  "min-trades": true,
};
const SINGLE_VALUE_FLAGS: Record<string, true> = {
  manifest: true,
  config: true,
  out: true,
  "min-score": true,
  "min-pnl-usd": true,
  "min-volume-usd": true,
  "min-trades": true,
};

export interface ParsedArgs {
  help: boolean;
  manifest?: string;
  inputs: string[];
  config?: string;
  out?: string;
  networks: SourceNetwork[];
  minScore?: number;
  minPnlUsd?: number;
  minVolumeUsd?: number;
  minTrades?: number;
  requireVerified: boolean;
}

function parseStrictNumber(raw: string, label: string): number {
  const text = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw new CliError(`${label} must be a number`);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) throw new CliError(`${label} must be a finite number`);
  return value;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    help: false,
    inputs: [],
    networks: [],
    requireVerified: false,
  };
  if (argv.includes("--help") || argv.includes("-h")) {
    args.help = true;
    return args;
  }

  const rawFlags = new Map<string, string>();
  const rawNetworks: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (!token.startsWith("--")) {
      throw new CliError(`unexpected argument: ${token}`);
    }
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (name === "") throw new CliError("empty flag name");

    if (name === "require-verified") {
      if (eq === -1) {
        args.requireVerified = true;
      } else {
        const value = token.slice(eq + 1).trim().toLowerCase();
        if (value === "true" || value === "1") args.requireVerified = true;
        else if (value === "false" || value === "0") args.requireVerified = false;
        else throw new CliError(`--require-verified expects true or false, got "${value}"`);
      }
      continue;
    }

    if (VALUE_FLAGS[name] !== true) throw new CliError(`unknown flag --${name}`);

    let value: string;
    if (eq !== -1) {
      value = token.slice(eq + 1);
    } else {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new CliError(`missing value for --${name}`);
      }
      value = next;
      index += 1;
    }
    if (value.trim() === "") throw new CliError(`missing value for --${name}`);

    if (name === "input") {
      args.inputs.push(value);
      continue;
    }
    if (name === "network") {
      rawNetworks.push(value);
      continue;
    }
    if (SINGLE_VALUE_FLAGS[name] === true && rawFlags.has(name)) {
      throw new CliError(`flag --${name} given more than once`);
    }
    rawFlags.set(name, value);
  }

  const manifest = rawFlags.get("manifest");
  if (manifest !== undefined) args.manifest = manifest;
  const config = rawFlags.get("config");
  if (config !== undefined) args.config = config;
  const out = rawFlags.get("out");
  if (out !== undefined) args.out = out;

  const minScoreRaw = rawFlags.get("min-score");
  if (minScoreRaw !== undefined) {
    const value = parseStrictNumber(minScoreRaw, "--min-score");
    if (value < 0 || value > 100) throw new CliError("--min-score must be between 0 and 100");
    args.minScore = value;
  }
  const minPnlRaw = rawFlags.get("min-pnl-usd");
  if (minPnlRaw !== undefined) {
    args.minPnlUsd = parseStrictNumber(minPnlRaw, "--min-pnl-usd");
  }
  const minVolumeRaw = rawFlags.get("min-volume-usd");
  if (minVolumeRaw !== undefined) {
    const value = parseStrictNumber(minVolumeRaw, "--min-volume-usd");
    if (value < 0) throw new CliError("--min-volume-usd must be >= 0");
    args.minVolumeUsd = value;
  }
  const minTradesRaw = rawFlags.get("min-trades");
  if (minTradesRaw !== undefined) {
    const text = minTradesRaw.trim();
    if (!/^[+-]?\d+$/.test(text)) throw new CliError("--min-trades must be an integer");
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new CliError("--min-trades must be a non-negative integer");
    }
    args.minTrades = value;
  }

  for (const group of rawNetworks) {
    let added = 0;
    for (const piece of group.split(",")) {
      const raw = piece.trim();
      if (raw === "") continue;
      let network: SourceNetwork;
      if (raw.toLowerCase() === "unknown") {
        network = "unknown";
      } else {
        const normalized = normalizeNetwork(raw);
        if (normalized === null) throw new CliError(`unknown network for --network: ${raw}`);
        network = normalized;
      }
      if (!args.networks.includes(network)) args.networks.push(network);
      added += 1;
    }
    if (added === 0) throw new CliError(`--network requires at least one network`);
  }

  return args;
}

export interface CliDeps {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sourceIdFromInput(path: string): string {
  const base = basename(path);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem === "" ? path : stem;
}

function defaultNetworkForConfig(raw: string | undefined): SourceNetwork | "multi" | undefined {
  if (raw === undefined) return undefined;
  if (raw === "multi" || raw === "unknown") return raw;
  return normalizeNetwork(raw) ?? "unknown";
}

function manifestSummary(
  entry: SourceManifestEntry,
  candidateCount: number,
  errorCount: number,
  error?: string,
): SourceSummary {
  const summary: SourceSummary = {
    sourceId: entry.id,
    kind: entry.kind,
    platform: entry.platform,
    network: entry.network,
    verified: entry.verified,
    confidence: entry.confidence ?? defaultConfidence(entry.verified),
    runnable: entry.runnable,
    requiresEnv: [...entry.requiresEnv],
    caveats: entry.caveats,
    candidateCount,
    errorCount,
  };
  if (entry.url !== undefined) summary.url = entry.url;
  if (error !== undefined) summary.error = error;
  return summary;
}

async function run(args: ParsedArgs, deps: CliDeps): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));

  if (args.inputs.length === 0 && args.manifest === undefined) {
    throw new CliError("at least one --input or --manifest is required");
  }
  const config: FileSourceConfig | undefined =
    args.config === undefined ? undefined : loadFileSourceConfig(args.config);
  if (args.inputs.length > 1 && config?.sourceId !== undefined) {
    throw new CliError(
      "--config sourceId cannot be used with multiple --input files; omit sourceId to use file basenames",
    );
  }
  const manifest = args.manifest === undefined ? undefined : loadManifest(args.manifest);

  const candidates: SourceCandidate[] = [];
  const rowErrors: RowError[] = [];
  const sourceErrors: SourceError[] = [];
  const sources: SourceSummary[] = [];

  for (const input of args.inputs) {
    const sourceId = config?.sourceId ?? sourceIdFromInput(input);
    const sourceUrl = config?.sourceUrl ?? input;
    const verified = config?.verified ?? false;
    const confidence = config?.confidence ?? defaultConfidence(verified);
    let result;
    try {
      result = loadFileSource(input, {
        sourceId,
        sourceUrl,
        network: defaultNetworkForConfig(config?.network),
        verified,
        confidence,
        mapping: config?.mapping,
      });
    } catch (error) {
      throw new CliError(`cannot load input ${input}: ${errorMessage(error)}`);
    }
    candidates.push(...result.candidates);
    rowErrors.push(...result.errors);
    const summary: SourceSummary = {
      sourceId,
      kind: "file",
      input,
      url: sourceUrl,
      verified,
      confidence,
      candidateCount: result.candidates.length,
      errorCount: result.errors.length,
    };
    if (config?.network !== undefined) summary.network = config.network;
    sources.push(summary);
  }

  if (manifest !== undefined) {
    for (const entry of manifest.sources) {
      if ((entry.kind === "json-api" || entry.kind === "html") && entry.runnable) {
        try {
          const result =
            entry.kind === "json-api"
              ? await fetchJsonApiSource(
                  {
                    sourceId: entry.id,
                    url: entry.url ?? "",
                    sourceUrl: entry.url,
                    network: entry.network,
                    mapping: entry.mapping,
                    jsonPath: entry.jsonPath,
                    method: entry.method,
                    body: entry.body,
                    headersEnv: entry.headersEnv,
                    timeoutMs: entry.timeoutMs,
                    verified: entry.verified,
                    confidence: entry.confidence,
                  } satisfies JsonApiSpec,
                  { fetch: deps.fetch, env: deps.env ?? process.env },
                )
              : await fetchHtmlSource(
                  {
                    sourceId: entry.id,
                    url: entry.url ?? "",
                    sourceUrl: entry.url,
                    network: entry.network,
                    addressKind: entry.addressKind,
                    addressRegex: entry.addressRegex,
                    headersEnv: entry.headersEnv,
                    timeoutMs: entry.timeoutMs,
                    verified: entry.verified,
                    confidence: entry.confidence,
                  } satisfies HtmlSpec,
                  { fetch: deps.fetch, env: deps.env ?? process.env },
                );
          candidates.push(...result.candidates);
          rowErrors.push(...result.errors);
          sources.push(manifestSummary(entry, result.candidates.length, result.errors.length));
        } catch (error) {
          const message = errorMessage(error);
          sourceErrors.push({ sourceId: entry.id, message });
          sources.push(manifestSummary(entry, 0, 0, message));
        }
      } else {
        sources.push(manifestSummary(entry, 0, 0));
      }
    }
  }

  const merged = mergeCandidates(candidates);
  const filter: CandidateFilter = {
    networks: args.networks.length > 0 ? args.networks : undefined,
    minScore: args.minScore,
    minPnlUsd: args.minPnlUsd,
    minVolumeUsd: args.minVolumeUsd,
    minTrades: args.minTrades,
    requireVerified: args.requireVerified ? true : undefined,
  };
  const selected = sortMerged(applyFilters(merged, filter));
  const tiers = selectTiers(selected);

  const summary: SourcingSummary = {
    version: 1,
    inputs: [...args.inputs],
    manifest: args.manifest ?? null,
    filters: {
      networks: args.networks.length > 0 ? [...args.networks] : null,
      minScore: args.minScore ?? null,
      minPnlUsd: args.minPnlUsd ?? null,
      minVolumeUsd: args.minVolumeUsd ?? null,
      minTrades: args.minTrades ?? null,
      requireVerified: args.requireVerified,
    },
    counts: {
      candidatesFromSources: candidates.length,
      mergedCandidates: merged.length,
      selectedCandidates: selected.length,
      rowErrors: rowErrors.length,
      sourceErrors: sourceErrors.length,
    },
    tiers: {
      "tier-10": tiers["tier-10"].length,
      "tier-100": tiers["tier-100"].length,
      "tier-1000": tiers["tier-1000"].length,
      "tier-2000": tiers["tier-2000"].length,
    },
    sources,
    rowErrors,
    sourceErrors,
  };

  let writtenFiles: string[] | null = null;
  if (args.out !== undefined) {
    try {
      const written = writeSourcingOutputs(args.out, { summary, candidates: selected, tiers });
      writtenFiles = written.files;
    } catch (error) {
      throw new CliError(`cannot write outputs to ${args.out}: ${errorMessage(error)}`);
    }
  }

  const stdoutSummary = {
    ok: true,
    manifest: summary.manifest,
    inputs: summary.inputs,
    counts: summary.counts,
    tiers: summary.tiers,
    sources: summary.sources.map((source) => ({
      sourceId: source.sourceId,
      kind: source.kind,
      candidateCount: source.candidateCount,
      errorCount: source.errorCount,
      ...(source.error === undefined ? {} : { error: source.error }),
    })),
    out: args.out ?? null,
    files: writtenFiles,
  };
  stdout(`${JSON.stringify(stdoutSummary)}\n`);
  return 0;
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  try {
    const args = parseCliArgs(argv);
    if (args.help) {
      const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
      stdout(USAGE.endsWith("\n") ? USAGE : `${USAGE}\n`);
      return 0;
    }
    return await run(args, deps);
  } catch (error) {
    stderr(`leaderboard: ${errorMessage(error)}\n`);
    return 1;
  }
}

if (import.meta.main) {
  void main(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
