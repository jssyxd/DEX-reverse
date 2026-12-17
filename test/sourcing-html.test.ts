import { describe, expect, test } from "bun:test";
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
