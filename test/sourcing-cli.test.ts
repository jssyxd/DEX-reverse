import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError, main, parseCliArgs, type CliDeps } from "../tools/leaderboard";
import { loadManifest } from "../src/sourcing/manifest";

const REPO_ROOT = join(import.meta.dir, "..");
const SEED_MANIFEST = join(REPO_ROOT, "config", "sourcing-sources.json");
const EVM_A = "0x5b43453fce04b92e190f391a83136bfbecedefd1";
const EVM_A_UPPER = "0x5B43453FCE04B92E190F391A83136BFBECEDEFD1";
const EVM_B = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const SOL_A = "So11111111111111111111111111111111111111112";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sourcing-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface StdoutSummary {
  ok: boolean;
  manifest: string | null;
  inputs: string[];
  counts: {
    candidatesFromSources: number;
    mergedCandidates: number;
    selectedCandidates: number;
    rowErrors: number;
    sourceErrors: number;
  };
  tiers: Record<string, number>;
  out: string | null;
  files: string[] | null;
  sources?: Array<{
    sourceId: string;
    kind: string;
    candidateCount: number;
    errorCount: number;
    error?: string;
  }>;
}

interface SummarySource {
  sourceId: string;
  kind: string;
  runnable?: boolean;
  candidateCount: number;
  errorCount: number;
}

interface ParsedSummary {
  version: number;
  inputs: string[];
  manifest: string | null;
  filters: Record<string, unknown>;
  sources: SummarySource[];
  rowErrors: Array<{ row: number; sourceId: string; field?: string }>;
  sourceErrors: Array<{ sourceId: string; message: string }>;
}

interface ParsedCandidate {
  canonicalId: string;
  sourceIds: string[];
  sourceCount: number;
  pnlUsd?: number;
  volumeUsd?: number;
  tradeCount?: number;
  rank?: number;
  winRate?: number;
  label?: string;
  confidence: number;
  verified: boolean;
  score: number;
}

async function runCli(
  args: string[],
  deps: Omit<CliDeps, "stdout" | "stderr"> = {},
): Promise<RunResult> {
  let stdout = "";
  let stderr = "";
  const code = await main(args, {
    ...deps,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

function stdoutSummary(stdout: string): StdoutSummary {
  const lines = stdout.trim().split("\n");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as StdoutSummary;
}

describe("leaderboard CLI arguments", () => {
  test("--help prints usage and exits 0", async () => {
    const result = await runCli(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: bun run tools/leaderboard.ts");
    expect(result.stdout).toContain("--manifest");
    expect(result.stdout).toContain("--input");
    expect(result.stdout).toContain("--min-score");
    expect(result.stdout).toContain("--require-verified");
    expect(result.stdout.endsWith("\n")).toBe(true);
  });

  test("parses repeated inputs/networks and validates flag values", () => {
    const parsed = parseCliArgs([
      "--input",
      "a.csv",
      "--input=b.json",
      "--network",
      "eth,polygon",
      "--network=solana",
      "--min-score",
      "10",
      "--min-pnl-usd",
      "-100",
      "--min-volume-usd",
      "0",
      "--min-trades",
      "3",
      "--require-verified",
      "--out",
      "out",
    ]);
    expect(parsed.inputs).toEqual(["a.csv", "b.json"]);
    expect(parsed.networks).toEqual(["eth", "polygon_pos", "solana"]);
    expect(parsed.minScore).toBe(10);
    expect(parsed.minPnlUsd).toBe(-100);
    expect(parsed.minVolumeUsd).toBe(0);
    expect(parsed.minTrades).toBe(3);
    expect(parsed.requireVerified).toBe(true);
    expect(parsed.out).toBe("out");

    const cached = parseCliArgs([
      "--input",
      "a.csv",
      "--cache-dir",
      "cache",
      "--cache-ttl-seconds",
      "120",
    ]);
    expect(cached.cacheDir).toBe("cache");
    expect(cached.cacheTtlSeconds).toBe(120);
    expect(parseCliArgs(["--input", "a.csv"]).cacheTtlSeconds).toBe(3600);

    expect(() => parseCliArgs(["--unknown"])).toThrow(CliError);
    expect(() => parseCliArgs(["--cache-ttl-seconds", "10"])).toThrow(
      /requires --cache-dir/,
    );
    expect(() =>
      parseCliArgs(["--cache-dir", "cache", "--cache-ttl-seconds", "-1"]),
    ).toThrow(/non-negative integer/);
    expect(() => parseCliArgs(["--input"])).toThrow(/missing value/);
    expect(() => parseCliArgs(["--min-score", "101"])).toThrow(/between 0 and 100/);
    expect(() => parseCliArgs(["--min-trades", "1.5"])).toThrow(/integer/);
    expect(() => parseCliArgs(["--network", "fantom"])).toThrow(/unknown network/);
    expect(() => parseCliArgs(["--out", "a", "--out", "b"])).toThrow(/more than once/);
    expect(() => parseCliArgs(["positional"])).toThrow(/unexpected argument/);
  });

  test("returns non-zero with clean errors for missing inputs, manifests, and configs", async () => {
    const dir = makeTempDir();
    const missingInput = join(dir, "missing.csv");
    const missingManifest = join(dir, "missing.json");
    const badConfig = join(dir, "bad-config.json");
    writeFileSync(badConfig, "{bad", "utf8");

    const noArgs = await runCli([]);
    expect(noArgs.code).toBe(1);
    expect(noArgs.stdout).toBe("");
    expect(noArgs.stderr).toContain("at least one --input or --manifest");

    const missingInputRun = await runCli(["--input", missingInput]);
    expect(missingInputRun.code).toBe(1);
    expect(missingInputRun.stderr).toContain(`cannot load input ${missingInput}`);

    const missingManifestRun = await runCli(["--manifest", missingManifest]);
    expect(missingManifestRun.code).toBe(1);
    expect(missingManifestRun.stderr).toContain(`cannot read manifest ${missingManifest}`);

    const badConfigRun = await runCli([
      "--input",
      missingInput,
      "--config",
      badConfig,
    ]);
    expect(badConfigRun.code).toBe(1);
    expect(badConfigRun.stderr).toContain("invalid config JSON");

    const unknownFlagRun = await runCli(["--wat"]);
    expect(unknownFlagRun.code).toBe(1);
    expect(unknownFlagRun.stderr).toContain("unknown flag --wat");
  });
});

describe("leaderboard CLI end-to-end", () => {
  function writeFixtures(dir: string): {
    csvPath: string;
    jsonPath: string;
    configPath: string;
  } {
    const csvPath = join(dir, "a.csv");
    const jsonPath = join(dir, "b.json");
    const configPath = join(dir, "config.json");
    writeFileSync(
      csvPath,
      [
        "wallet,chain,pnl_usd,volume_usd,trades,win_rate,rank,label",
        `${EVM_A_UPPER},ethereum,100000,500000,40,60%,5,alice`,
        `${EVM_B},ethereum,bad,10,1,0.5,2,broken`,
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      jsonPath,
      JSON.stringify([
        {
          wallet: EVM_A_UPPER,
          chain: "ethereum",
          pnl_usd: 250000,
          volume_usd: 900000,
          trades: 100,
          win_rate: 0.55,
          rank: 8,
          label: "bob",
        },
        {
          wallet: SOL_A,
          chain: "solana",
          pnl_usd: 5000,
          volume_usd: 1000,
          trades: 5,
          win_rate: 0.5,
          rank: 1,
          label: "sol",
        },
      ]),
      "utf8",
    );
    writeFileSync(
      configPath,
      JSON.stringify({
        verified: false,
        confidence: 0.6,
        mapping: {
          address: "wallet",
          network: "chain",
          pnlUsd: "pnl_usd",
          volumeUsd: "volume_usd",
          tradeCount: "trades",
          winRate: "win_rate",
          rank: "rank",
          label: "label",
        },
      }),
      "utf8",
    );
    return { csvPath, jsonPath, configPath };
  }

  test("merges inputs, writes all artifacts deterministically, and reports row errors", async () => {
    const dir = makeTempDir();
    const { csvPath, jsonPath, configPath } = writeFixtures(dir);
    const out1 = join(dir, "out1");
    const out2 = join(dir, "out2");
    const args = [
      "--input",
      csvPath,
      "--input",
      jsonPath,
      "--config",
      configPath,
      "--out",
      out1,
    ];

    const first = await runCli(args);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    const stdout = stdoutSummary(first.stdout);
    expect(stdout.ok).toBe(true);
    expect(stdout.out).toBe(out1);
    expect(stdout.counts).toEqual({
      candidatesFromSources: 3,
      mergedCandidates: 2,
      selectedCandidates: 2,
      rowErrors: 1,
      sourceErrors: 0,
    });
    expect(stdout.tiers).toEqual({
      "tier-10": 2,
      "tier-100": 2,
      "tier-1000": 2,
      "tier-2000": 2,
    });
    expect(stdout.files).toEqual([
      "candidates.jsonl",
      "sourcing-summary.json",
      "tier-10.txt",
      "tier-100.txt",
      "tier-1000.txt",
      "tier-2000.txt",
      "sourcing-report.md",
    ]);
    expect(stdout.files).not.toBeNull();
    for (const name of stdout.files ?? []) {
      expect(existsSync(join(out1, name))).toBe(true);
    }

    const lines = readFileSync(join(out1, "candidates.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    const eth = JSON.parse(lines[0]!) as ParsedCandidate;
    const sol = JSON.parse(lines[1]!) as ParsedCandidate;
    expect(eth.canonicalId).toBe(`eth:${EVM_A}`);
    expect(eth.sourceIds).toEqual(["a", "b"]);
    expect(eth.sourceCount).toBe(2);
    expect(eth.pnlUsd).toBe(250000);
    expect(eth.volumeUsd).toBe(900000);
    expect(eth.tradeCount).toBe(100);
    expect(eth.rank).toBe(5);
    expect(eth.winRate).toBe(0.6);
    expect(eth.label).toBe("alice");
    expect(eth.confidence).toBe(0.6);
    expect(eth.verified).toBe(false);
    expect(sol.canonicalId).toBe(`solana:${SOL_A}`);
    expect(sol.sourceIds).toEqual(["b"]);
    expect(eth.score).toBeGreaterThan(sol.score);

    expect(readFileSync(join(out1, "tier-10.txt"), "utf8")).toBe(
      `eth:${EVM_A}\nsolana:${SOL_A}\n`,
    );
    expect(readFileSync(join(out1, "tier-100.txt"), "utf8")).toBe(
      `eth:${EVM_A}\nsolana:${SOL_A}\n`,
    );

    const summary = JSON.parse(
      readFileSync(join(out1, "sourcing-summary.json"), "utf8"),
    ) as ParsedSummary;
    expect(summary.version).toBe(1);
    expect(summary.inputs).toEqual([csvPath, jsonPath]);
    expect(summary.manifest).toBeNull();
    expect(summary.filters).toEqual({
      networks: null,
      minScore: null,
      minPnlUsd: null,
      minVolumeUsd: null,
      minTrades: null,
      minOnchainPnlUsd: null,
      minOnchainTrades: null,
      requireOnchain: false,
      requireVerified: false,
    });
    expect(summary.sources).toHaveLength(2);
    expect(summary.sources.map((source) => source.sourceId)).toEqual(["a", "b"]);
    expect(summary.rowErrors).toHaveLength(1);
    expect(summary.rowErrors[0]).toMatchObject({
      row: 2,
      sourceId: "a",
      field: "pnlUsd",
    });

    const report = readFileSync(join(out1, "sourcing-report.md"), "utf8");
    expect(report).toContain("# DEX leaderboard sourcing report");
    expect(report).toContain("## Sources");
    expect(report).toContain("## Row errors");
    expect(report).toContain("## Scoring");
    expect(report).toContain(`eth:${EVM_A}`);
    expect(report).toContain("pnlUsd is not a valid number");

    const second = await runCli([
      "--input",
      csvPath,
      "--input",
      jsonPath,
      "--config",
      configPath,
      "--out",
      out2,
    ]);
    expect(second.code).toBe(0);
    for (const name of stdout.files ?? []) {
      expect(readFileSync(join(out2, name), "utf8")).toBe(readFileSync(join(out1, name), "utf8"));
    }
  });

  test("applies CLI filters and require-verified to selected candidates and tiers", async () => {
    const dir = makeTempDir();
    const { csvPath, jsonPath, configPath } = writeFixtures(dir);
    const out = join(dir, "filtered");
    const filtered = await runCli([
      "--input",
      csvPath,
      "--input",
      jsonPath,
      "--config",
      configPath,
      "--network",
      "eth",
      "--min-trades",
      "50",
      "--min-pnl-usd",
      "100000",
      "--out",
      out,
    ]);
    expect(filtered.code).toBe(0);
    const filteredSummary = stdoutSummary(filtered.stdout);
    expect(filteredSummary.counts.mergedCandidates).toBe(2);
    expect(filteredSummary.counts.selectedCandidates).toBe(1);
    expect(filteredSummary.tiers["tier-10"]).toBe(1);
    expect(readFileSync(join(out, "tier-10.txt"), "utf8")).toBe(`eth:${EVM_A}\n`);

    const outVerified = join(dir, "verified");
    const verified = await runCli([
      "--input",
      csvPath,
      "--input",
      jsonPath,
      "--config",
      configPath,
      "--require-verified",
      "--out",
      outVerified,
    ]);
    expect(verified.code).toBe(0);
    const verifiedSummary = stdoutSummary(verified.stdout);
    expect(verifiedSummary.counts.selectedCandidates).toBe(0);
    expect(readFileSync(join(outVerified, "tier-10.txt"), "utf8")).toBe("");
    expect(readFileSync(join(outVerified, "candidates.jsonl"), "utf8")).toBe("");
  });

  test("runs mocked json-api manifest sources, records source errors, and never writes secrets", async () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "manifest.json");
    const out = join(dir, "out");
    const okUrl = "https://api.example.test/leaderboard";
    const failUrl = "https://fail.example.test/rows";
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        sources: [
          {
            id: "manual-x",
            platform: "Manual X",
            network: "multi",
            kind: "manual",
            url: "https://example.test/x",
            runnable: false,
            requiresEnv: [],
            fields: ["address"],
            caveats: "Manual list only; verify before use.",
            verified: false,
          },
          {
            id: "api-ok",
            platform: "API OK",
            network: "multi",
            kind: "json-api",
            url: okUrl,
            runnable: true,
            requiresEnv: ["API_TOKEN"],
            headersEnv: { Authorization: "API_TOKEN" },
            jsonPath: "data.rows",
            mapping: { address: "wallet", network: "chain", pnlUsd: "pnl" },
            timeoutMs: 1000,
            fields: ["address", "network", "pnlUsd"],
            caveats: "Test fixture endpoint.",
            verified: true,
            confidence: 0.9,
          },
          {
            id: "api-fail",
            platform: "API Fail",
            network: "multi",
            kind: "json-api",
            url: failUrl,
            runnable: true,
            requiresEnv: [],
            fields: ["address"],
            caveats: "Always fails in this test.",
            verified: false,
          },
        ],
      }),
      "utf8",
    );

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === okUrl) {
        return new Response(
          JSON.stringify({
            data: { rows: [{ wallet: EVM_A_UPPER, chain: "ethereum", pnl: 12345 }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("upstream boom", { status: 502 });
    }) as typeof fetch;

    const result = await runCli(
      ["--manifest", manifestPath, "--out", out],
      { fetch: mockFetch, env: { API_TOKEN: "super-secret-token" } },
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const stdout = stdoutSummary(result.stdout);
    expect(stdout.counts).toEqual({
      candidatesFromSources: 1,
      mergedCandidates: 1,
      selectedCandidates: 1,
      rowErrors: 0,
      sourceErrors: 1,
    });
    expect(calls.map((call) => call.url)).toEqual([okUrl, failUrl]);
    expect((calls[0]!.init?.headers as Record<string, string>).Authorization).toBe(
      "super-secret-token",
    );

    const summary = JSON.parse(
      readFileSync(join(out, "sourcing-summary.json"), "utf8"),
    ) as ParsedSummary;
    expect(summary.sources.map((source) => source.sourceId)).toEqual([
      "manual-x",
      "api-ok",
      "api-fail",
    ]);
    expect(summary.sourceErrors).toHaveLength(1);
    expect(summary.sourceErrors[0]!.sourceId).toBe("api-fail");
    expect(summary.sourceErrors[0]!.message).toContain("HTTP 502");
    expect(summary.sources[0]).toMatchObject({
      sourceId: "manual-x",
      kind: "manual",
      runnable: false,
      candidateCount: 0,
    });
    expect(summary.sources[1]).toMatchObject({
      sourceId: "api-ok",
      candidateCount: 1,
      errorCount: 0,
    });
    expect(summary.sources[2]).toMatchObject({ sourceId: "api-fail", candidateCount: 0 });

    const candidate = JSON.parse(
      readFileSync(join(out, "candidates.jsonl"), "utf8").trim(),
    ) as ParsedCandidate;
    expect(candidate.canonicalId).toBe(`eth:${EVM_A}`);
    expect(candidate.pnlUsd).toBe(12345);
    expect(candidate.verified).toBe(true);
    expect(candidate.confidence).toBe(0.9);
    expect(candidate.sourceIds).toEqual(["api-ok"]);

    const report = readFileSync(join(out, "sourcing-report.md"), "utf8");
    expect(report).toContain("## Manifest coverage");
    expect(report).toContain("Manual X");
    expect(report).toContain("API Fail");
    expect(report).toContain("HTTP 502");

    for (const name of stdout.files ?? []) {
      const content = readFileSync(join(out, name), "utf8");
      expect(content).not.toContain("super-secret-token");
    }
  });

  test("records missing env vars as a source error without calling fetch", async () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "manifest.json");
    const out = join(dir, "out");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        sources: [
          {
            id: "api-ok",
            platform: "API OK",
            network: "multi",
            kind: "json-api",
            url: "https://api.example.test/leaderboard",
            runnable: true,
            requiresEnv: ["API_TOKEN"],
            headersEnv: { Authorization: "API_TOKEN" },
            fields: ["address"],
            caveats: "Test fixture endpoint.",
            verified: true,
          },
        ],
      }),
      "utf8",
    );
    let called = false;
    const mockFetch = (async () => {
      called = true;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;

    const result = await runCli(
      ["--manifest", manifestPath, "--out", out],
      { fetch: mockFetch, env: {} },
    );
    expect(result.code).toBe(0);
    expect(called).toBe(false);
    const stdout = stdoutSummary(result.stdout);
    expect(stdout.counts.candidatesFromSources).toBe(0);
    expect(stdout.counts.sourceErrors).toBe(1);
    const summary = JSON.parse(
      readFileSync(join(out, "sourcing-summary.json"), "utf8"),
    ) as ParsedSummary;
    expect(summary.sourceErrors[0]!.sourceId).toBe("api-ok");
    expect(summary.sourceErrors[0]!.message).toContain("missing environment variable API_TOKEN");
  });

  test("mixed file + json-api + html manifest merges candidates and isolates html failures", async () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "manifest.json");
    const csvPath = join(dir, "export.csv");
    const out = join(dir, "out");
    const jsonUrl = "https://json.example.test/rows";
    const htmlUrl = "https://html.example.test/top";
    const htmlFailUrl = "https://html.example.test/broken";
    writeFileSync(
      csvPath,
      ["wallet,chain,pnl_usd", `${EVM_A},eth,1000`].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        sources: [
          {
            id: "api-json",
            platform: "JSON API",
            network: "eth",
            kind: "json-api",
            url: jsonUrl,
            runnable: true,
            requiresEnv: [],
            jsonPath: "data.rows",
            mapping: { address: "wallet", pnlUsd: "pnl" },
            fields: ["address", "pnlUsd"],
            caveats: "Test fixture JSON API endpoint.",
            verified: true,
          },
          {
            id: "html-ok",
            platform: "HTML OK",
            network: "multi",
            kind: "html",
            url: htmlUrl,
            runnable: true,
            requiresEnv: [],
            addressKind: "auto",
            fields: ["address", "rank"],
            caveats: "Test fixture HTML page with mixed addresses.",
            verified: true,
            confidence: 0.6,
          },
          {
            id: "html-fail",
            platform: "HTML Fail",
            network: "solana",
            kind: "html",
            url: htmlFailUrl,
            runnable: true,
            requiresEnv: [],
            addressKind: "solana",
            fields: ["address"],
            caveats: "Always returns HTTP 503 in this test.",
            verified: false,
          },
        ],
      }),
      "utf8",
    );
    const calls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url === jsonUrl) {
        return new Response(
          JSON.stringify({ data: { rows: [{ wallet: EVM_A_UPPER, pnl: 2000 }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === htmlUrl) {
        return new Response(
          `<html><body><a href="/account/${SOL_A}">sol</a><span>${EVM_B}</span></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      return new Response("upstream unavailable", { status: 503 });
    }) as typeof fetch;

    const result = await runCli(
      ["--input", csvPath, "--manifest", manifestPath, "--out", out],
      { fetch: mockFetch, env: {} },
    );
    expect(result.code).toBe(0);
    expect(calls).toEqual([jsonUrl, htmlUrl, htmlFailUrl]);
    const stdout = stdoutSummary(result.stdout);
    expect(stdout.counts).toEqual({
      candidatesFromSources: 4,
      mergedCandidates: 3,
      selectedCandidates: 3,
      rowErrors: 0,
      sourceErrors: 1,
    });
    const htmlOkSummary = stdout.sources?.find((source) => source.sourceId === "html-ok");
    expect(htmlOkSummary).toMatchObject({
      kind: "html",
      candidateCount: 2,
      errorCount: 0,
    });
    const htmlFailSummary = stdout.sources?.find((source) => source.sourceId === "html-fail");
    expect(htmlFailSummary).toMatchObject({ kind: "html", candidateCount: 0, errorCount: 0 });
    expect(htmlFailSummary?.error).toContain("HTTP 503");

    const lines = readFileSync(join(out, "candidates.jsonl"), "utf8").trim().split("\n");
    const parsed = lines.map((line) => JSON.parse(line)) as Array<{
      canonicalId: string;
      sourceIds: string[];
      pnlUsd?: number;
      confidence: number;
    }>;
    const ethA = parsed.find((candidate) => candidate.canonicalId === `eth:${EVM_A}`)!;
    expect(ethA.sourceIds).toEqual(["api-json", "export"]);
    expect(ethA.pnlUsd).toBe(2000);
    const sol = parsed.find((candidate) => candidate.canonicalId === `solana:${SOL_A}`)!;
    expect(sol.sourceIds).toEqual(["html-ok"]);
    expect(sol.confidence).toBe(0.6);
    const unknownB = parsed.find((candidate) => candidate.canonicalId === `unknown:${EVM_B}`)!;
    expect(unknownB.sourceIds).toEqual(["html-ok"]);

    const summary = JSON.parse(
      readFileSync(join(out, "sourcing-summary.json"), "utf8"),
    ) as ParsedSummary;
    expect(summary.sources.find((source) => source.sourceId === "html-ok")).toMatchObject({
      kind: "html",
      candidateCount: 2,
    });
    expect(summary.sourceErrors).toHaveLength(1);
    expect(summary.sourceErrors[0]).toMatchObject({ sourceId: "html-fail" });
    const report = readFileSync(join(out, "sourcing-report.md"), "utf8");
    expect(report).toContain("HTML OK");
    expect(report).toContain("HTTP 503");
  });

  test("seed manifest validates and mocked seed run isolates per-source fetch errors", async () => {
    const manifest = loadManifest(SEED_MANIFEST);
    expect(manifest.sources.length).toBeGreaterThanOrEqual(10);
    const runnable = manifest.sources.filter((source) => source.runnable);
    expect(runnable.length).toBeGreaterThanOrEqual(10);

    const dir = makeTempDir();
    const out = join(dir, "out");
    const calls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response("network disabled in test", { status: 503 });
    }) as typeof fetch;
    const result = await runCli(
      ["--manifest", SEED_MANIFEST, "--out", out],
      { fetch: mockFetch, env: {} },
    );
    expect(result.code).toBe(0);
    expect(calls).toHaveLength(runnable.length);
    const stdout = stdoutSummary(result.stdout);
    expect(stdout.counts.mergedCandidates).toBe(0);
    expect(stdout.counts.sourceErrors).toBe(runnable.length);
    const summary = JSON.parse(
      readFileSync(join(out, "sourcing-summary.json"), "utf8"),
    ) as ParsedSummary;
    expect(summary.sources.length).toBe(manifest.sources.length);
    expect(summary.manifest).toBe(SEED_MANIFEST);
    const report = readFileSync(join(out, "sourcing-report.md"), "utf8");
    expect(report).toContain("Manifest coverage");
    expect(report).toContain("DexScreener");
    expect(report).toContain("Hyperliquid");
    expect(readFileSync(join(out, "tier-10.txt"), "utf8")).toBe("");
  });

  test("rejects a runnable html manifest entry without url as a clean CLI error", async () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        sources: [
          {
            id: "html-bad",
            platform: "HTML Bad",
            network: "solana",
            kind: "html",
            runnable: true,
            requiresEnv: [],
            addressKind: "solana",
            fields: ["address"],
            caveats: "Missing url on purpose to exercise validation.",
            verified: false,
          },
        ],
      }),
      "utf8",
    );
    const result = await runCli(["--manifest", manifestPath]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("url is required for runnable html");
  });

  test("caches manifest fetches across runs without secrets and refetches after TTL", async () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "manifest.json");
    const cacheDir = join(dir, "cache");
    const out = join(dir, "out");
    const url = "https://api.example.test/leaderboard";
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        sources: [
          {
            id: "api-cache",
            platform: "Cached API",
            network: "eth",
            kind: "json-api",
            url,
            runnable: true,
            requiresEnv: ["CACHE_API_TOKEN"],
            headersEnv: { Authorization: "CACHE_API_TOKEN" },
            jsonPath: "data.rows",
            mapping: { address: "wallet", pnlUsd: "pnl" },
            fields: ["address", "pnlUsd"],
            caveats: "Fixture endpoint used to prove response caching.",
            verified: true,
          },
        ],
      }),
      "utf8",
    );
    let now = 5_000_000;
    const fetchCalls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      fetchCalls.push(String(input));
      return new Response(
        JSON.stringify({ data: { rows: [{ wallet: EVM_A_UPPER, pnl: 42 }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const deps = {
      fetch: mockFetch,
      env: { CACHE_API_TOKEN: "cli-cache-secret" },
      now: () => now,
    };
    const args = [
      "--manifest",
      manifestPath,
      "--cache-dir",
      cacheDir,
      "--cache-ttl-seconds",
      "60",
      "--out",
      out,
    ];
    const first = await runCli(args, deps);
    expect(first.code).toBe(0);
    expect(fetchCalls).toHaveLength(1);
    const firstSummary = stdoutSummary(first.stdout);
    expect(firstSummary.counts.candidatesFromSources).toBe(1);

    const cacheFiles = readdirSync(cacheDir);
    expect(cacheFiles).toHaveLength(1);
    const cacheText = readFileSync(join(cacheDir, cacheFiles[0]!), "utf8");
    expect(cacheText).not.toContain("cli-cache-secret");
    expect(cacheText).not.toContain("Authorization");
    expect(cacheText).not.toContain("CACHE_API_TOKEN");

    const offlineFetch = (async () => {
      throw new Error("network disabled in test");
    }) as unknown as typeof fetch;
    const second = await runCli(args, { ...deps, fetch: offlineFetch });
    expect(second.code).toBe(0);
    expect(stdoutSummary(second.stdout).counts.candidatesFromSources).toBe(1);
    expect(readFileSync(join(out, "candidates.jsonl"), "utf8")).toContain(EVM_A);

    now += 61_000;
    const third = await runCli(args, deps);
    expect(third.code).toBe(0);
    expect(fetchCalls).toHaveLength(2);
  });

  test("wires html table config and pagination from a manifest in mocked runs", async () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "manifest.json");
    const out = join(dir, "out");
    const tableUrl = "https://html.example.test/table";
    const pagedUrl = "https://api.example.test/paged";
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        sources: [
          {
            id: "html-table",
            platform: "HTML Table",
            network: "eth",
            kind: "html",
            url: tableUrl,
            runnable: true,
            requiresEnv: [],
            addressKind: "evm",
            table: { rank: "Rank", address: "Wallet", pnlUsd: "PnL", label: "Name" },
            fields: ["address", "rank", "pnlUsd", "label"],
            caveats: "Fixture SSR table with metric columns.",
            verified: true,
            confidence: 0.7,
          },
          {
            id: "api-paged",
            platform: "Paged API",
            network: "eth",
            kind: "json-api",
            url: pagedUrl,
            runnable: true,
            requiresEnv: [],
            jsonPath: "rows",
            mapping: { address: "wallet", pnlUsd: "pnl" },
            pagination: { pageParam: "page", start: 0, maxPages: 2 },
            fields: ["address", "pnlUsd"],
            caveats: "Fixture paginated JSON endpoint with two pages.",
            verified: true,
          },
        ],
      }),
      "utf8",
    );
    const calls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url === tableUrl) {
        return new Response(
          `<table><tr><th>Rank</th><th>Wallet</th><th>PnL</th><th>Name</th></tr>
           <tr><td>1</td><td>${EVM_A}</td><td>$900</td><td>Alice</td></tr></table>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      const page = new URL(url).searchParams.get("page");
      return new Response(
        JSON.stringify({
          rows: page === "0" ? [{ wallet: EVM_B, pnl: 10 }] : [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await runCli(["--manifest", manifestPath, "--out", out], {
      fetch: mockFetch,
      env: {},
    });
    expect(result.code).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls.filter((url) => url.startsWith(pagedUrl))).toHaveLength(2);
    expect(calls[1]).toContain("page=0");
    const summary = stdoutSummary(result.stdout);
    expect(summary.counts).toEqual({
      candidatesFromSources: 2,
      mergedCandidates: 2,
      selectedCandidates: 2,
      rowErrors: 0,
      sourceErrors: 0,
    });
    const lines = readFileSync(join(out, "candidates.jsonl"), "utf8").trim().split("\n");
    const parsed = lines.map((line) => JSON.parse(line)) as Array<{
      canonicalId: string;
      pnlUsd?: number;
      label?: string;
      rank?: number;
    }>;
    const tableCandidate = parsed.find(
      (candidate) => candidate.canonicalId === `eth:${EVM_A}`,
    )!;
    expect(tableCandidate).toMatchObject({ pnlUsd: 900, label: "Alice", rank: 1 });
  });
});
