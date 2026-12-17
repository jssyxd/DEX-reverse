import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetchJsonApiSource,
  JsonApiError,
  parseJsonApiPayload,
} from "../src/sourcing/json-api-adapter";
import { cacheKey } from "../src/sourcing/http-cache";
import type { JsonApiSpec } from "../src/sourcing/types";

const EVM_A = "0x5b43453fce04b92e190f391a83136bfbecedefd1";
const EVM_A_UPPER = "0x5B43453FCE04B92E190F391A83136BFBECEDEFD1";
const SOL_A = "So11111111111111111111111111111111111111112";
const EVM_B = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sourcing-json-api-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSpec(overrides: Partial<JsonApiSpec> = {}): JsonApiSpec {
  return {
    sourceId: "api-src",
    url: "https://api.example.test/leaderboard",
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

describe("JSON API pure parse", () => {
  test("follows jsonPath, applies mapping, and isolates invalid rows", () => {
    const payload = {
      data: {
        leaderboard: {
          rows: [
            {
              wallet: { address: EVM_A_UPPER },
              chain: "ethereum",
              stats: { pnl: "$2,000", win: "55%", volume: "1.5M" },
              rank: 4,
              label: "quinn",
              sourceUrl: "https://api.example.test/wallet/a",
              ts: 1700000000,
            },
            { wallet: { address: "bad" }, chain: "eth" },
            {
              wallet: { address: SOL_A },
              chain: "solana",
              stats: { pnl: "-$50" },
            },
          ],
        },
      },
    };
    const spec = makeSpec({
      jsonPath: "data.leaderboard.rows",
      sourceUrl: "https://api.example.test/list",
      verified: true,
      confidence: 0.9,
      mapping: {
        address: "wallet.address",
        network: "chain",
        pnlUsd: "stats.pnl",
        winRate: "stats.win",
        volumeUsd: "stats.volume",
        rank: "rank",
        label: "label",
        sourceUrl: "sourceUrl",
        observedAt: "ts",
      },
    });
    const result = parseJsonApiPayload(payload, spec);
    expect(result.candidates).toHaveLength(2);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({
      row: 2,
      sourceId: "api-src",
      field: "address",
    });

    const first = result.candidates[0]!;
    expect(first.network).toBe("eth");
    expect(first.address).toBe(EVM_A);
    expect(first.sourceUrl).toBe("https://api.example.test/wallet/a");
    expect(first.pnlUsd).toBe(2000);
    expect(first.winRate).toBe(0.55);
    expect(first.volumeUsd).toBe(1_500_000);
    expect(first.rank).toBe(4);
    expect(first.label).toBe("quinn");
    expect(first.observedAt).toBe(1700000000);
    expect(first.verified).toBe(true);
    expect(first.confidence).toBe(0.9);
    expect(first.evidence.sourceId).toBe("api-src");

    const second = result.candidates[1]!;
    expect(second.network).toBe("solana");
    expect(second.address).toBe(SOL_A);
    expect(second.sourceUrl).toBe("https://api.example.test/list");
    expect(second.pnlUsd).toBe(-50);
    expect(second.winRate).toBeUndefined();
  });

  test("reports shape errors without throwing and accepts a single-object leaf", () => {
    const missing = parseJsonApiPayload({ data: {} }, makeSpec({ jsonPath: "data.rows" }));
    expect(missing.candidates).toEqual([]);
    expect(missing.errors).toHaveLength(1);
    expect(missing.errors[0]!.row).toBe(0);
    expect(missing.errors[0]!.message).toContain('jsonPath "data.rows" not found');

    const nonArray = parseJsonApiPayload({ data: [] }, makeSpec());
    expect(nonArray.errors[0]!.message).toContain("expected a JSON array");

    const primitive = parseJsonApiPayload({ data: { rows: "nope" } }, makeSpec({ jsonPath: "data.rows" }));
    expect(primitive.errors[0]!.message).toContain("did not resolve to an array or object");

    const single = parseJsonApiPayload(
      { data: { row: { address: EVM_A, network: "eth", pnlUsd: 10 } } },
      makeSpec({ jsonPath: "data.row" }),
    );
    expect(single.errors).toEqual([]);
    expect(single.candidates).toHaveLength(1);
    expect(single.candidates[0]!.address).toBe(EVM_A);

    const nonObject = parseJsonApiPayload([42], makeSpec());
    expect(nonObject.errors[0]).toMatchObject({ row: 1, message: "record is not an object" });
  });
});

describe("JSON API fetch adapter", () => {
  test("fetches GET JSON with env-backed headers and never leaks the secret", async () => {
    const { fetch, calls } = mockFetch(() =>
      new Response(
        JSON.stringify({
          rows: [{ address: EVM_A, network: "eth", pnlUsd: 10 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const spec = makeSpec({
      jsonPath: "rows",
      headersEnv: { "X-API-KEY": "TEST_API_KEY" },
      timeoutMs: 1000,
    });
    const result = await fetchJsonApiSource(spec, {
      fetch,
      env: { TEST_API_KEY: "secret-value" },
    });
    expect(result.errors).toEqual([]);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.address).toBe(EVM_A);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.example.test/leaderboard");
    expect(calls[0]!.init?.method).toBe("GET");
    expect((calls[0]!.init?.headers as Record<string, string>)["X-API-KEY"]).toBe("secret-value");
    expect(calls[0]!.init?.signal).toBeDefined();
    expect(JSON.stringify(result)).not.toContain("secret-value");
  });

  test("fails cleanly when a required env header variable is missing", async () => {
    const { fetch, calls } = mockFetch(() => new Response("[]", { status: 200 }));
    const spec = makeSpec({
      headersEnv: { Authorization: "MISSING_TOKEN" },
    });
    await expect(fetchJsonApiSource(spec, { fetch, env: {} })).rejects.toBeInstanceOf(JsonApiError);
    await expect(fetchJsonApiSource(spec, { fetch, env: {} })).rejects.toThrow(
      /missing environment variable MISSING_TOKEN for header Authorization/,
    );
    expect(calls).toHaveLength(0);
  });

  test("supports POST bodies and rejects bodies on GET", async () => {
    const body = { type: "leaderboard", limit: 10 };
    const { fetch, calls } = mockFetch(() =>
      new Response(JSON.stringify([{ address: EVM_A, network: "eth" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const result = await fetchJsonApiSource(
      makeSpec({ method: "POST", body }),
      { fetch, env: {} },
    );
    expect(result.candidates).toHaveLength(1);
    expect(calls[0]!.init?.method).toBe("POST");
    expect(calls[0]!.init?.body).toBe(JSON.stringify(body));
    expect((calls[0]!.init?.headers as Record<string, string>)["content-type"]).toBe(
      "application/json",
    );

    const { fetch: noFetch, calls: noCalls } = mockFetch(() => new Response("[]"));
    await expect(
      fetchJsonApiSource(makeSpec({ method: "GET", body }), { fetch: noFetch, env: {} }),
    ).rejects.toThrow(/requires method POST/);
    expect(noCalls).toHaveLength(0);
  });

  test("reports HTTP errors and invalid JSON responses", async () => {
    const { fetch: httpFetch } = mockFetch(
      () => new Response("server exploded", { status: 503 }),
    );
    await expect(fetchJsonApiSource(makeSpec(), { fetch: httpFetch, env: {} })).rejects.toThrow(
      /HTTP 503 .*server exploded/,
    );

    const { fetch: jsonFetch } = mockFetch(
      () => new Response("not json", { status: 200, headers: { "content-type": "text/plain" } }),
    );
    await expect(fetchJsonApiSource(makeSpec(), { fetch: jsonFetch, env: {} })).rejects.toThrow(
      /invalid JSON response/,
    );
  });

  test("aborts and reports a timeout", async () => {
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      return promise;
    }) as typeof fetch;
    const spec = makeSpec({ timeoutMs: 10 });
    await expect(fetchJsonApiSource(spec, { fetch: fetchImpl, env: {} })).rejects.toThrow(
      /request timed out after 10ms/,
    );
  });

  test("wraps network failures without inventing a response", async () => {
    const fetchImpl = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    await expect(fetchJsonApiSource(makeSpec(), { fetch: fetchImpl, env: {} })).rejects.toThrow(
      /request failed for api-src: connection refused/,
    );
  });
});

describe("JSON API pagination", () => {
  test("walks bounded query-parameter pages, sets pageSize, and stops on an empty page", async () => {
    const pages: Record<string, unknown[]> = {
      "0": [
        { address: EVM_A, network: "eth" },
        { address: EVM_B, network: "eth" },
      ],
      "1": [{ address: SOL_A, network: "solana" }],
      "2": [],
    };
    const { fetch, calls } = mockFetch((call) => {
      const page = new URL(call.url).searchParams.get("page") ?? "";
      return new Response(JSON.stringify({ rows: pages[page] ?? [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const spec = makeSpec({
      url: "https://api.example.test/leaderboard?chain=eth&pageSize=5",
      jsonPath: "rows",
      pagination: {
        pageParam: "page",
        start: 0,
        pageSizeParam: "pageSize",
        pageSize: 10,
        maxPages: 5,
      },
    });
    const result = await fetchJsonApiSource(spec, { fetch, env: {} });
    expect(result.errors).toEqual([]);
    expect(result.candidates.map((candidate) => candidate.address)).toEqual([
      EVM_A,
      EVM_B,
      SOL_A,
    ]);
    expect(calls).toHaveLength(3);
    expect(calls.map((call) => new URL(call.url).searchParams.get("page"))).toEqual([
      "0",
      "1",
      "2",
    ]);
    for (const call of calls) {
      const params = new URL(call.url).searchParams;
      expect(params.get("pageSize")).toBe("10");
      expect(params.get("chain")).toBe("eth");
    }
  });

  test("respects maxPages, stops on hasMorePath false, and records page errors", async () => {
    const { fetch, calls } = mockFetch((call) => {
      const page = Number(new URL(call.url).searchParams.get("page"));
      if (page === 0) {
        return new Response(
          JSON.stringify({
            data: { rows: [{ address: EVM_A, network: "eth" }], hasMore: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (page === 1) {
        return new Response(
          JSON.stringify({
            data: { rows: [{ address: EVM_B, network: "eth" }], hasMore: false },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: { rows: [], hasMore: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const spec = makeSpec({
      url: "https://api.example.test/rows",
      jsonPath: "data.rows",
      pagination: { pageParam: "page", maxPages: 10, hasMorePath: "data.hasMore" },
    });
    const result = await fetchJsonApiSource(spec, { fetch, env: {} });
    expect(result.candidates).toHaveLength(2);
    expect(calls).toHaveLength(2);

    const capped = mockFetch(
      (call) =>
        new Response(
          JSON.stringify([{ address: EVM_A, network: "eth", page: call.url }]),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const cappedResult = await fetchJsonApiSource(
      makeSpec({ pagination: { pageParam: "p", maxPages: 200 } }),
      { fetch: capped.fetch, env: {} },
    );
    expect(cappedResult.candidates).toHaveLength(50);
    expect(capped.calls).toHaveLength(50);

    const missingPage = mockFetch(() => new Response(JSON.stringify({}), { status: 200 }));
    const missingSpec = makeSpec({
      jsonPath: "rows",
      pagination: { pageParam: "p", maxPages: 3 },
    });
    const missing = await fetchJsonApiSource(missingSpec, {
      fetch: missingPage.fetch,
      env: {},
    });
    expect(missing.candidates).toEqual([]);
    expect(missing.errors).toHaveLength(1);
    expect(missing.errors[0]).toMatchObject({ row: 0, page: 0 });
    expect(missing.errors[0]!.message).toContain('jsonPath "rows" not found');
  });

  test("rejects invalid pagination specs before fetching", async () => {
    const { fetch, calls } = mockFetch(() => new Response("[]", { status: 200 }));
    await expect(
      fetchJsonApiSource(makeSpec({ pagination: { pageParam: "" } }), { fetch, env: {} }),
    ).rejects.toThrow(/pageParam/);
    await expect(
      fetchJsonApiSource(makeSpec({ pagination: { pageParam: "p", start: -1 } }), {
        fetch,
        env: {},
      }),
    ).rejects.toThrow(/start/);
    await expect(
      fetchJsonApiSource(makeSpec({ pagination: { pageParam: "p", pageSize: 0 } }), {
        fetch,
        env: {},
      }),
    ).rejects.toThrow(/pageSize/);
    expect(calls).toHaveLength(0);
  });
});

describe("JSON API response cache", () => {
  test("cache keys are deterministic from method, URL, and body only", () => {
    const base = cacheKey({
      method: "GET",
      url: "https://api.example.test/rows",
      body: undefined,
    });
    expect(
      cacheKey({ method: "get", url: "https://api.example.test/rows", body: undefined }),
    ).toBe(base);
    expect(
      cacheKey({ method: "GET", url: "https://api.example.test/other", body: undefined }),
    ).not.toBe(base);
    expect(
      cacheKey({ method: "POST", url: "https://api.example.test/rows", body: '{"a":1}' }),
    ).not.toBe(
      cacheKey({ method: "POST", url: "https://api.example.test/rows", body: '{"a":2}' }),
    );
  });

  test("caches successful parseable responses without secrets and serves them offline", async () => {
    const dir = makeTempDir();
    const spec = makeSpec({
      jsonPath: "rows",
      headersEnv: { Authorization: "CACHE_TEST_TOKEN" },
    });
    const env = { CACHE_TEST_TOKEN: "cache-secret-value" };
    const { fetch, calls } = mockFetch(
      () =>
        new Response(
          JSON.stringify({ rows: [{ address: EVM_A, network: "eth", pnlUsd: 10 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const first = await fetchJsonApiSource(spec, { fetch, env, cache: { dir } });
    expect(first.candidates).toHaveLength(1);
    expect(calls).toHaveLength(1);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const cacheText = readFileSync(join(dir, files[0]!), "utf8");
    expect(cacheText).not.toContain("cache-secret-value");
    expect(cacheText).not.toContain("Authorization");
    expect(cacheText).not.toContain("CACHE_TEST_TOKEN");

    let secondFetchCalled = false;
    const failingFetch = (async () => {
      secondFetchCalled = true;
      throw new Error("network disabled");
    }) as unknown as typeof fetch;
    const second = await fetchJsonApiSource(spec, {
      fetch: failingFetch,
      env,
      cache: { dir },
    });
    expect(secondFetchCalled).toBe(false);
    expect(second.candidates).toHaveLength(1);
    expect(second.candidates[0]!.pnlUsd).toBe(10);
  });

  test("keeps fetched candidates when the cache cannot be written", async () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "cache-file");
    writeFileSync(cachePath, "not a directory", "utf8");
    const payload = { rows: [{ address: EVM_A, network: "eth", pnlUsd: 10 }] };
    const { fetch, calls } = mockFetch(
      () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const single = await fetchJsonApiSource(makeSpec({ jsonPath: "rows" }), {
      fetch,
      env: {},
      cache: { dir: cachePath },
    });
    expect(single.errors).toEqual([]);
    expect(single.candidates).toHaveLength(1);
    expect(single.candidates[0]).toMatchObject({ address: EVM_A, pnlUsd: 10 });

    const paged = await fetchJsonApiSource(
      makeSpec({ jsonPath: "rows", pagination: { pageParam: "page", start: 0, maxPages: 1 } }),
      { fetch, env: {}, cache: { dir: cachePath } },
    );
    expect(paged.errors).toEqual([]);
    expect(paged.candidates).toHaveLength(1);
    expect(paged.candidates[0]).toMatchObject({ address: EVM_A, pnlUsd: 10 });
    expect(calls).toHaveLength(2);
  });

  test("does not cache failed, invalid, or shape-invalid responses", async () => {
    const dir = makeTempDir();
    const cache = { dir };
    const httpFail = mockFetch(() => new Response("boom", { status: 503 }));
    await expect(
      fetchJsonApiSource(makeSpec(), { fetch: httpFail.fetch, env: {}, cache }),
    ).rejects.toThrow(/HTTP 503/);
    expect(readdirSync(dir)).toHaveLength(0);

    const invalidJson = mockFetch(
      () =>
        new Response("not json", { status: 200, headers: { "content-type": "text/plain" } }),
    );
    await expect(
      fetchJsonApiSource(makeSpec(), { fetch: invalidJson.fetch, env: {}, cache }),
    ).rejects.toThrow(/invalid JSON response/);
    expect(readdirSync(dir)).toHaveLength(0);

    const shapeBad = mockFetch(
      () =>
        new Response(JSON.stringify({ nope: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const result = await fetchJsonApiSource(makeSpec({ jsonPath: "rows" }), {
      fetch: shapeBad.fetch,
      env: {},
      cache,
    });
    expect(result.errors[0]!.message).toContain('jsonPath "rows" not found');
    expect(readdirSync(dir)).toHaveLength(0);
  });

  test("refetches corrupted and expired cache entries", async () => {
    const dir = makeTempDir();
    let now = 1_000_000;
    const cache = { dir, ttlSeconds: 60, now: () => now };
    const okBody = JSON.stringify({ rows: [{ address: EVM_A, network: "eth", pnlUsd: 5 }] });
    const first = mockFetch(
      () =>
        new Response(okBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await fetchJsonApiSource(makeSpec({ jsonPath: "rows" }), {
      fetch: first.fetch,
      env: {},
      cache,
    });
    const [file] = readdirSync(dir);
    writeFileSync(join(dir, file!), "{corrupt", "utf8");
    const second = mockFetch(
      () =>
        new Response(okBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const recovered = await fetchJsonApiSource(makeSpec({ jsonPath: "rows" }), {
      fetch: second.fetch,
      env: {},
      cache,
    });
    expect(second.calls).toHaveLength(1);
    expect(recovered.candidates).toHaveLength(1);

    now += 61_000;
    const third = mockFetch(
      () =>
        new Response(okBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await fetchJsonApiSource(makeSpec({ jsonPath: "rows" }), {
      fetch: third.fetch,
      env: {},
      cache,
    });
    expect(third.calls).toHaveLength(1);
  });
});
