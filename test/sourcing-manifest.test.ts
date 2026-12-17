import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  ConfigError,
  loadManifest,
  ManifestError,
  parseFileSourceConfig,
  parseManifest,
} from "../src/sourcing/manifest";

const SEED_PATH = join(import.meta.dir, "..", "config", "sourcing-sources.json");

function baseEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "source-a",
    platform: "Example Platform",
    network: "multi",
    kind: "manual",
    url: "https://example.test",
    runnable: false,
    requiresEnv: [],
    fields: ["address", "network"],
    caveats: "Manual curation only; no public leaderboard API confirmed.",
    verified: false,
    ...overrides,
  };
}

describe("source manifest", () => {
  test("seed manifest validates and covers verified live sources plus key-gated manuals", () => {
    const manifest = loadManifest(SEED_PATH);
    expect(manifest.version).toBe(1);
    expect(manifest.sources.length).toBeGreaterThanOrEqual(20);

    const ids = manifest.sources.map((source) => source.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(
      expect.arrayContaining([
        "hyperliquid",
        "binance-web3-solana",
        "orderly",
        "thrive-hyperliquid",
        "thrive-photon",
        "solanatracker-pnl",
        "dextrading-top-traders",
        "subglow-24h",
        "uwuu-traders",
        "kolscan",
        "openchainbench-perps",
        "okx-copy-trade-solana",
        "dexscreener",
        "geckoterminal",
        "dextools",
        "birdeye",
        "gmgn",
        "debank",
        "arkham",
        "nansen",
        "dune",
        "solscan",
        "x-community",
        "reddit-community",
        "telegram-lists",
      ]),
    );

    for (const source of manifest.sources) {
      expect(source.platform.length).toBeGreaterThan(0);
      expect(source.kind).toMatch(/^(file|json-api|html|manual)$/);
      expect(source.fields).toContain("address");
      expect(source.caveats.length).toBeGreaterThan(20);
      expect(source.url).toMatch(/^https:\/\//);
      if (source.runnable) {
        expect(["json-api", "html"]).toContain(source.kind);
        expect(source.url).toBeDefined();
        if (source.requiresEnv.length > 0) expect(source.headersEnv).toBeDefined();
        if (source.kind === "html") {
          expect(["evm", "solana", "auto"]).toContain(source.addressKind ?? "auto");
        }
      }
      if (source.verified) expect(source.runnable).toBe(true);
    }

    const byId = new Map(manifest.sources.map((source) => [source.id, source]));
    const hyperliquid = byId.get("hyperliquid")!;
    expect(hyperliquid.kind).toBe("json-api");
    expect(hyperliquid.runnable).toBe(true);
    expect(hyperliquid.verified).toBe(true);
    expect(hyperliquid.url).toBe("https://stats-data.hyperliquid.xyz/Mainnet/leaderboard");
    expect(hyperliquid.jsonPath).toBe("leaderboardRows");
    expect(hyperliquid.mapping).toMatchObject({ address: "ethAddress", label: "displayName" });
    expect(hyperliquid.network).toBe("unknown");

    const binance = byId.get("binance-web3-solana")!;
    expect(binance.kind).toBe("json-api");
    expect(binance.url).toContain("chainId=CT_501");
    expect(binance.jsonPath).toBe("data.data");
    expect(binance.mapping).toMatchObject({
      address: "address",
      label: "addressLabel",
      pnlUsd: "realizedPnl",
      roiPct: "realizedPnlPercent",
      volumeUsd: "totalVolume",
      winRate: "winRate",
      tradeCount: "totalTxCnt",
    });

    const orderly = byId.get("orderly")!;
    expect(orderly.kind).toBe("json-api");
    expect(orderly.method).toBe("POST");
    expect(orderly.body).toMatchObject({ type: "topAddresses" });
    expect(orderly.jsonPath).toBe("data.rows");

    expect(byId.get("thrive-hyperliquid")).toMatchObject({ kind: "html", addressKind: "evm", verified: true });
    expect(byId.get("solanatracker-pnl")).toMatchObject({ kind: "html", addressKind: "solana", verified: true });
    expect(byId.get("dextrading-top-traders")).toMatchObject({ kind: "html", addressKind: "auto", verified: true });
    expect(byId.get("okx-copy-trade-solana")).toMatchObject({ kind: "html", addressKind: "solana", verified: true });

    for (const id of [
      "birdeye",
      "gmgn",
      "debank",
      "arkham",
      "nansen",
      "dune",
      "solscan",
      "x-community",
      "reddit-community",
      "telegram-lists",
    ]) {
      const source = byId.get(id)!;
      expect(source.verified).toBe(false);
      expect(source.runnable).toBe(false);
    }

    expect(byId.get("binance-web3-solana")!.pagination).toEqual({
      pageParam: "pageNo",
      start: 0,
      pageSizeParam: "pageSize",
      pageSize: 20,
      maxPages: 3,
    });
    for (const id of ["binance-web3-bsc", "binance-web3-base", "binance-web3-eth"]) {
      expect(byId.get(id)!.pagination).toMatchObject({
        pageParam: "pageNo",
        start: 0,
        pageSize: 20,
        maxPages: 3,
      });
    }
    for (const id of [
      "nansen-smart-money",
      "nansen-hyperliquid",
      "solanatracker-api",
      "vybe-top-traders",
      "birdeye-wallet-api",
      "okx-smart-money-api",
    ]) {
      const source = byId.get(id)!;
      expect(source).toMatchObject({
        kind: "json-api",
        runnable: false,
        verified: false,
      });
      expect(source.requiresEnv.length).toBeGreaterThan(0);
      expect(source.headersEnv).toBeDefined();
      expect(source.url).toMatch(/^https:\/\//);
      for (const envName of [
        ...source.requiresEnv,
        ...Object.values(source.headersEnv ?? {}),
      ]) {
        expect(envName).toMatch(/^[A-Z][A-Z0-9_]*$/);
      }
    }
  });

  test("rejects invalid manifest entries with clear errors", () => {
    expect(() =>
      parseManifest({ sources: [baseEntry(), baseEntry()] }),
    ).toThrow(/duplicate source id/);
    expect(() =>
      parseManifest({ sources: [baseEntry({ kind: "scraper" })] }),
    ).toThrow(/kind must be one of/);
    expect(() =>
      parseManifest({ sources: [baseEntry({ network: "fantom" })] }),
    ).toThrow(/unknown network/);
    expect(() =>
      parseManifest({ sources: [baseEntry({ kind: "json-api", runnable: true, url: undefined })] }),
    ).toThrow(/url is required/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({
            kind: "json-api",
            runnable: true,
            url: "https://api.example.test/rows",
            requiresEnv: ["EXAMPLE_API_KEY"],
          }),
        ],
      }),
    ).toThrow(/headersEnv is required/);
    expect(() =>
      parseManifest({ sources: [baseEntry({ kind: "file", runnable: true })] }),
    ).toThrow(/runnable is only supported for json-api and html/);
    expect(() =>
      parseManifest({
        sources: [baseEntry({ mapping: { address: "wallet", bogus: "x" } })],
      }),
    ).toThrow(/unknown field "bogus"/);
    expect(() =>
      parseManifest({ sources: [baseEntry({ method: "POST", body: { a: 1 } })] }),
    ).not.toThrow();
    expect(() =>
      parseManifest({ sources: [baseEntry({ body: { a: 1 } })] }),
    ).toThrow(/body requires method POST/);
    expect(() => parseManifest({ sources: "nope" })).toThrow(ManifestError);
  });

  test("accepts a runnable json-api entry and canonicalizes its network", () => {
    const manifest = parseManifest({
      version: 1,
      sources: [
        baseEntry({
          id: "api-src",
          platform: "Example API",
          network: "Ethereum",
          kind: "json-api",
          url: "https://api.example.test/leaderboard",
          runnable: true,
          requiresEnv: ["EXAMPLE_TOKEN"],
          headersEnv: { Authorization: "EXAMPLE_TOKEN" },
          jsonPath: "data.rows",
          method: "POST",
          body: { type: "leaderboard" },
          timeoutMs: 2500,
          confidence: 0.7,
          mapping: { address: "wallet", pnlUsd: "stats.pnl" },
        }),
      ],
    });
    const entry = manifest.sources[0]!;
    expect(entry.network).toBe("eth");
    expect(entry.kind).toBe("json-api");
    expect(entry.runnable).toBe(true);
    expect(entry.headersEnv).toEqual({ Authorization: "EXAMPLE_TOKEN" });
    expect(entry.jsonPath).toBe("data.rows");
    expect(entry.method).toBe("POST");
    expect(entry.body).toEqual({ type: "leaderboard" });
    expect(entry.timeoutMs).toBe(2500);
    expect(entry.confidence).toBe(0.7);
    expect(entry.mapping).toEqual({ address: "wallet", pnlUsd: "stats.pnl" });
  });

  test("accepts a bare array manifest", () => {
    const manifest = parseManifest([baseEntry({ network: "solana" })]);
    expect(manifest.version).toBe(1);
    expect(manifest.sources).toHaveLength(1);
    expect(manifest.sources[0]!.network).toBe("solana");
  });

  test("accepts runnable html entries and validates html-specific fields", () => {
    const manifest = parseManifest({
      version: 1,
      sources: [
        baseEntry({
          id: "html-src",
          kind: "html",
          url: "https://example.test/leaderboard",
          runnable: true,
          network: "solana",
          addressKind: "solana",
          addressRegex: "/account/([1-9A-HJ-NP-Za-km-z]{32,44})",
          timeoutMs: 5000,
          confidence: 0.65,
          requiresEnv: [],
        }),
      ],
    });
    const entry = manifest.sources[0]!;
    expect(entry.kind).toBe("html");
    expect(entry.runnable).toBe(true);
    expect(entry.addressKind).toBe("solana");
    expect(entry.addressRegex).toBe("/account/([1-9A-HJ-NP-Za-km-z]{32,44})");
    expect(entry.timeoutMs).toBe(5000);
    expect(entry.confidence).toBe(0.65);

    expect(() =>
      parseManifest({ sources: [baseEntry({ kind: "html", runnable: true, url: undefined })] }),
    ).toThrow(/url is required for runnable html/);
    expect(() =>
      parseManifest({
        sources: [baseEntry({ kind: "html", runnable: true, addressKind: "bitcoin" })],
      }),
    ).toThrow(/addressKind must be one of/);
    expect(() =>
      parseManifest({
        sources: [baseEntry({ kind: "html", runnable: true, addressRegex: "(" })],
      }),
    ).toThrow(/addressRegex is not a valid regular expression/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({ kind: "html", runnable: true, network: "eth", addressKind: "solana" }),
        ],
      }),
    ).toThrow(/addressKind "solana" is incompatible with network/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({ kind: "html", runnable: true, network: "solana", addressKind: "evm" }),
        ],
      }),
    ).toThrow(/addressKind "evm" is incompatible with network "solana"/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({ kind: "html", runnable: true, requiresEnv: ["HTML_TOKEN"] }),
        ],
      }),
    ).toThrow(/headersEnv is required/);
  });

  test("validates pagination and html table configs strictly", () => {
    const manifest = parseManifest({
      version: 1,
      sources: [
        baseEntry({
          id: "api-page",
          kind: "json-api",
          url: "https://api.example.test/rows",
          runnable: true,
          pagination: {
            pageParam: "pageNo",
            start: 0,
            pageSizeParam: "pageSize",
            pageSize: 20,
            maxPages: 5,
            hasMorePath: "data.hasMore",
          },
        }),
        baseEntry({
          id: "html-table",
          kind: "html",
          url: "https://example.test/top",
          runnable: true,
          table: { address: "Wallet", rank: 0, pnlUsd: "PnL (USD)" },
        }),
      ],
    });
    expect(manifest.sources[0]!.pagination).toEqual({
      pageParam: "pageNo",
      start: 0,
      pageSizeParam: "pageSize",
      pageSize: 20,
      maxPages: 5,
      hasMorePath: "data.hasMore",
    });
    expect(manifest.sources[1]!.table).toEqual({
      address: "Wallet",
      rank: 0,
      pnlUsd: "PnL (USD)",
    });

    const jsonBase = {
      kind: "json-api",
      url: "https://api.example.test/rows",
      runnable: true,
    };
    expect(() =>
      parseManifest({
        sources: [baseEntry({ ...jsonBase, pagination: { start: 0 } })],
      }),
    ).toThrow(/pageParam must be a non-empty string/);
    expect(() =>
      parseManifest({
        sources: [baseEntry({ ...jsonBase, pagination: { pageParam: "p", maxPages: 51 } })],
      }),
    ).toThrow(/maxPages must be an integer between 1 and 50/);
    expect(() =>
      parseManifest({
        sources: [baseEntry({ ...jsonBase, pagination: { pageParam: "p", start: -1 } })],
      }),
    ).toThrow(/start must be a non-negative integer/);
    expect(() =>
      parseManifest({
        sources: [baseEntry({ ...jsonBase, pagination: { pageParam: "p", pageSize: 0 } })],
      }),
    ).toThrow(/pageSize must be a positive integer/);
    expect(() =>
      parseManifest({
        sources: [baseEntry({ ...jsonBase, pagination: { pageParam: "p", limit: 10 } })],
      }),
    ).toThrow(/unknown field "limit"/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({
            kind: "html",
            url: "https://example.test/top",
            runnable: true,
            pagination: { pageParam: "page" },
          }),
        ],
      }),
    ).toThrow(/pagination is only supported for json-api/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({
            kind: "html",
            url: "https://example.test/top",
            runnable: true,
            table: { rank: 0 },
          }),
        ],
      }),
    ).toThrow(/table.address is required/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({
            kind: "html",
            url: "https://example.test/top",
            runnable: true,
            table: { address: true },
          }),
        ],
      }),
    ).toThrow(/header name or column index/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({
            kind: "html",
            url: "https://example.test/top",
            runnable: true,
            table: { address: "Wallet", network: "Chain" },
          }),
        ],
      }),
    ).toThrow(/unknown field "network"/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({
            ...jsonBase,
            table: { address: 0 },
          }),
        ],
      }),
    ).toThrow(/table is only supported for html/);
    expect(() =>
      parseManifest({
        sources: [
          baseEntry({
            kind: "json-api",
            url: "https://api.example.test/rows",
            runnable: false,
            requiresEnv: ["EXAMPLE_API_KEY"],
          }),
        ],
      }),
    ).toThrow(/headersEnv is required/);
  });
});

describe("file source config", () => {
  test("parses and canonicalizes a valid config", () => {
    const config = parseFileSourceConfig({
      sourceId: "custom-csv",
      sourceUrl: "https://example.test/list",
      network: "Ethereum",
      verified: true,
      confidence: 0.75,
      mapping: { address: "Wallet", pnlUsd: "Profit USD" },
    });
    expect(config).toEqual({
      sourceId: "custom-csv",
      sourceUrl: "https://example.test/list",
      network: "eth",
      verified: true,
      confidence: 0.75,
      mapping: { address: "Wallet", pnlUsd: "Profit USD" },
    });
    expect(parseFileSourceConfig({ network: "multi" }).network).toBe("multi");
    expect(parseFileSourceConfig({ network: "unknown" }).network).toBe("unknown");
  });

  test("rejects unknown fields, invalid mapping, and out-of-range values", () => {
    expect(() => parseFileSourceConfig({ extra: true })).toThrow(ConfigError);
    expect(() => parseFileSourceConfig({ mapping: { wallet: "wallet" } })).toThrow(
      /unknown field "wallet"/,
    );
    expect(() => parseFileSourceConfig({ confidence: 1.5 })).toThrow(/between 0 and 1/);
    expect(() => parseFileSourceConfig({ network: "fantom" })).toThrow(/unknown network/);
    expect(() => parseFileSourceConfig({ sourceId: "" })).toThrow(/non-empty/);
    expect(() => parseFileSourceConfig([])).toThrow(ConfigError);
  });
});
