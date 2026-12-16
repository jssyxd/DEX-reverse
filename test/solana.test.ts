import { describe, expect, test } from "bun:test";
import { parseAddress } from "../src/domain/ids";
import {
  defaultRpcCall,
  SolanaHistory,
  parseCursor,
  parseSignatureEntry,
  parseTransactionBalances,
  serializeCursor,
} from "../src/sources/solana";

describe("Solana parsers", () => {
  test("a base58 address parses for solana and not for evm", () => {
    const wallet = parseAddress("A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9", "solana");
    expect(wallet as string).toBe("A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9");
    expect(() => parseAddress("A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9", "eth")).toThrow();
  });

  test("a 0x address parses for evm and not for solana", () => {
    expect(parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth") as string)
      .toBe("0x5b43453fce04b92e190f391a83136bfbecedefd1");
    expect(() => parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "solana")).toThrow();
  });

  test("the cursor is the before signature", () => {
    const sig = "2EMAPHUAv367itdcp4yHHj8Ms1Dt4oFU6MwC6Y3oVoqqHBaZpvrYdj55us2YYZhh8unvfQnVDGCR5aAKPAfVgug8";
    expect(serializeCursor(sig)).toBe(sig);
    expect(parseCursor(sig)).toBe(sig);
    expect(parseCursor(null)).toBeNull();
  });

  test("a signature entry with an error is still parsed, the caller decides to skip it", () => {
    const entry = parseSignatureEntry({
      signature: "2EMAPHUAv367itdcp4yHHj8Ms1Dt4oFU6MwC6Y3oVoqqHBaZpvrYdj55us2YYZhh8unvfQnVDGCR5aAKPAfVgug8",
      slot: 10,
      blockTime: 100,
      err: "some error",
    });
    expect(entry?.err).not.toBeNull();
    expect(entry?.signature).toContain("2EMAPH");
  });

  test("token balances diff into movements with base units", () => {
    const raw = {
      result: {
        slot: 481419666,
        blockTime: 1797252322,
        transaction: { message: { accountKeys: [{ pubkey: "WALLET" }] } },
        meta: {
          preTokenBalances: [],
          postTokenBalances: [
            { mint: "6exBe7DWtZrpJvwELS6tHFkp42LXY5qisxVeCZBipump", owner: "WALLET",
              uiTokenAmount: { amount: "208583483351", decimals: 6 } },
          ],
          preBalances: [100],
          postBalances: [99],
        },
      },
    };
    const parsed = parseTransactionBalances(raw, "WALLET", "SIG");
    expect(parsed).not.toBeNull();
    expect(parsed?.post[0]?.amount).toBe("208583483351");
    expect(parsed?.post[0]?.decimals).toBe(6);
    // native lamports: the diff is 1 lamport out.
    expect(parsed?.preLamports).toBe(100n);
    expect(parsed?.postLamports).toBe(99n);
  });

  test("RPC errors reject instead of returning an empty exhausted page", async () => {
    const wallet = parseAddress("A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9", "solana");
    const history = new SolanaHistory({
      call: async () => ({ error: { code: -32000, message: "rate limited" } }),
    });
    await expect(history.walletFlows("solana", wallet, null)).rejects.toThrow(
      /getSignaturesForAddress failed/,
    );
  });

  test("the same signature is memoized per wallet, not across wallets", async () => {
    const walletA = parseAddress("A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9", "solana");
    const walletB = parseAddress("6nmh4zotwfx1t5jo1b2FE3mpBL1JNGJxGmCgc1V4GrLH", "solana");
    const sig = "2EMAPHUAv367itdcp4yHHj8Ms1Dt4oFU6MwC6Y3oVoqqHBaZpvrYdj55us2YYZhh8unvfQnVDGCR5aAKPAfVgug8";
    let calls = 0;
    const history = new SolanaHistory({
      pageSize: 1000,
      call: async (method) => {
        if (method === "getSignaturesForAddress") {
          return { result: [{ signature: sig, slot: 1, blockTime: 100, err: null }] };
        }
        calls += 1;
        return {
          result: {
            slot: 1,
            blockTime: 100,
            transaction: { message: { accountKeys: [] } },
            meta: { preTokenBalances: [], postTokenBalances: [], fee: "4000" },
          },
        };
      },
    });
    await history.walletFlows("solana", walletA, null);
    await history.walletFlows("solana", walletB, null);
    expect(calls).toBe(2);
  });
});

describe("Solana fallback transport", () => {
  test("SOLANA_PAGE_SIZE bounds the signature page request", async () => {
    const previous = process.env.SOLANA_PAGE_SIZE;
    process.env.SOLANA_PAGE_SIZE = "50";
    let requestedLimit: unknown;
    try {
      const history = new SolanaHistory({
        call: async (method, params) => {
          if (method === "getSignaturesForAddress") {
            requestedLimit = (params[1] as { limit?: unknown }).limit;
            return { result: [] };
          }
          return { result: null };
        },
      });
      await history.walletFlows(
        "solana",
        parseAddress("A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9", "solana"),
        null,
      );
    } finally {
      if (previous === undefined) delete process.env.SOLANA_PAGE_SIZE;
      else process.env.SOLANA_PAGE_SIZE = previous;
    }
    expect(requestedLimit).toBe(50);
  });

  test("a rate-limited mirror stays out of the way on the next call", async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      const body = url.includes("one.example")
        ? { error: { code: 429, message: "too many requests" } }
        : { result: [] };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const call = defaultRpcCall(["https://one.example", "https://two.example"]);
      await call("getSignaturesForAddress", []);
      calls.length = 0;
      await call("getSignaturesForAddress", []);
      expect(calls).toEqual(["https://two.example"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
