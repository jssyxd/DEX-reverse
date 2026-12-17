import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAddress } from "../src/domain/ids";
import { ChainHistory } from "../src/sources/chain-history";
import {
  fetchSolanaTokenMetadata,
  isLikelySpamToken,
  loadSolanaTokenMetadataFile,
  parseJupiterToken,
  tokenHasLiquidity,
  type SolanaTokenMetadata,
} from "../src/sources/solana-token-metadata";
import { Store } from "../src/store/store";
import { main, parseCliArgs } from "../tools/recon";

const MINT_A = "6exBe7DWtZrpJvwELS6tHFkp42LXY5qisxVeCZBipump";
const MINT_B = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT_C = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const POOL_A = "PoolA111111111111111111111111111111111111111";
const WALLET = "A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9";
const SIG = "2EMAPHUAv367itdcp4yHHj8Ms1Dt4oFU6MwC6Y3oVoqqHBaZpvrYdj55us2YYZhh8unvfQnVDGCR5aAKPAfVgug8";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "solana-meta-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function jupiterItem(mint: string, overrides: Record<string, unknown> = {}) {
  return {
    id: mint,
    symbol: "AAA",
    name: "Token A",
    decimals: 6,
    isVerified: true,
    liquidity: 5000,
    firstPool: { id: `pool-${mint}` },
    tags: ["verified"],
    ...overrides,
  };
}

function storedMeta(
  mint: string,
  overrides: Partial<SolanaTokenMetadata> = {},
): SolanaTokenMetadata {
  return {
    mint,
    symbol: "CACHED",
    name: "Cached Token",
    decimals: 6,
    isVerified: true,
    liquidityUsd: 9000,
    firstPoolId: `pool-${mint}`,
    tags: [],
    ...overrides,
  };
}

describe("parseJupiterToken", () => {
  test("normalizes a complete Jupiter item", () => {
    expect(
      parseJupiterToken({
        id: MINT_A,
        symbol: "TOK",
        name: "Token",
        decimals: 6,
        isVerified: true,
        liquidity: 1234.5,
        firstPool: { id: POOL_A },
        tags: ["verified", 42, "strict"],
      }),
    ).toEqual({
      mint: MINT_A,
      symbol: "TOK",
      name: "Token",
      decimals: 6,
      isVerified: true,
      liquidityUsd: 1234.5,
      firstPoolId: POOL_A,
      tags: ["verified", "strict"],
    });
  });

  test("malformed items without a mint are ignored", () => {
    expect(parseJupiterToken(null)).toBeNull();
    expect(parseJupiterToken("not an object")).toBeNull();
    expect(parseJupiterToken([])).toBeNull();
    expect(parseJupiterToken({})).toBeNull();
    expect(parseJupiterToken({ id: "" })).toBeNull();
    expect(parseJupiterToken({ id: "   " })).toBeNull();
    expect(parseJupiterToken({ id: 42 })).toBeNull();
  });

  test("bad optional fields degrade to null or defaults", () => {
    expect(
      parseJupiterToken({
        id: MINT_A,
        symbol: "",
        decimals: "6",
        liquidity: "5",
        isVerified: "yes",
        firstPool: { id: 7 },
        tags: "verified",
      }),
    ).toEqual({
      mint: MINT_A,
      symbol: null,
      name: null,
      decimals: null,
      isVerified: false,
      liquidityUsd: null,
      firstPoolId: null,
      tags: [],
    });
  });
});

describe("loadSolanaTokenMetadataFile", () => {
  test("loads and normalizes a cache file written by this module", () => {
    const dir = makeTempDir();
    const path = join(dir, "tokens.json");
    const meta = storedMeta(MINT_A);
    writeFileSync(
      path,
      JSON.stringify({ updatedAt: "2026-01-01T00:00:00.000Z", tokens: { [MINT_A]: meta } }),
      "utf8",
    );
    expect(loadSolanaTokenMetadataFile(path)).toEqual({ [MINT_A]: meta });
  });

  test("reports a clear error for a missing file", () => {
    const dir = makeTempDir();
    expect(() => loadSolanaTokenMetadataFile(join(dir, "missing.json"))).toThrow(
      /cannot read token metadata file .*missing\.json/,
    );
  });

  test("reports a clear error for invalid JSON and invalid shapes", () => {
    const dir = makeTempDir();
    const path = join(dir, "bad.json");

    writeFileSync(path, "{not json", "utf8");
    expect(() => loadSolanaTokenMetadataFile(path)).toThrow(/invalid JSON in token metadata file/);

    writeFileSync(path, JSON.stringify({ updatedAt: "now", tokens: [] }), "utf8");
    expect(() => loadSolanaTokenMetadataFile(path)).toThrow(/tokens must be an object/);

    writeFileSync(path, JSON.stringify({ tokens: {} }), "utf8");
    expect(() => loadSolanaTokenMetadataFile(path)).toThrow(/updatedAt must be a string/);

    writeFileSync(
      path,
      JSON.stringify({ updatedAt: "now", tokens: { [MINT_A]: "nope" } }),
      "utf8",
    );
    expect(() => loadSolanaTokenMetadataFile(path)).toThrow(/must be an object/);

    writeFileSync(
      path,
      JSON.stringify({ updatedAt: "now", tokens: { [MINT_A]: storedMeta(MINT_B) } }),
      "utf8",
    );
    expect(() => loadSolanaTokenMetadataFile(path)).toThrow(/invalid mint/);
  });
});

describe("liquidity and spam screening", () => {
  const base = storedMeta(MINT_A, { isVerified: false });

  test("a token has liquidity only with a first pool and positive finite USD liquidity", () => {
    expect(tokenHasLiquidity(base)).toBe(true);
    expect(tokenHasLiquidity({ ...base, liquidityUsd: 0 })).toBe(false);
    expect(tokenHasLiquidity({ ...base, liquidityUsd: -1 })).toBe(false);
    expect(tokenHasLiquidity({ ...base, liquidityUsd: Number.NaN })).toBe(false);
    expect(tokenHasLiquidity({ ...base, liquidityUsd: Number.POSITIVE_INFINITY })).toBe(false);
    expect(tokenHasLiquidity({ ...base, liquidityUsd: null })).toBe(false);
    expect(tokenHasLiquidity({ ...base, firstPoolId: null })).toBe(false);
    expect(tokenHasLiquidity(undefined)).toBe(false);
  });

  test("spam candidates need metadata, no liquidity, and no verification", () => {
    expect(isLikelySpamToken(undefined)).toBe(false);
    expect(isLikelySpamToken(base)).toBe(false);
    expect(isLikelySpamToken({ ...base, liquidityUsd: null })).toBe(true);
    expect(isLikelySpamToken({ ...base, firstPoolId: null })).toBe(true);
    expect(isLikelySpamToken({ ...base, liquidityUsd: 0 })).toBe(true);
    expect(isLikelySpamToken({ ...base, liquidityUsd: 0, isVerified: true })).toBe(false);
  });
});

describe("fetchSolanaTokenMetadata", () => {
  test("fetches a mint, picks the matching item, and writes the cache atomically", async () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "tokens.json");
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return jsonResponse([jupiterItem(MINT_B), jupiterItem(MINT_A)]);
    }) as unknown as typeof fetch;

    const result = await fetchSolanaTokenMetadata([MINT_A], {
      cachePath,
      fetchImpl,
      baseUrl: "https://example.test/",
    });

    expect(urls).toEqual([
      `https://example.test/tokens/v2/search?query=${encodeURIComponent(MINT_A)}`,
    ]);
    expect(result.fetched).toBe(1);
    expect(result.cached).toBe(0);
    expect(result.missing).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.tokens[MINT_A]?.symbol).toBe("AAA");
    expect(result.tokens[MINT_B]).toBeUndefined();

    const cache = JSON.parse(readFileSync(cachePath, "utf8")) as {
      updatedAt: string;
      tokens: Record<string, SolanaTokenMetadata>;
    };
    expect(typeof cache.updatedAt).toBe("string");
    expect(cache.tokens[MINT_A]?.mint).toBe(MINT_A);
    expect(readdirSync(dir)).toEqual(["tokens.json"]);
  });

  test("uses the Jupiter lite API by default", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return jsonResponse([jupiterItem(MINT_A)]);
    }) as unknown as typeof fetch;

    await fetchSolanaTokenMetadata([MINT_A], { fetchImpl });
    expect(urls).toEqual([
      `https://lite-api.jup.ag/tokens/v2/search?query=${encodeURIComponent(MINT_A)}`,
    ]);
  });

  test("reuses cached mints, dedupes requests, and preserves cached entries on write", async () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "tokens.json");
    writeFileSync(
      cachePath,
      JSON.stringify({
        updatedAt: "2026-01-01T00:00:00.000Z",
        tokens: { [MINT_A]: storedMeta(MINT_A) },
      }),
      "utf8",
    );
    const queried: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const mint = new URL(String(input)).searchParams.get("query");
      queried.push(mint ?? "");
      return jsonResponse([jupiterItem(MINT_B)]);
    }) as unknown as typeof fetch;

    const result = await fetchSolanaTokenMetadata([MINT_A, MINT_B, MINT_A], {
      cachePath,
      fetchImpl,
    });

    expect(queried).toEqual([MINT_B]);
    expect(result.cached).toBe(1);
    expect(result.fetched).toBe(1);
    expect(result.missing).toBe(0);
    expect(result.tokens[MINT_A]?.symbol).toBe("CACHED");
    expect(result.tokens[MINT_B]?.symbol).toBe("AAA");
    const stored = loadSolanaTokenMetadataFile(cachePath);
    expect(Object.keys(stored).sort()).toEqual([MINT_A, MINT_B].sort());
  });

  test("counts a missing mint and keeps going on HTTP, JSON, and network errors", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const mint = new URL(String(input)).searchParams.get("query");
      if (mint === MINT_A) return jsonResponse([]);
      if (mint === MINT_B) return new Response("not found", { status: 404 });
      if (mint === MINT_C) return new Response("<html>ok</html>", { status: 200 });
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const result = await fetchSolanaTokenMetadata(
      [MINT_A, MINT_B, MINT_C, "MintThatThrows1111111111111111111111111111"],
      { fetchImpl, retryDelayMs: 0 },
    );

    expect(result.fetched).toBe(0);
    expect(result.missing).toBe(4);
    expect(result.errors).toHaveLength(3);
    expect(result.errors.some((entry) => entry.includes(MINT_B) && entry.includes("404"))).toBe(true);
    expect(result.errors.some((entry) => entry.includes(MINT_C) && entry.includes("JSON"))).toBe(
      true,
    );
    expect(result.errors.some((entry) => entry.includes("network down"))).toBe(true);
  });

  test("propagates an invalid existing cache file", async () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "tokens.json");
    writeFileSync(cachePath, "{bad", "utf8");
    const fetchImpl = (async () => jsonResponse([])) as unknown as typeof fetch;
    await expect(
      fetchSolanaTokenMetadata([MINT_A], { cachePath, fetchImpl }),
    ).rejects.toThrow(/invalid JSON in token metadata file/);
  });

  test("bounds concurrent requests with the default concurrency of two", async () => {
    const mints = Array.from({ length: 8 }, (_, index) => `Mint${index}111111111111111111111111111111111`);
    let active = 0;
    const waiting: Array<() => void> = [];
    let maxActive = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const { promise, resolve } = Promise.withResolvers<void>();
      waiting.push(resolve);
      if (waiting.length === 2) {
        for (const release of waiting.splice(0)) release();
      }
      await promise;
      const mint = new URL(String(input)).searchParams.get("query") ?? "";
      active -= 1;
      return jsonResponse([jupiterItem(mint)]);
    }) as unknown as typeof fetch;

    const result = await fetchSolanaTokenMetadata(mints, { fetchImpl });
    expect(result.fetched).toBe(8);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(maxActive).toBeGreaterThan(1);
  });

  test("retries HTTP 429 with Retry-After, then succeeds", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }
      return jsonResponse([jupiterItem(MINT_A)]);
    }) as unknown as typeof fetch;

    const result = await fetchSolanaTokenMetadata([MINT_A], {
      fetchImpl,
      retryDelayMs: 0,
    });

    expect(calls).toBe(2);
    expect(result.fetched).toBe(1);
    expect(result.tokens[MINT_A]?.symbol).toBe("AAA");
    expect(result.errors).toEqual([]);
  });

  test("retries HTTP 5xx and network errors", async () => {
    const attempts: Record<string, number> = {};
    const fetchImpl = (async (input: string | URL | Request) => {
      const mint = new URL(String(input)).searchParams.get("query") ?? "";
      attempts[mint] = (attempts[mint] ?? 0) + 1;
      if (mint === MINT_A && attempts[mint] === 1) {
        return new Response("upstream error", { status: 502 });
      }
      if (mint === MINT_B && attempts[mint] === 1) {
        throw new Error("network down");
      }
      return jsonResponse([jupiterItem(mint)]);
    }) as unknown as typeof fetch;

    const result = await fetchSolanaTokenMetadata([MINT_A, MINT_B], {
      fetchImpl,
      retryDelayMs: 0,
    });

    expect(attempts).toEqual({ [MINT_A]: 2, [MINT_B]: 2 });
    expect(result.fetched).toBe(2);
    expect(result.errors).toEqual([]);
  });

  test("retries invalid JSON responses", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return new Response("<html>gateway</html>", { status: 200 });
      return jsonResponse([jupiterItem(MINT_A)]);
    }) as unknown as typeof fetch;

    const result = await fetchSolanaTokenMetadata([MINT_A], {
      fetchImpl,
      retryDelayMs: 0,
    });

    expect(calls).toBe(2);
    expect(result.fetched).toBe(1);
    expect(result.errors).toEqual([]);
  });

  test("does not retry 4xx responses other than 429", async () => {
    const attempts: Record<string, number> = {};
    const fetchImpl = (async (input: string | URL | Request) => {
      const mint = new URL(String(input)).searchParams.get("query") ?? "";
      attempts[mint] = (attempts[mint] ?? 0) + 1;
      if (mint === MINT_A) return new Response("not found", { status: 404 });
      return new Response("bad request", { status: 400 });
    }) as unknown as typeof fetch;

    const result = await fetchSolanaTokenMetadata([MINT_A, MINT_B], {
      fetchImpl,
      retryDelayMs: 0,
    });

    expect(attempts).toEqual({ [MINT_A]: 1, [MINT_B]: 1 });
    expect(result.errors).toHaveLength(2);
    expect(result.errors.every((entry) => entry.includes("HTTP 4"))).toBe(true);
  });

  test("records an error after exhausting retries and continues with other mints", async () => {
    const attempts: Record<string, number> = {};
    const fetchImpl = (async (input: string | URL | Request) => {
      const mint = new URL(String(input)).searchParams.get("query") ?? "";
      attempts[mint] = (attempts[mint] ?? 0) + 1;
      if (mint === MINT_A) return new Response("unavailable", { status: 503 });
      return jsonResponse([jupiterItem(mint)]);
    }) as unknown as typeof fetch;

    const result = await fetchSolanaTokenMetadata([MINT_A, MINT_B], {
      fetchImpl,
      retryDelayMs: 0,
      maxRetries: 2,
    });

    expect(attempts).toEqual({ [MINT_A]: 3, [MINT_B]: 1 });
    expect(result.fetched).toBe(1);
    expect(result.missing).toBe(1);
    expect(result.errors).toEqual([`${MINT_A}: HTTP 503`]);
    expect(result.tokens[MINT_B]?.symbol).toBe("AAA");
  });
});

describe("ChainHistory Solana metadata forwarding", () => {
  test("passes solanaTokenMetadata into the Solana adapter", async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (request.method === "getSignaturesForAddress") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: [{ signature: SIG, slot: 1, blockTime: 100, err: null }],
        });
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: {
          slot: 1,
          blockTime: 100,
          transaction: { message: { accountKeys: [{ pubkey: WALLET, signer: true }] } },
          meta: {
            preTokenBalances: [],
            postTokenBalances: [
              {
                mint: MINT_A,
                owner: WALLET,
                uiTokenAmount: { amount: "9", decimals: 6 },
              },
            ],
            preBalances: [],
            postBalances: [],
            fee: "5000",
          },
        },
      });
    }) as unknown as typeof fetch;
    const store = Store.open(":memory:");
    try {
      const history = new ChainHistory(store, {
        solanaTokenMetadata: { [MINT_A]: storedMeta(MINT_A, { symbol: "FWD" }) },
      });
      const page = await history.walletFlows("solana", parseAddress(WALLET, "solana"), null);
      expect(page.items[0]?.symbol).toBe("FWD");
    } finally {
      globalThis.fetch = previousFetch;
      store.close();
    }
  });
});

async function captureMain(argv: string[]): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const out: string[] = [];
  const err: string[] = [];
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await main(argv);
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

describe("recon CLI Solana metadata support", () => {
  test("parses --solana-metadata on history and the solana-metadata command", () => {
    const history = parseCliArgs([
      "history",
      "--network",
      "solana",
      "--addresses-file",
      "addresses.txt",
      "--db",
      "recon.db",
      "--out",
      "out",
      "--solana-metadata",
      "meta.json",
    ]);
    expect(history.flags["solana-metadata"]).toBe("meta.json");

    const metadata = parseCliArgs([
      "solana-metadata",
      "--out",
      "cache.json",
      "--mints",
      `${MINT_A},${MINT_B}`,
      "--mints-file",
      "mints.txt",
    ]);
    expect(metadata.command).toBe("solana-metadata");
    expect(metadata.flags).toMatchObject({
      out: "cache.json",
      mints: `${MINT_A},${MINT_B}`,
      "mints-file": "mints.txt",
    });
  });

  test("help lists the Solana metadata flag and command", async () => {
    const result = await captureMain(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--solana-metadata <path>");
    expect(result.stdout).toContain("solana-metadata --out");
  });

  test("history rejects a missing --solana-metadata file with a clear error", async () => {
    const dir = makeTempDir();
    const addresses = join(dir, "addresses.txt");
    writeFileSync(addresses, `${WALLET}\n`, "utf8");
    const result = await captureMain([
      "history",
      "--network",
      "solana",
      "--addresses-file",
      addresses,
      "--db",
      join(dir, "recon.db"),
      "--out",
      join(dir, "out"),
      "--solana-metadata",
      join(dir, "missing.json"),
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--solana-metadata");
    expect(result.stderr).toContain("missing.json");
    expect(existsSync(join(dir, "recon.db"))).toBe(false);
  });

  test("solana-metadata requires --out and at least one mint source", async () => {
    const dir = makeTempDir();
    const noOut = await captureMain(["solana-metadata", "--mints", MINT_A]);
    expect(noOut.code).toBe(1);
    expect(noOut.stderr).toContain("missing required flag --out");

    const noMints = await captureMain([
      "solana-metadata",
      "--out",
      join(dir, "cache.json"),
    ]);
    expect(noMints.code).toBe(1);
    expect(noMints.stderr).toContain("at least one mint");

    const missingFile = await captureMain([
      "solana-metadata",
      "--out",
      join(dir, "cache.json"),
      "--mints-file",
      join(dir, "nope.txt"),
    ]);
    expect(missingFile.code).toBe(1);
    expect(missingFile.stderr).toContain("nope.txt");
  });

  test("solana-metadata writes the cache and prints one JSON summary line", async () => {
    const dir = makeTempDir();
    const mintsFile = join(dir, "mints.txt");
    const out = join(dir, "cache.json");
    writeFileSync(mintsFile, `# comment\n${MINT_A}\n`, "utf8");
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const mint = new URL(String(input)).searchParams.get("query");
      if (mint === MINT_A) return jsonResponse([jupiterItem(MINT_A)]);
      if (mint === MINT_C) {
        return jsonResponse([
          jupiterItem(MINT_C, { liquidity: 0, firstPool: null, isVerified: false }),
        ]);
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;
    try {
      const result = await captureMain([
        "solana-metadata",
        "--out",
        out,
        "--mints",
        `${MINT_B},${MINT_A},${MINT_C}`,
        "--mints-file",
        mintsFile,
      ]);
      expect(result.code, result.stderr).toBe(0);
      const lines = result.stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toEqual({
        command: "solana-metadata",
        mints: 3,
        fetched: 2,
        cached: 0,
        missing: 1,
        spamCandidates: 1,
        errors: 0,
        out,
      });
    } finally {
      globalThis.fetch = previousFetch;
    }
    const stored = loadSolanaTokenMetadataFile(out);
    expect(stored[MINT_A]?.symbol).toBe("AAA");
    expect(stored[MINT_C]?.symbol).toBe("AAA");
  });
});
