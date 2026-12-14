import { describe, expect, test } from "bun:test";
import { humanAmountToBaseUnits } from "../src/sources/adapters";
import { isFeePayer, SolanaHistory } from "../src/sources/solana";
import { formatHumanAmount, toCsv, tradeToCsvRows } from "../src/export/tx-csv";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { TradeRecord } from "../src/domain/types";

const SOL_WALLET = parseAddress("A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9", "solana");

describe("humanAmountToBaseUnits", () => {
  test("scales a decimal to base units with padding for truncated zeros", () => {
    expect(humanAmountToBaseUnits("0.004914562", 9)).toBe(4914562n);
    expect(humanAmountToBaseUnits("208583.483351", 6)).toBe(208583483351n);
    expect(humanAmountToBaseUnits("0.00105917", 9)).toBe(1059170n);
  });

  test("returns 0n for an unreadable amount", () => {
    expect(humanAmountToBaseUnits(null, 9)).toBe(0n);
    expect(humanAmountToBaseUnits("", 9)).toBe(0n);
    expect(humanAmountToBaseUnits("abc", 9)).toBe(0n);
    expect(humanAmountToBaseUnits("1.5", 0)).toBe(0n);
  });
});

describe("isFeePayer", () => {
  test("is true only for the first signer key", () => {
    expect(isFeePayer([{ pubkey: "wallet", signer: true }], "wallet")).toBe(true);
    expect(isFeePayer([{ pubkey: "wallet", signer: false }], "wallet")).toBe(false);
    expect(isFeePayer([{ pubkey: "other", signer: true }], "wallet")).toBe(false);
    expect(isFeePayer("wallet", "wallet")).toBe(false);
  });
});

describe("native SOL fee subtraction", () => {
  function transaction(fee: number, pre: number, post: number): Record<string, unknown> {
    return {
      result: {
        slot: 100,
        blockTime: 1000,
        transaction: {
          message: {
            accountKeys: [{ pubkey: SOL_WALLET as string, signer: true, writable: true }],
          },
        },
        meta: {
          preTokenBalances: [],
          postTokenBalances: [],
          preBalances: [pre],
          postBalances: [post],
          fee,
          computeUnitsConsumed: 100,
        },
      },
    };
  }

  async function flowsFor(raw: Record<string, unknown>) {
    const history = new SolanaHistory({
      call: async (method: string) => {
        if (method === "getSignaturesForAddress") {
          return {
            result: [{
              signature: "2EMAPHUAv367itdcp4yHHj8Ms1Dt4oFU6MwC6Y3oVoqqHBaZpvrYdj55us2YYZhh8unvfQnVDGCR5aAKPAfVgug8",
              slot: 100,
              blockTime: 1000,
              err: null,
            }],
          };
        }
        return raw;
      },
    });
    return history.walletFlows("solana", SOL_WALLET, null);
  }

  test("an out movement by the fee payer excludes the fee", async () => {
    // pre 1000, post 997 = 3 lamports out, of which 1 is the fee.
    const page = await flowsFor(transaction(1, 1000, 997));
    const native = page.items.find((flow) => flow.token === null);
    expect(native?.direction).toBe("out");
    expect(native?.amountBaseUnits).toBe(2n);
  });

  test("a fee-only transaction is not a movement", async () => {
    const page = await flowsFor(transaction(1, 100, 99));
    expect(page.items).toHaveLength(0);
  });
});

describe("CSV export", () => {
  const wallet = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
  const txHash = parseTxHash(
    "0x" + "1".padStart(64, "0"),
    "eth",
  );

  const trade: TradeRecord = {
    network: "eth",
    wallet,
    txHash,
    blockNumber: 1000,
    blockTimestamp: 1700000000,
    source: "geckoterminal",
    side: "buy",
    method: "swap",
    nonce: 1,
    gasUsed: 100000n,
    gasLimit: 200000n,
    gasPrice: 20_000_000_000n,
    feeUsd: 1.5,
    feeNative: 2_000_000_000_000_000n,
    pairing: "paired",
    volumeUsd: 100,
    legs: [
      {
        network: "eth",
        wallet,
        txHash,
        blockNumber: 1000,
        blockTimestamp: 1700000000,
        token: null,
        symbol: null,
        decimals: 9,
        direction: "out",
        amountBaseUnits: 4_914_562n,
        usdValue: 100,
      },
    ],
  };

  test("a trade flattens into one row per leg", () => {
    const rows = tradeToCsvRows(trade);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.direction).toBe("out");
    expect(rows[0]?.token).toBe("<native>");
    expect(rows[0]?.amountHuman).toBe("0.004914562");
  });

  test("the CSV text carries a header and the row", () => {
    const csv = toCsv(tradeToCsvRows(trade));
    expect(csv).toContain("network,address,tx_hash");
    expect(csv).toContain("0.004914562");
    expect(csv.split("\n").length).toBeGreaterThanOrEqual(2);
  });

  test("formatHumanAmount drops trailing zeros", () => {
    expect(formatHumanAmount(208583483351n, 6)).toBe("208583.483351");
    expect(formatHumanAmount(1059170n, 9)).toBe("0.00105917");
  });
});
