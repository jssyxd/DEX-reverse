import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectFormat,
  loadFileSource,
  parseCsv,
  parseFileContent,
} from "../src/sourcing/file-adapter";
import { normalizeNetwork } from "../src/sourcing/normalize";
import { renderReportMarkdown } from "../src/sourcing/files";
import type { SourceContext, SourcingSummary } from "../src/sourcing/types";

const EVM_A = "0x5b43453fce04b92e190f391a83136bfbecedefd1";
const EVM_A_UPPER = "0x5B43453FCE04B92E190F391A83136BFBECEDEFD1";
const EVM_B = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const SOL_A = "So11111111111111111111111111111111111111112";
const SOL_B = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function ctx(overrides: Partial<SourceContext> = {}): SourceContext {
  return {
    sourceId: "test-source",
    sourceUrl: "https://example.test/list",
    ...overrides,
  };
}

describe("file adapter CSV", () => {
  test("maps custom columns, parses typed numbers, and normalizes addresses", () => {
    const csv = [
      "Wallet Address,Chain,Rank,Profit USD,ROI,Volume,Trades,Win Rate,Name,Snapshot,Page",
      `${EVM_A_UPPER},ethereum,3,"$1,234.50",12.5%,2.5M,120,62.5%,alice,2026-01-02T03:04:05Z,https://example.test/a`,
      `${SOL_A},solana,1,-500,150,10000,45,0.4,bob,1700000000,`,
    ].join("\n");
    const mapping = {
      address: "Wallet Address",
      network: "Chain",
      rank: "Rank",
      pnlUsd: "Profit USD",
      roiPct: "ROI",
      volumeUsd: "Volume",
      tradeCount: "Trades",
      winRate: "Win Rate",
      label: "Name",
      observedAt: "Snapshot",
      sourceUrl: "Page",
    };
    const result = parseFileContent(csv, "csv", ctx({ mapping }));
    expect(result.errors).toEqual([]);
    expect(result.candidates).toHaveLength(2);

    const first = result.candidates[0]!;
    expect(first.network).toBe("eth");
    expect(first.address).toBe(EVM_A);
    expect(first.sourceId).toBe("test-source");
    expect(first.sourceUrl).toBe("https://example.test/a");
    expect(first.rank).toBe(3);
    expect(first.pnlUsd).toBe(1234.5);
    expect(first.roiPct).toBe(12.5);
    expect(first.volumeUsd).toBe(2_500_000);
    expect(first.tradeCount).toBe(120);
    expect(first.winRate).toBe(0.625);
    expect(first.label).toBe("alice");
    expect(first.observedAt).toBe("2026-01-02T03:04:05.000Z");
    expect(first.verified).toBe(false);
    expect(first.confidence).toBe(0.5);
    expect(first.evidence).toEqual({
      sourceId: "test-source",
      sourceUrl: "https://example.test/a",
      verified: false,
      confidence: 0.5,
      observedAt: "2026-01-02T03:04:05.000Z",
    });
    expect(first.raw).toBeObject();

    const second = result.candidates[1]!;
    expect(second.network).toBe("solana");
    expect(second.address).toBe(SOL_A);
    expect(second.pnlUsd).toBe(-500);
    expect(second.roiPct).toBe(150);
    expect(second.winRate).toBe(0.4);
    expect(second.observedAt).toBe(1700000000);
    expect(second.sourceUrl).toBe("https://example.test/list");
  });

  test("isolates invalid rows and reports per-row errors", () => {
    const csv = [
      "address,network,pnlUsd,rank,tradeCount",
      `${EVM_A},eth,1000,1,10`,
      `not-an-address,eth,1000,2,10`,
      `${EVM_B},eth,abc,3,10`,
      `,eth,1000,4,10`,
      `${EVM_B},eth,1000,0,10`,
      `${EVM_B},eth,1000,5,1.5`,
      `${EVM_B},eth,-200,6,7`,
    ].join("\n");
    const result = parseFileContent(csv, "csv", ctx());
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates[0]!.address).toBe(EVM_A);
    expect(result.candidates[1]!.address).toBe(EVM_B);
    expect(result.candidates[1]!.pnlUsd).toBe(-200);
    expect(result.errors.map((error) => error.row)).toEqual([2, 3, 4, 5, 6]);
    expect(result.errors.map((error) => error.field)).toEqual([
      "address",
      "pnlUsd",
      "address",
      "rank",
      "tradeCount",
    ]);
    expect(result.errors.every((error) => error.sourceId === "test-source")).toBe(true);
    expect(result.errors[0]!.message).toContain("invalid address");
    expect(result.errors[1]!.message).toContain("pnlUsd");
  });

  test("tolerates missing optional columns and uses built-in aliases", () => {
    const csv = ["Wallet,Chain,Volume", `${EVM_A},Polygon,"$12,000"`, `${EVM_B},ETH,`].join("\n");
    const result = parseFileContent(csv, "csv", ctx());
    expect(result.errors).toEqual([]);
    expect(result.candidates).toHaveLength(2);
    const first = result.candidates[0]!;
    expect(first.network).toBe("polygon_pos");
    expect(first.volumeUsd).toBe(12000);
    expect(first.pnlUsd).toBeUndefined();
    expect(first.label).toBeUndefined();
    expect(first.rank).toBeUndefined();
    expect(first.observedAt).toBeNull();
    expect(result.candidates[1]!.volumeUsd).toBeUndefined();
    expect("pnlUsd" in first).toBe(false);
  });

  test("parseCsv handles BOM, quoted commas, escaped quotes, embedded newlines, and CRLF", () => {
    const text = `\ufeffwallet,label,sourceUrl\r\n"${EVM_A}","Alice, ""the"" whale","https://example.test/a,b"\r\n"${EVM_B}","multi\nline","https://example.test/c"\r\n`;
    const parsed = parseCsv(text);
    expect(parsed.headers).toEqual(["wallet", "label", "sourceUrl"]);
    expect(parsed.records).toEqual([
      { wallet: EVM_A, label: `Alice, "the" whale`, sourceUrl: "https://example.test/a,b" },
      { wallet: EVM_B, label: "multi\nline", sourceUrl: "https://example.test/c" },
    ]);
  });

  test("supports percentages, accounting negatives, suffixes, and unix/ISO timestamps", () => {
    const csv = [
      "address,network,winRate,pnlUsd,observedAt,volumeUsd",
      `${EVM_A},eth,55%,"(1,200)",2026-01-02T03:04:05+02:00,1.5K`,
      `${EVM_B},eth,100,12,1700000000,2B`,
    ].join("\n");
    const result = parseFileContent(csv, "csv", ctx());
    expect(result.errors).toEqual([]);
    const first = result.candidates[0]!;
    expect(first.winRate).toBe(0.55);
    expect(first.pnlUsd).toBe(-1200);
    expect(first.observedAt).toBe("2026-01-02T01:04:05.000Z");
    expect(first.volumeUsd).toBe(1500);
    const second = result.candidates[1]!;
    expect(second.winRate).toBe(1);
    expect(second.pnlUsd).toBe(12);
    expect(second.observedAt).toBe(1700000000);
    expect(second.volumeUsd).toBe(2_000_000_000);
  });

  test("maps networks conservatively and rejects format mismatches", () => {
    expect(normalizeNetwork("Ethereum")).toBe("eth");
    expect(normalizeNetwork("Polygon PoS")).toBe("polygon_pos");
    expect(normalizeNetwork("avalanche_c_chain")).toBe("avax");
    expect(normalizeNetwork("fantom")).toBeNull();

    const csv = [
      "address,network,label",
      `${EVM_A},ethereum,a`,
      `${EVM_B},,b`,
      `${SOL_A},,c`,
      `${EVM_A},fantom,d`,
      `${EVM_B},solana,e`,
      `${SOL_A},eth,f`,
      `nope,solana,g`,
    ].join("\n");
    const result = parseFileContent(csv, "csv", ctx());
    expect(result.candidates.map((c) => [c.network, c.address, c.label])).toEqual([
      ["eth", EVM_A, "a"],
      ["unknown", EVM_B, "b"],
      ["solana", SOL_A, "c"],
      ["unknown", EVM_A, "d"],
    ]);
    expect(result.errors).toHaveLength(3);
    expect(result.errors.map((error) => error.row)).toEqual([5, 6, 7]);
    expect(result.errors[0]!.message).toContain("invalid address for solana");
    expect(result.errors[1]!.message).toContain("invalid address for eth");
  });
});

describe("file adapter JSON and JSONL", () => {
  test("parses JSON arrays with canonical fields and nested dot-path mapping", () => {
    const flatRecords = [
      { address: EVM_A_UPPER, network: "ethereum", rank: 2, pnlUsd: "1,000", label: "json-a" },
    ];
    const nestedRecords = [
      {
        wallet: { addr: EVM_A_UPPER },
        chain: { name: "ethereum" },
        stats: { pnl: "$1,000" },
        rank: 2,
        label: "json-a",
      },
      {
        wallet: { addr: SOL_A },
        chain: { name: "solana" },
        stats: { pnl: "$25K", win: 66.5 },
        when: 1700000000,
      },
    ];
    const flat = parseFileContent(JSON.stringify(flatRecords), "json", ctx());
    expect(flat.errors).toEqual([]);
    expect(flat.candidates).toHaveLength(1);
    expect(flat.candidates[0]!.address).toBe(EVM_A);
    expect(flat.candidates[0]!.pnlUsd).toBe(1000);
    expect(flat.candidates[0]!.rank).toBe(2);

    const nested = parseFileContent(
      JSON.stringify(nestedRecords),
      "json",
      ctx({
        mapping: {
          address: "wallet.addr",
          network: "chain.name",
          pnlUsd: "stats.pnl",
          winRate: "stats.win",
          observedAt: "when",
        },
      }),
    );
    expect(nested.errors).toEqual([]);
    expect(nested.candidates).toHaveLength(2);
    expect(nested.candidates[0]!.address).toBe(EVM_A);
    expect(nested.candidates[1]!.network).toBe("solana");
    expect(nested.candidates[1]!.address).toBe(SOL_A);
    expect(nested.candidates[1]!.pnlUsd).toBe(25000);
    expect(nested.candidates[1]!.winRate).toBe(0.665);
    expect(nested.candidates[1]!.observedAt).toBe(1700000000);
  });

  test("JSONL isolates malformed lines and keeps physical line numbers", () => {
    const content = [
      JSON.stringify({ address: EVM_A, network: "eth", pnlUsd: 10 }),
      "",
      "{not json",
      JSON.stringify({ address: EVM_B, network: "eth", pnlUsd: 20 }),
      JSON.stringify({ address: "bad", network: "eth" }),
    ].join("\n");
    const result = parseFileContent(content, "jsonl", ctx());
    expect(result.candidates.map((c) => c.address)).toEqual([EVM_A, EVM_B]);
    expect(result.errors.map((error) => error.row)).toEqual([3, 5]);
    expect(result.errors[0]!.message).toContain("invalid JSON");
    expect(result.errors[1]!.field).toBe("address");
    expect(result.errors[1]!.raw).toBeObject();
  });

  test("rejects malformed whole JSON files and non-array payloads", () => {
    expect(() => parseFileContent("{bad", "json", ctx())).toThrow(/invalid JSON/);
    expect(() => parseFileContent(JSON.stringify({ address: EVM_A }), "json", ctx())).toThrow(
      /array of records/,
    );
    expect(() => parseFileContent("a,b\n1,2\n", "csv", ctx({ mapping: { address: "b" } }))).not.toThrow();
  });

  test("detects formats and loads a local file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sourcing-file-"));
    try {
      writeFileSync(join(dir, "list.csv"), `address,network\n${EVM_A},eth\n`, "utf8");
      expect(detectFormat("x.csv", "")).toBe("csv");
      expect(detectFormat("x.jsonl", "")).toBe("jsonl");
      expect(detectFormat("x.json", "")).toBe("json");
      expect(detectFormat("x.unknown", " [1]")).toBe("json");
      expect(detectFormat("x.unknown", "{}")).toBe("jsonl");
      expect(() => detectFormat("x.tsv", "a\tb")).toThrow(/TSV/);

      const result = loadFileSource(join(dir, "list.csv"), ctx());
      expect(result.errors).toEqual([]);
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]!.address).toBe(EVM_A);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an empty CSV yields no candidates and no errors", () => {
    const result = parseFileContent("\ufeff\n\n", "csv", ctx());
    expect(result.candidates).toEqual([]);
    expect(result.errors).toEqual([]);
  });
});

describe("report markdown", () => {
  test("renders page numbers for paginated row errors", () => {
    const summary: SourcingSummary = {
      version: 1,
      inputs: [],
      manifest: null,
      filters: {
        networks: null,
        minScore: null,
        minPnlUsd: null,
        minVolumeUsd: null,
        minTrades: null,
        requireVerified: false,
      },
      counts: {
        candidatesFromSources: 0,
        mergedCandidates: 0,
        selectedCandidates: 0,
        rowErrors: 3,
        sourceErrors: 0,
      },
      tiers: { "tier-10": 0, "tier-100": 0, "tier-1000": 0, "tier-2000": 0 },
      sources: [],
      rowErrors: [
        { row: 1, sourceId: "api", field: "address", message: "missing address", page: 1 },
        { row: 1, sourceId: "api", field: "address", message: "missing address", page: 2 },
        { row: 2, sourceId: "csv", field: "pnlUsd", message: "bad value" },
      ],
      sourceErrors: [],
    };
    const markdown = renderReportMarkdown({
      summary,
      candidates: [],
      tiers: { "tier-10": [], "tier-100": [], "tier-1000": [], "tier-2000": [] },
    });
    expect(markdown).toContain("- `api` page 1 row 1 [address]: missing address");
    expect(markdown).toContain("- `api` page 2 row 1 [address]: missing address");
    expect(markdown).toContain("- `csv` row 2 [pnlUsd]: bad value");
  });
});
