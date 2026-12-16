import { describe, expect, test } from "bun:test";
import { classify } from "../src/stages/classify";
import { computeFeatures } from "../src/stages/features";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { LegRow, TradeRecord } from "../src/domain/types";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const TOKEN = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

interface TradeSpec {
  timestamp: number;
  volumeUsd: number;
  method: string;
  gasPrice: bigint;
}

function buildTrades(specs: TradeSpec[]): TradeRecord[] {
  return specs.map((spec, index) => {
    const txHash = parseTxHash(`0x${(index + 1).toString(16).padStart(64, "0")}`, "eth");
    const legs: LegRow[] = [
      {
        network: "eth",
        wallet: WALLET,
        txHash,
        blockNumber: 1000 + index,
        blockTimestamp: spec.timestamp,
        token: TOKEN as LegRow["token"],
        symbol: "WETH",
        decimals: 18,
        direction: "out",
        amountBaseUnits: BigInt(Math.round(spec.volumeUsd * 1e6)),
        usdValue: spec.volumeUsd,
      },
      {
        network: "eth",
        wallet: WALLET,
        txHash,
        blockNumber: 1000 + index,
        blockTimestamp: spec.timestamp,
        token: TOKEN as LegRow["token"],
        symbol: "WETH",
        decimals: 18,
        direction: "in",
        amountBaseUnits: BigInt(Math.round(spec.volumeUsd * 1e6)),
        usdValue: spec.volumeUsd,
      },
    ];
    return {
      network: "eth",
      wallet: WALLET,
      txHash,
      blockNumber: 1000 + index,
      blockTimestamp: spec.timestamp,
      source: "geckoterminal" as const,
      side: "buy" as const,
      method: spec.method,
      nonce: index,
      gasUsed: 100000n,
      gasLimit: 200000n,
      gasPrice: spec.gasPrice,
      feeUsd: null,
      feeNative: null,
      pairing: "paired",
      volumeUsd: spec.volumeUsd,
      legs,
    };
  });
}

describe("feature computation", () => {
  test("machine timing produces a low interval variation", () => {
    const trades = buildTrades(
      Array.from({ length: 20 }, (_, index) => ({
        timestamp: 1000 + index * 30,
        volumeUsd: 100,
        method: "run",
        gasPrice: 20_000_000_000n,
      })),
    );
    const features = computeFeatures(trades);
    expect(features.intervalCv).toBeLessThan(0.05);
    expect(features.sizeCv).toBe(0);
    expect(features.hourOfDayEntropy).toBeLessThan(0.35);
    expect(features.methodDiversity).toBe(1);
  });

  test("human timing produces a high interval variation", () => {
    const gaps = [0, 900, 120, 4000, 60, 9000, 45, 300, 7000, 2000, 30, 500, 8000, 90, 1500, 3600, 20, 6000, 400, 250];
    const trades = buildTrades(
      gaps.map((gap, index) => ({
        timestamp: 1000 + Math.round(gap * (index + 1) * 0.4),
        volumeUsd: 100 + index * 37,
        method: index % 3 === 0 ? "swap" : "transfer",
        gasPrice: BigInt(10_000_000_000 + index * 3_000_000_000),
      })),
    );
    const features = computeFeatures(trades);
    expect(features.intervalCv).toBeGreaterThan(0.35);
    expect(features.sizeCv).toBeGreaterThan(0.25);
  });
});

describe("classification", () => {
  test("a wallet with too little history gets the honest answer", () => {
    const trades = buildTrades([
      { timestamp: 1000, volumeUsd: 100, method: "run", gasPrice: 20_000_000_000n },
    ]);
    const verdict = classify(trades, "eth", WALLET);
    expect(verdict.classification).toBe("insufficient");
    expect(verdict.evidence[0].kind).toBe("thin-sample");
    expect(verdict.evidence.length).toBeGreaterThan(0);
  });

  test("a machine-like wallet is called a bot with named evidence", () => {
    const trades = buildTrades(
      Array.from({ length: 20 }, (_, index) => ({
        timestamp: 1000 + index * 30,
        volumeUsd: 100,
        method: "run",
        gasPrice: 20_000_000_000n,
      })),
    );
    const verdict = classify(trades, "eth", WALLET);
    expect(verdict.classification).toBe("bot");
    expect(verdict.confidence).toBeGreaterThan(0.5);
    expect(verdict.evidence.map((item) => item.kind)).toContain("interval-regularity");
    expect(verdict.evidence.map((item) => item.kind)).toContain("method-repetition");
    const supporting = verdict.evidence.filter((item) => item.direction === "bot");
    expect(supporting.map((item) => item.kind)).toContain("interval-regularity");
    expect(supporting.map((item) => item.kind)).toContain("method-repetition");
    expect(
      verdict.evidence
        .filter((item) => item.direction === "human")
        .every((item) => item.note.startsWith("Against that verdict:")),
    ).toBe(true);
    expect(verdict.ruleHypotheses.map((rule) => rule.kind)).toContain("method-repetition");
    expect(verdict.ruleHypotheses.find((rule) => rule.kind === "method-repetition")?.matchRate).toBe(1);
  });

  test("a human-like wallet is called human and still carries evidence", () => {
    const gaps = [0, 900, 120, 4000, 60, 9000, 45, 300, 7000, 2000, 30, 500, 8000, 90, 1500, 3600, 20, 6000, 400, 250];
    const trades = buildTrades(
      gaps.map((gap, index) => ({
        timestamp: 1000 + Math.round(gap * (index + 1) * 0.4),
        volumeUsd: 100 + index * 37,
        method: index % 3 === 0 ? "swap" : "transfer",
        gasPrice: BigInt(10_000_000_000 + index * 3_000_000_000),
      })),
    );
    const verdict = classify(trades, "eth", WALLET);
    expect(verdict.classification).toBe("human");
    expect(verdict.evidence.length).toBeGreaterThan(0);
    expect(verdict.evidence[0].direction).toBe("human");
  });
});

describe("a single impossible reading convicts on its own", () => {
  test("a wallet trading hundreds of times a day is a bot even when the timing varies", () => {
    // Twenty trades spread over an hour, with irregular gaps and sizes, but
    // at a rate no person reaches. One decisive reading must carry it.
    const trades = buildTrades(
      Array.from({ length: 20 }, (_, index) => ({
        timestamp: 1000 + index * 180 + (index % 3) * 47,
        volumeUsd: 100 + index * 13,
        method: index % 4 === 0 ? "swap" : "transfer",
        gasPrice: BigInt(10_000_000_000 + index * 900_000_000),
      })),
    );
    const verdict = classify(trades, "eth", WALLET);
    expect(verdict.classification).toBe("bot");
    expect(verdict.evidence.map((item) => item.kind)).toContain("trade-rate");
  });
});
