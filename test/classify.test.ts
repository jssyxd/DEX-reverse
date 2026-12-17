import { describe, expect, test } from "bun:test";
import {
  ClassifyStage,
  classify,
  filterTradesForClassification,
} from "../src/stages/classify";
import { computeFeatures } from "../src/stages/features";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type {
  Address,
  LegRow,
  Network,
  TokenAddress,
  TradeRecord,
} from "../src/domain/types";
import { Store } from "../src/store/store";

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

const SOL_WALLET = parseAddress(
  "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
  "solana",
);
const SOL_BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
let nextCustomId = 1;

interface CustomLegSpec {
  direction: "in" | "out";
  amountBaseUnits: bigint;
  decimals?: number;
  symbol?: string | null;
  token?: TokenAddress | null;
  usdValue?: number | null;
}

interface CustomTradeSpec {
  network?: Network;
  wallet?: Address;
  timestamp?: number;
  method?: string | null;
  nonce?: number | null;
  feeNative?: bigint | null;
  gasPrice?: bigint | null;
  pairing?: "paired" | "partial" | "unknown";
  side?: "buy" | "sell" | null;
  volumeUsd?: number | null;
  legs: CustomLegSpec[];
}

function customTrade(spec: CustomTradeSpec): TradeRecord {
  const network = spec.network ?? "eth";
  const wallet = spec.wallet ?? WALLET;
  const id = nextCustomId++;
  const txHash =
    network === "solana"
      ? parseTxHash(
          `4${SOL_BASE58[id % SOL_BASE58.length]}${"5".repeat(86)}`,
          "solana",
        )
      : parseTxHash(`0x${id.toString(16).padStart(64, "0")}`, network);
  const timestamp = spec.timestamp ?? 1000;
  const legs: LegRow[] = spec.legs.map((leg) => ({
    network,
    wallet,
    txHash,
    blockNumber: 1000 + id,
    blockTimestamp: timestamp,
    token: leg.token ?? null,
    symbol: leg.symbol ?? "TOK",
    decimals: leg.decimals ?? 18,
    direction: leg.direction,
    amountBaseUnits: leg.amountBaseUnits,
    usdValue: leg.usdValue ?? null,
  }));
  return {
    network,
    wallet,
    txHash,
    blockNumber: 1000 + id,
    blockTimestamp: timestamp,
    source: "geckoterminal",
    side: spec.side ?? null,
    method: spec.method ?? null,
    nonce: spec.nonce ?? null,
    gasUsed: 100000n,
    gasLimit: 200000n,
    gasPrice: spec.gasPrice ?? null,
    feeUsd: null,
    feeNative: spec.feeNative ?? null,
    pairing: spec.pairing ?? "paired",
    volumeUsd: spec.volumeUsd ?? null,
    legs,
  };
}

function swapTrades(
  count: number,
  spec: Partial<CustomTradeSpec> = {},
): TradeRecord[] {
  return Array.from({ length: count }, (_, index) =>
    customTrade({
      method: "run",
      nonce: index,
      gasPrice: 20_000_000_000n,
      pairing: "paired",
      side: "buy",
      volumeUsd: 100,
      legs: [
        {
          direction: "out",
          amountBaseUnits: 10n ** 18n,
          decimals: 18,
          symbol: "WETH",
          token: TOKEN as TokenAddress,
          usdValue: 100,
        },
        {
          direction: "in",
          amountBaseUnits: 100n * 10n ** 6n,
          decimals: 6,
          symbol: "USDC",
          usdValue: 100,
        },
      ],
      ...spec,
      timestamp: spec.timestamp ?? 1000 + index * 30,
    }),
  );
}

function inboundTrade(
  index: number,
  spec: Partial<CustomTradeSpec> = {},
): TradeRecord {
  return customTrade({
    timestamp: 1000 + index * 30,
    method: null,
    nonce: null,
    feeNative: null,
    pairing: "partial",
    side: null,
    volumeUsd: 100,
    legs: [
      {
        direction: "in",
        amountBaseUnits: 10n ** 18n,
        decimals: 18,
        symbol: "AIRDROP",
        usdValue: 100,
      },
    ],
    ...spec,
  });
}

function solSwapTrades(count: number): TradeRecord[] {
  return Array.from({ length: count }, (_, index) =>
    customTrade({
      network: "solana",
      wallet: SOL_WALLET,
      timestamp: 1000 + index * 30,
      method: null,
      nonce: null,
      feeNative: 5_000n,
      gasPrice: null,
      pairing: "paired",
      volumeUsd: 100,
      legs: [
        {
          direction: "out",
          amountBaseUnits: 10n ** 6n,
          decimals: 6,
          symbol: "USDC",
          usdValue: 100,
        },
        {
          direction: "in",
          amountBaseUnits: 10n ** 9n,
          decimals: 9,
          symbol: "SOL",
          usdValue: 100,
        },
      ],
    }),
  );
}

describe("non-trading record exclusion", () => {
  test("default classification is unchanged and carries no excluded count", () => {
    const trades = Array.from({ length: 20 }, (_, index) => inboundTrade(index));
    const implicit = classify(trades, "eth", WALLET);
    const explicit = classify(trades, "eth", WALLET, {
      excludeNonTrading: false,
    });
    expect(implicit.classification).toBe(explicit.classification);
    expect(implicit.confidence).toBe(explicit.confidence);
    expect(implicit.features).toEqual(explicit.features);
    expect(implicit.classification).not.toBe("insufficient");
    expect("excludedTrades" in implicit).toBe(false);
  });

  test("an airdrop-only wallet is insufficient once non-trading records are excluded", () => {
    const trades = Array.from({ length: 20 }, (_, index) => inboundTrade(index));
    const verdict = classify(trades, "eth", WALLET, {
      excludeNonTrading: true,
    });
    expect(verdict.classification).toBe("insufficient");
    expect(verdict.features.tradeCount).toBe(0);
    expect(verdict.excludedTrades).toBe(20);
    expect(verdict.evidence[0]?.kind).toBe("thin-sample");
  });

  test("a real swap wallet is unaffected by the filter", () => {
    const trades = swapTrades(20);
    const baseline = classify(trades, "eth", WALLET);
    const filtered = classify(trades, "eth", WALLET, {
      excludeNonTrading: true,
    });
    expect(filtered.classification).toBe(baseline.classification);
    expect(filtered.confidence).toBe(baseline.confidence);
    expect(filtered.features).toEqual(baseline.features);
    expect(filtered.excludedTrades).toBe(0);
    expect(filtered.classification).toBe("bot");
  });

  test("dust trades are excluded while paired trades with real amounts remain", () => {
    const trades = swapTrades(12, {
      legs: [
        {
          direction: "out",
          amountBaseUnits: 1n,
          decimals: 18,
          symbol: "WETH",
          usdValue: 100,
        },
        {
          direction: "in",
          amountBaseUnits: 1n,
          decimals: 18,
          symbol: "USDC",
          usdValue: 100,
        },
      ],
    });
    const verdict = classify(trades, "eth", WALLET, {
      excludeNonTrading: true,
    });
    expect(verdict.classification).toBe("insufficient");
    expect(verdict.excludedTrades).toBe(12);
    expect(classify(trades, "eth", WALLET).classification).not.toBe(
      "insufficient",
    );
  });

  test("dust uses the 1e-6 human limit, needs every leg, and does not mutate input", () => {
    const atLimit = customTrade({
      legs: [
        {
          direction: "in",
          amountBaseUnits: 1_000_000n,
          decimals: 12,
          symbol: "AT",
        },
      ],
    });
    const above = customTrade({
      method: "swap",
      nonce: 1,
      legs: [
        {
          direction: "in",
          amountBaseUnits: 1_000_001n,
          decimals: 12,
          symbol: "ABOVE",
        },
      ],
    });
    const mixed = customTrade({
      legs: [
        {
          direction: "in",
          amountBaseUnits: 1n,
          decimals: 18,
          symbol: "DUST",
        },
        {
          direction: "out",
          amountBaseUnits: 10n ** 18n,
          decimals: 18,
          symbol: "REAL",
        },
      ],
    });
    const input = [atLimit, above, mixed];
    const result = filterTradesForClassification(input, "eth");
    expect(result.excludedTrades).toBe(1);
    expect(result.map((trade) => trade.txHash)).toEqual([
      above.txHash,
      mixed.txHash,
    ]);
    expect(input).toHaveLength(3);
  });

  test("EVM passive inbound is kept when method, nonce, or fee is present", () => {
    const cases = [
      inboundTrade(1, { feeNative: 21_000n }),
      inboundTrade(2, { nonce: 7 }),
      inboundTrade(3, { method: "claim" }),
    ];
    const result = filterTradesForClassification(cases, "eth");
    expect(result.excludedTrades).toBe(0);
    expect(result).toHaveLength(3);
  });

  test("Solana missing method does not exclude paired swaps", () => {
    const swaps = solSwapTrades(15);
    const airdrops = Array.from({ length: 10 }, (_, index) =>
      inboundTrade(index, {
        network: "solana",
        wallet: SOL_WALLET,
        feeNative: 5_000n,
      }),
    );
    const result = filterTradesForClassification([...swaps, ...airdrops], "solana");
    expect(result.excludedTrades).toBe(10);
    expect(result).toHaveLength(15);
    const verdict = classify([...swaps, ...airdrops], "solana", SOL_WALLET, {
      excludeNonTrading: true,
    });
    expect(verdict.classification).not.toBe("insufficient");
    expect(verdict.features.tradeCount).toBe(15);
  });

  test("Solana inbound needs method or nonce; fee alone is not active evidence", () => {
    const paidOnly = inboundTrade(1, {
      network: "solana",
      wallet: SOL_WALLET,
      feeNative: 5_000n,
    });
    const named = inboundTrade(2, {
      network: "solana",
      wallet: SOL_WALLET,
      method: "Jupiter",
      feeNative: 5_000n,
    });
    const nonced = inboundTrade(3, {
      network: "solana",
      wallet: SOL_WALLET,
      nonce: 1,
      feeNative: 5_000n,
    });
    const result = filterTradesForClassification(
      [paidOnly, named, nonced],
      "solana",
    );
    expect(result.excludedTrades).toBe(1);
    expect(result.map((trade) => trade.txHash)).toEqual([
      named.txHash,
      nonced.txHash,
    ]);
  });

  test("ClassifyStage.run forwards excludeNonTrading to classify", () => {
    const store = Store.open(":memory:");
    try {
      const trades = Array.from({ length: 15 }, (_, index) =>
        inboundTrade(index),
      );
      for (const trade of trades) {
        store.upsertTrade({
          network: trade.network,
          wallet: trade.wallet,
          txHash: trade.txHash,
          blockNumber: trade.blockNumber,
          blockTimestamp: trade.blockTimestamp,
          source: trade.source,
          method: trade.method,
          nonce: trade.nonce,
          feeNative: trade.feeNative,
          feeUsd: trade.feeUsd,
          volumeUsd: trade.volumeUsd,
          side: trade.side,
        });
        for (const leg of trade.legs) {
          store.upsertLeg({
            network: leg.network,
            wallet: leg.wallet,
            txHash: leg.txHash,
            direction: leg.direction,
            token: leg.token,
            symbol: leg.symbol,
            decimals: leg.decimals,
            amountBaseUnits: leg.amountBaseUnits,
            usdValue: leg.usdValue,
          });
        }
      }
      const stage = new ClassifyStage(store);
      const baseline = stage.run("eth", WALLET);
      expect(baseline.classification).not.toBe("insufficient");
      const filtered = stage.run("eth", WALLET, { excludeNonTrading: true });
      expect(filtered.classification).toBe("insufficient");
      expect(filtered.excludedTrades).toBe(15);
      expect(filtered.features.tradeCount).toBe(0);
    } finally {
      store.close();
    }
  });
});
