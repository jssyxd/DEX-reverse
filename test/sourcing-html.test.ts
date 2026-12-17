import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetchHtmlSource,
  HtmlError,
  parseHtmlAddresses,
  stripHtmlNoise,
} from "../src/sourcing/html-adapter";
import type { HtmlSpec } from "../src/sourcing/types";

const EVM_A = "0x5b43453fce04b92e190f391a83136bfbecedefd1";
const EVM_A_UPPER = "0x5B43453FCE04B92E190F391A83136BFBECEDEFD1";
const EVM_B = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const SOL_A = "So11111111111111111111111111111111111111112";
const SOL_B = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_NOISE_31_BYTES = "tYGCfzdZTXEkG9rvbxUH8f8AgmPRNDdMPkR1ERcCu8";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sourcing-html-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSpec(overrides: Partial<HtmlSpec> = {}): HtmlSpec {
  return {
    sourceId: "html-src",
    url: "https://example.test/leaderboard",
    ...overrides,
  };
}

type FetchCall = { url: string; init: RequestInit | undefined };

function mockFetch(handler: (call: FetchCall) => Response | Promise<Response>): {
  fetch: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const call = { url: String(input), init };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

describe("HTML pure address extraction", () => {
  test("extracts unique EVM addresses in first-seen order with metadata and strict rejection", () => {
    const html = `
      <html><body>
        <a href="https://etherscan.io/address/${EVM_A_UPPER}">first</a>
        <span data-owner="${EVM_A.toUpperCase()}">dup</span>
        <p>truncated: 0x53D...AbB and 0x1234…abcd</p>
        <p>tx hash: 0x${"ab".repeat(32)}</p>
        <p>too long: ${EVM_B}f</p>
        <div class="wallet">${EVM_B}</div>
      </body></html>`;
    const result = parseHtmlAddresses(
      html,
      makeSpec({ network: "eth", addressKind: "evm", verified: true, confidence: 0.65 }),
    );
    expect(result.errors).toEqual([]);
    expect(result.candidates.map((candidate) => candidate.address)).toEqual([EVM_A, EVM_B]);
    expect(result.candidates.map((candidate) => candidate.rank)).toEqual([1, 2]);
    for (const candidate of result.candidates) {
      expect(candidate.network).toBe("eth");
      expect(candidate.sourceId).toBe("html-src");
      expect(candidate.sourceUrl).toBe("https://example.test/leaderboard");
      expect(candidate.verified).toBe(true);
      expect(candidate.confidence).toBe(0.65);
      expect(candidate.observedAt).toBeNull();
      expect(candidate.evidence).toEqual({
        sourceId: "html-src",
        sourceUrl: "https://example.test/leaderboard",
        verified: true,
        confidence: 0.65,
        observedAt: null,
      });
    }
  });

  test("extracts strict 32-byte Solana keys and rejects truncated or base58-looking noise", () => {
    const html = `
      <a href="https://solscan.io/account/${SOL_A}">A</a>
      <span data-wallet='${SOL_B}'>B</span>
      <p>truncated: GZetT…1J2vq and 4G5Fqe...mcbNqu</p>
      <p>noise: ${SOL_NOISE_31_BYTES}</p>
      <p>hex noise: 3275b79a3c81ac994632e15ac643c47a64bf1b43</p>
      <p>dup: ${SOL_A}</p>`;
    const result = parseHtmlAddresses(
      html,
      makeSpec({ network: "solana", addressKind: "solana", verified: false }),
    );
    expect(result.candidates.map((candidate) => candidate.address)).toEqual([SOL_A, SOL_B]);
    expect(result.candidates.map((candidate) => candidate.rank)).toEqual([1, 2]);
    expect(result.candidates[0]!.network).toBe("solana");
    expect(result.candidates[0]!.verified).toBe(false);
    expect(result.candidates[0]!.confidence).toBe(0.5);
    expect(result.candidates[0]!.sourceUrl).toBe("https://example.test/leaderboard");
  });

  test("auto mode preserves cross-family first-seen order and resolves conservative networks", () => {
    const html = `<p>${SOL_A}</p><a href="/0x/${EVM_A_UPPER}">evm</a><p>${SOL_B}</p>`;
    const multi = parseHtmlAddresses(
      html,
      makeSpec({ network: "multi", addressKind: "auto" }),
    );
    expect(multi.candidates.map((candidate) => `${candidate.network}:${candidate.address}`)).toEqual([
      `solana:${SOL_A}`,
      `unknown:${EVM_A}`,
      `solana:${SOL_B}`,
    ]);

    const ethOnly = parseHtmlAddresses(html, makeSpec({ network: "eth", addressKind: "auto" }));
    expect(ethOnly.candidates.map((candidate) => `${candidate.network}:${candidate.address}`)).toEqual([
      `eth:${EVM_A}`,
    ]);

    const solOnly = parseHtmlAddresses(
      html,
      makeSpec({ network: "solana", addressKind: "auto" }),
    );
    expect(solOnly.candidates.map((candidate) => `${candidate.network}:${candidate.address}`)).toEqual([
      `solana:${SOL_A}`,
      `solana:${SOL_B}`,
    ]);
  });

  test("strips script/style/head/svg/comment/data-uri noise while keeping links and attributes", () => {
    const html = `<!DOCTYPE html><html>
      <head><meta name="x" content="${EVM_A}"></head>
      <body>
        <!-- ${EVM_A} -->
        <script>const fake = "${SOL_A}"; const other = "0x${"cd".repeat(20)}";</script>
        <style>.x { content: "${SOL_B}"; }</style>
        <svg><text>${EVM_B}</text></svg>
        <img src="data:image/png;base64,${"A".repeat(64)}" alt="x">
        <a href="/account/${SOL_B}" data-address="${EVM_B}">visible</a>
      </body>
    </html>`;
    const cleaned = stripHtmlNoise(html);
    expect(cleaned).not.toContain(EVM_A.toLowerCase());
    expect(cleaned).not.toContain(SOL_A);
    expect(cleaned).not.toContain(EVM_B.toUpperCase());
    const result = parseHtmlAddresses(
      cleaned,
      makeSpec({ network: "multi", addressKind: "auto" }),
    );
    expect(result.candidates.map((candidate) => candidate.address)).toEqual([SOL_B, EVM_B]);
  });

  test("supports a custom addressRegex capture group and rejects bad patterns or incompatible networks", () => {
    const html = `
      <a href="/portfolio/${SOL_A}/analysis">ok</a>
      <a href="/portfolio/${SOL_NOISE_31_BYTES}/analysis">invalid</a>
      <p>${SOL_B}</p>`;
    const result = parseHtmlAddresses(
      html,
      makeSpec({
        network: "solana",
        addressKind: "solana",
        addressRegex: "/portfolio/([1-9A-HJ-NP-Za-km-z]{32,44})/analysis",
      }),
    );
    expect(result.candidates.map((candidate) => candidate.address)).toEqual([SOL_A]);

    expect(() =>
      parseHtmlAddresses(html, makeSpec({ addressRegex: "(" })),
    ).toThrow(HtmlError);
    expect(() =>
      parseHtmlAddresses(html, makeSpec({ network: "eth", addressKind: "solana" })),
    ).toThrow(/incompatible with network/);
    expect(() =>
      parseHtmlAddresses(html, makeSpec({ network: "solana", addressKind: "evm" })),
    ).toThrow(/incompatible with network "solana"/);
    expect(() =>
      parseHtmlAddresses(html, makeSpec({ addressKind: "bitcoin" as never })),
    ).toThrow(/unknown addressKind/);
  });
});

describe("HTML fetch adapter", () => {
  test("fetches with GET, env-backed headers, and never leaks the secret", async () => {
    const { fetch, calls } = mockFetch(
      () =>
        new Response(`<html><body><a href="/account/${SOL_A}">a</a></body></html>`, {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    const spec = makeSpec({
      network: "solana",
      addressKind: "solana",
      headersEnv: { "X-API-KEY": "HTML_TEST_TOKEN" },
      timeoutMs: 1000,
      verified: true,
      confidence: 0.75,
    });
    const result = await fetchHtmlSource(spec, {
      fetch,
      env: { HTML_TEST_TOKEN: "html-secret-value" },
    });
    expect(result.errors).toEqual([]);
    expect(result.candidates.map((candidate) => candidate.address)).toEqual([SOL_A]);
    expect(result.candidates[0]!.confidence).toBe(0.75);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://example.test/leaderboard");
    expect(calls[0]!.init?.method).toBe("GET");
    expect((calls[0]!.init?.headers as Record<string, string>)["X-API-KEY"]).toBe(
      "html-secret-value",
    );
    expect(calls[0]!.init?.signal).toBeDefined();
    expect(JSON.stringify(result)).not.toContain("html-secret-value");
  });

  test("fails before fetch on missing env header variables", async () => {
    const { fetch, calls } = mockFetch(() => new Response("<html></html>", { status: 200 }));
    await expect(
      fetchHtmlSource(makeSpec({ headersEnv: { Authorization: "MISSING_HTML_TOKEN" } }), {
        fetch,
        env: {},
      }),
    ).rejects.toThrow(/missing environment variable MISSING_HTML_TOKEN for header Authorization/);
    expect(calls).toHaveLength(0);
  });

  test("reports HTTP errors, network failures, and timeouts with HtmlError", async () => {
    const { fetch: httpFetch } = mockFetch(
      () => new Response("blocked by cloudflare", { status: 403 }),
    );
    await expect(fetchHtmlSource(makeSpec(), { fetch: httpFetch, env: {} })).rejects.toThrow(
      /HTTP 403 .*blocked by cloudflare/,
    );

    const failFetch = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    await expect(fetchHtmlSource(makeSpec(), { fetch: failFetch, env: {} })).rejects.toThrow(
      /request failed for html-src: connection refused/,
    );

    const timeoutFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      return promise;
    }) as typeof fetch;
    await expect(
      fetchHtmlSource(makeSpec({ timeoutMs: 10 }), { fetch: timeoutFetch, env: {} }),
    ).rejects.toThrow(/request timed out after 10ms/);
  });
});

describe("HTML table metric extraction", () => {
  test("maps header names, decodes entities, handles nested tags, and isolates bad rows", () => {
    const html = `
      <html><head><script>const fake = "${SOL_A}";</script></head><body>
        <table class="board">
          <thead>
            <tr>
              <th>Rank</th><th>Wallet</th><th>PnL (USD)</th><th>ROI</th>
              <th>Volume</th><th>Win Rate</th><th>Trades</th><th>Name</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>1</td>
              <td><a href="/address/${EVM_A_UPPER}"><span>${EVM_A_UPPER}</span></a></td>
              <td>$1,234.50</td>
              <td>12.5%</td>
              <td>2.5M</td>
              <td>55%</td>
              <td>120</td>
              <td>Alice &amp; Co</td>
            </tr>
            <tr>
              <td>2</td>
              <td>${EVM_B}</td>
              <td></td>
              <td></td>
            </tr>
            <tr>
              <td>3</td>
              <td>0x53D...AbB</td>
              <td>100</td>
            </tr>
            <tr>
              <td>4</td>
              <td>${EVM_A_UPPER}</td>
              <td>N/A</td>
            </tr>
          </tbody>
        </table>
      </body></html>`;
    const result = parseHtmlAddresses(
      html,
      makeSpec({
        network: "eth",
        addressKind: "evm",
        verified: true,
        confidence: 0.7,
        table: {
          rank: "Rank",
          address: "Wallet",
          pnlUsd: "PnL (USD)",
          roiPct: "ROI",
          volumeUsd: "Volume",
          winRate: "Win Rate",
          tradeCount: "Trades",
          label: "Name",
        },
      }),
    );
    expect(result.candidates).toHaveLength(2);
    const first = result.candidates[0]!;
    expect(first.network).toBe("eth");
    expect(first.address).toBe(EVM_A);
    expect(first.rank).toBe(1);
    expect(first.pnlUsd).toBe(1234.5);
    expect(first.roiPct).toBe(12.5);
    expect(first.volumeUsd).toBe(2_500_000);
    expect(first.winRate).toBe(0.55);
    expect(first.tradeCount).toBe(120);
    expect(first.label).toBe("Alice & Co");
    expect(first.sourceUrl).toBe("https://example.test/leaderboard");
    expect(first.observedAt).toBeNull();
    expect(first.verified).toBe(true);
    expect(first.confidence).toBe(0.7);

    const second = result.candidates[1]!;
    expect(second.address).toBe(EVM_B);
    expect(second.rank).toBe(2);
    expect(second.pnlUsd).toBeUndefined();
    expect(second.roiPct).toBeUndefined();
    expect(second.volumeUsd).toBeUndefined();
    expect(second.winRate).toBeUndefined();
    expect(second.tradeCount).toBeUndefined();
    expect(second.label).toBeUndefined();

    expect(result.errors.map((error) => ({ row: error.row, field: error.field }))).toEqual([
      { row: 3, field: "address" },
      { row: 4, field: "pnlUsd" },
    ]);
    expect(result.errors[1]!.message).toContain("pnlUsd is not a valid number");
  });

  test("maps zero-based column indexes, skips all-th header rows, and validates Solana strictly", () => {
    const html = `
      <table>
        <tr><th>Rank</th><th>Wallet</th><th>PnL</th><th>Trades</th></tr>
        <tr><td>7</td><td>${SOL_A}</td><td>-$50</td><td>12</td></tr>
        <tr><td>8</td><td>GZetT…1J2vq</td><td>10</td><td>3</td></tr>
      </table>`;
    const result = parseHtmlAddresses(
      html,
      makeSpec({
        network: "solana",
        addressKind: "solana",
        table: { rank: 0, address: 1, pnlUsd: 2, tradeCount: 3 },
      }),
    );
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!).toMatchObject({
      network: "solana",
      address: SOL_A,
      rank: 7,
      pnlUsd: -50,
      tradeCount: 12,
    });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ row: 2, field: "address" });

    const noTable = parseHtmlAddresses(
      `<p>${SOL_A}</p>`,
      makeSpec({
        network: "solana",
        addressKind: "solana",
        table: { address: "Wallet" },
      }),
    );
    expect(noTable.candidates).toEqual([]);
    expect(noTable.errors[0]).toMatchObject({ row: 0, field: "address" });
    expect(noTable.errors[0]!.message).toContain("no <table>");

    expect(() =>
      parseHtmlAddresses(html, makeSpec({ table: { address: "" } })),
    ).toThrow(HtmlError);
    expect(() =>
      parseHtmlAddresses(html, makeSpec({ table: { rank: 0 } })),
    ).toThrow(/table.address is required/);
  });

  test("returns empty candidates without a table-header error for a header-only table", () => {
    const html = `<table><tr><th>Rank</th><th>Wallet</th><th>PnL</th></tr></table>`;
    const result = parseHtmlAddresses(
      html,
      makeSpec({
        network: "eth",
        addressKind: "evm",
        table: { rank: "Rank", address: "Wallet", pnlUsd: "PnL" },
      }),
    );
    expect(result.candidates).toEqual([]);
    expect(result.errors).toEqual([]);
  });
});

describe("HTML response cache", () => {
  test("caches successful pages without headers and serves them offline", async () => {
    const dir = makeTempDir();
    const html = `<html><body><a href="/account/${SOL_A}">wallet</a></body></html>`;
    const { fetch, calls } = mockFetch(
      () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
    );
    const spec = makeSpec({
      network: "solana",
      addressKind: "solana",
      headersEnv: { Authorization: "HTML_CACHE_TOKEN" },
    });
    const env = { HTML_CACHE_TOKEN: "html-cache-secret" };
    const first = await fetchHtmlSource(spec, { fetch, env, cache: { dir } });
    expect(first.candidates).toHaveLength(1);
    expect(calls).toHaveLength(1);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const text = readFileSync(join(dir, files[0]!), "utf8");
    expect(text).not.toContain("html-cache-secret");
    expect(text).not.toContain("HTML_CACHE_TOKEN");
    expect(text).not.toContain("Authorization");

    let secondFetchCalled = false;
    const offlineFetch = (async () => {
      secondFetchCalled = true;
      throw new Error("network disabled");
    }) as unknown as typeof fetch;
    const second = await fetchHtmlSource(spec, {
      fetch: offlineFetch,
      env,
      cache: { dir },
    });
    expect(secondFetchCalled).toBe(false);
    expect(second.candidates[0]!.address).toBe(SOL_A);
  });

  test("caches a header-only table result and serves it offline", async () => {
    const dir = makeTempDir();
    const html = `<table><tr><th>Wallet</th></tr></table>`;
    const { fetch, calls } = mockFetch(
      () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
    );
    const spec = makeSpec({
      network: "eth",
      addressKind: "evm",
      table: { address: "Wallet" },
    });
    const first = await fetchHtmlSource(spec, { fetch, env: {}, cache: { dir } });
    expect(first.candidates).toEqual([]);
    expect(first.errors).toEqual([]);
    expect(calls).toHaveLength(1);

    let secondFetchCalled = false;
    const offlineFetch = (async () => {
      secondFetchCalled = true;
      throw new Error("network disabled");
    }) as unknown as typeof fetch;
    const second = await fetchHtmlSource(spec, {
      fetch: offlineFetch,
      env: {},
      cache: { dir },
    });
    expect(secondFetchCalled).toBe(false);
    expect(second.candidates).toEqual([]);
    expect(second.errors).toEqual([]);
  });

  test("keeps fetched candidates when the cache cannot be written", async () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "cache-file");
    writeFileSync(cachePath, "not a directory", "utf8");
    const html = `<html><body><a href="/account/${SOL_A}">wallet</a></body></html>`;
    const { fetch } = mockFetch(
      () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
    );
    const result = await fetchHtmlSource(
      makeSpec({ network: "solana", addressKind: "solana" }),
      { fetch, env: {}, cache: { dir: cachePath } },
    );
    expect(result.errors).toEqual([]);
    expect(result.candidates.map((candidate) => candidate.address)).toEqual([SOL_A]);
  });
});
