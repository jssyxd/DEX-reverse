import { describe, expect, test } from "bun:test";
import { reconstructPositions, measurePositionHabit } from "../src/domain/positions";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { LegRow, TradeRecord } from "../src/domain/types";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const TOKEN = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as LegRow["token"];

function leg(
  txHash: TradeRecord["txHash"],
  timestamp: number,
  direction: "in" | "out",
  amount: number,
): LegRow {
  return {
    network: "eth",
    wallet: WALLET,
    txHash,
    blockNumber: 0,
    blockTimestamp: timestamp,
    token: TOKEN,
    symbol: null,
    decimals: 18,
    direction,
    amountBaseUnits: BigInt(amount),
    usdValue: null,
  };
}

function trade(index: number, timestamp: number, legs: LegRow[]): TradeRecord {
  const txHash = parseTxHash(`0x${(index + 1).toString(16).padStart(64, "0")}`, "eth");
  return {
    network: "eth",
    wallet: WALLET,
    txHash,
    blockNumber: 0,
    blockTimestamp: timestamp,
    source: "geckoterminal",
    side: null,
    method: null,
    nonce: null,
    gasUsed: null,
    gasLimit: null,
    gasPrice: null,
    feeUsd: null,
    feeNative: null,
    pairing: "paired",
    volumeUsd: null,
    legs,
  };
}

describe("reconstructPositions", () => {
  test("one in and one out is a single round trip", () => {
    const trades = [
      trade(1, 1000, [leg("" as never, 1000, "in", 100)]),
      trade(2, 2000, [leg("" as never, 2000, "out", 100)]),
    ];
    const positions = reconstructPositions(trades);
    expect(positions).toHaveLength(1);
    expect(positions[0]?.holdingSeconds).toBe(1000);
    expect(positions[0]?.adds).toBe(1);
  });

  test("an in-leg while open is an add", () => {
    const trades = [
      trade(1, 1000, [leg("" as never, 1000, "in", 100)]),
      trade(2, 1500, [leg("" as never, 1500, "in", 50)]),
      trade(3, 3000, [leg("" as never, 3000, "out", 150)]),
    ];
    const positions = reconstructPositions(trades);
    expect(positions).toHaveLength(1);
    expect(positions[0]?.adds).toBe(2);
    expect(positions[0]?.holdingSeconds).toBe(2000);
  });

  test("an unclosed position still counts with a null close", () => {
    const trades = [trade(1, 1000, [leg("" as never, 1000, "in", 100)])];
    const positions = reconstructPositions(trades);
    expect(positions).toHaveLength(1);
    expect(positions[0]?.closedAt).toBeNull();
    expect(positions[0]?.holdingSeconds).toBeNull();
  });

  test("different tokens are independent round trips", () => {
    const other = "0x6b175474e89094c44da98b954eedeac495271d0f" as LegRow["token"];
    const trades = [
      trade(1, 1000, [
        { ...leg("" as never, 1000, "in", 100), token: TOKEN },
        { ...leg("" as never, 1000, "in", 200), token: other },
      ]),
      trade(2, 2000, [{ ...leg("" as never, 2000, "out", 100), token: TOKEN }]),
    ];
    const positions = reconstructPositions(trades);
    expect(positions).toHaveLength(2);
    const closed = positions.filter((position) => position.holdingSeconds !== null);
    expect(closed).toHaveLength(1);
  });
});

describe("measurePositionHabit", () => {
  test("an add-heavy wallet reports the add ratio", () => {
    const trades = [
      trade(1, 1000, [leg("" as never, 1000, "in", 100)]),
      trade(2, 1500, [leg("" as never, 1500, "in", 50)]),
      trade(3, 3000, [leg("" as never, 3000, "out", 150)]),
    ];
    const habit = measurePositionHabit(reconstructPositions(trades));
    expect(habit.positionCount).toBe(1);
    expect(habit.addToPositionRatio).toBe(1);
    expect(habit.holdingTimeMedianSeconds).toBe(2000);
  });
});
