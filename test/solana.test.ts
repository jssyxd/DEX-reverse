import { describe, expect, test } from "bun:test";
import { parseAddress } from "../src/domain/ids";
import {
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
});
