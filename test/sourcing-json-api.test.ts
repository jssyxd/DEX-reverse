import { describe, expect, test } from "bun:test";
import {
  fetchJsonApiSource,
  JsonApiError,
  parseJsonApiPayload,
} from "../src/sourcing/json-api-adapter";
import type { JsonApiSpec } from "../src/sourcing/types";

const EVM_A = "0x5b43453fce04b92e190f391a83136bfbecedefd1";
const EVM_A_UPPER = "0x5B43453FCE04B92E190F391A83136BFBECEDEFD1";
const SOL_A = "So11111111111111111111111111111111111111112";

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
