import { describe, expect, test } from "bun:test";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type {
  Address,
  Network,
  TokenAddress,
  TradeRecord,
  TxHash,
} from "../src/domain/types";
import type { PriceLookup } from "../src/recon/enrich";
import {
  analyzeDataRequirements,
  hasActiveTransactionEvidence,
  isClearlyNonTradingTrade,
  renderRequirementsMarkdown,
  screenWallets,
} from "../src/recon/requirements";
import { Store } from "../src/store/store";

const W1 = parseAddress(`0x${"1".repeat(40)}`, "eth");
const W2 = parseAddress(`0x${"2".repeat(40)}`, "eth");
const W3 = parseAddress(`0x${"3".repeat(40)}`, "eth");

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as TokenAddress;
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as TokenAddress;
const LONG_A = "0x1111111111111111111111111111111111111111" as TokenAddress;
const LONG_B = "0x2222222222222222222222222222222222222222" as TokenAddress;
const LONG_C = "0x3333333333333333333333333333333333333333" as TokenAddress;
const LONG_D = "0x4444444444444444444444444444444444444444" as TokenAddress;
const LONG_E = "0x5555555555555555555555555555555555555555" as TokenAddress;

const BACKFILL_SCRIPT =
  "/home/da/桌面/iflow/database/scripts/fetch_recon_market_history.py";

function tx(n: number): TxHash {
  return parseTxHash(`0x${n.toString(16).padStart(64, "0")}`, "eth");
}

interface LegSeed {
  direction: "in" | "out";
  token: TokenAddress | null;
  symbol: string | null;
  decimals?: number;
  usdValue?: number | null;
}

interface TradeSeed {
  n: number;
  ts?: number;
  method?: string | null;
  nonce?: number | null;
  feeNative?: bigint | null;
  legs: LegSeed[];
}

function seedTrade(
  store: Store,
  wallet: Address,
  seed: TradeSeed,
  network: Network = "eth",
): TxHash {
  const hash = tx(seed.n);
  store.upsertTrade({
    network,
    wallet,
    txHash: hash,
    blockNumber: 100 + seed.n,
    blockTimestamp: seed.ts ?? 1000,
    source: "etherscan",
    method: seed.method ?? null,
    nonce: seed.nonce ?? null,
    feeNative: seed.feeNative ?? null,
    feeUsd: null,
    volumeUsd: null,
    side: null,
  });
  for (const leg of seed.legs) {
    store.upsertLeg({
      network,
      wallet,
      txHash: hash,
      direction: leg.direction,
      token: leg.token,
      symbol: leg.symbol,
      decimals: leg.decimals ?? 18,
      amountBaseUnits: 10n ** 6n,
      usdValue: leg.usdValue ?? null,
    });
  }
  return hash;
}

const SOL_WALLET = parseAddress(
  "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
  "solana",
);
const SOL_BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function solTx(n: number): TxHash {
  return parseTxHash(
    `4${SOL_BASE58[n % SOL_BASE58.length]}${"5".repeat(86)}`,
    "solana",
  );
}

function seedSolTrade(
  store: Store,
  n: number,
  kind: "paired" | "inOnly",
): void {
  const hash = solTx(n);
  store.upsertTrade({
    network: "solana",
    wallet: SOL_WALLET,
    txHash: hash,
    blockNumber: 100 + n,
    blockTimestamp: 1500,
    source: "solana",
    method: null,
    nonce: null,
    feeNative: 5_000n,
  });
  const legs =
    kind === "paired"
      ? [
          { direction: "in" as const, symbol: "SOL" },
          { direction: "out" as const, symbol: "USDC" },
        ]
      : [{ direction: "in" as const, symbol: "SOL" }];
  for (const leg of legs) {
    store.upsertLeg({
      network: "solana",
      wallet: SOL_WALLET,
      txHash: hash,
      direction: leg.direction,
      token: null,
      symbol: leg.symbol,
      decimals: 9,
      amountBaseUnits: 1_000n,
      usdValue: null,
    });
  }
}

function fakePrices(lookup: (asset: string, ts: number) => number | null): PriceLookup {
  return { priceAt: lookup };
}

describe("wallet screening", () => {
  test("counts paired/in-only/out-only and classifies per D29, side-independently", () => {
    const store = Store.open(":memory:");
    try {
      for (let i = 1; i <= 10; i++) {
        const reversed = i % 2 === 0;
        seedTrade(store, W1, {
          n: i,
          ts: 1500,
          method: "swap",
          legs: reversed
            ? [
                { direction: "in", token: LONG_A, symbol: "LONG" },
                { direction: "out", token: USDC, symbol: "USDC", decimals: 6 },
              ]
            : [
                { direction: "in", token: USDC, symbol: "USDC", decimals: 6 },
                { direction: "out", token: LONG_A, symbol: "LONG" },
              ],
        });
      }

      seedTrade(store, W2, {
        n: 101,
        ts: 1500,
        legs: [{ direction: "in", token: LONG_A, symbol: "https://claim-a.io" }],
      });
      seedTrade(store, W2, {
        n: 102,
        ts: 1500,
        legs: [{ direction: "in", token: LONG_B, symbol: "AIRDROP" }],
      });
      seedTrade(store, W2, {
        n: 103,
        ts: 1500,
        legs: [{ direction: "in", token: LONG_C, symbol: "SPAMTOKEN" }],
      });
      seedTrade(store, W2, {
        n: 104,
        ts: 1500,
        feeNative: 1_000n,
        legs: [{ direction: "in", token: LONG_D, symbol: "visit t.me/foo" }],
      });

      seedTrade(store, W3, {
        n: 201,
        ts: 1500,
        method: "swap",
        legs: [
          { direction: "in", token: USDC, symbol: "USDC", decimals: 6 },
          { direction: "out", token: LONG_A, symbol: "LONG" },
        ],
      });
      // Outside the window; must not be counted.
      seedTrade(store, W3, {
        n: 202,
        ts: 500,
        legs: [{ direction: "in", token: LONG_A, symbol: "AIRDROID" }],
      });

      const screenings = screenWallets(store, "eth", [W1, W2, W3], 1000, 2000);
      expect(screenings).toHaveLength(3);

      const [s1, s2, s3] = screenings;
      expect(s1).toEqual({
        wallet: W1,
        records: 10,
        pairedSwaps: 10,
        inOnly: 0,
        outOnly: 0,
        activeTxCount: 10,
        pairedRatio: 1,
        activeRatio: 1,
        suspiciousAirdropCount: 0,
        classification: "trader_candidate",
      });
      expect(s2).toEqual({
        wallet: W2,
        records: 4,
        pairedSwaps: 0,
        inOnly: 4,
        outOnly: 0,
        activeTxCount: 1,
        pairedRatio: 0,
        activeRatio: 0.25,
        suspiciousAirdropCount: 3,
        classification: "airdrop_noise",
      });
      expect(s3).toEqual({
        wallet: W3,
        records: 1,
        pairedSwaps: 1,
        inOnly: 0,
        outOnly: 0,
        activeTxCount: 1,
        pairedRatio: 1,
        activeRatio: 1,
        suspiciousAirdropCount: 0,
        classification: "low_activity",
      });

      const report = analyzeDataRequirements(store, "eth", [W1, W2, W3], 1000, 2000, {
        nowSec: 12345,
      });
      expect(report.generatedAtSec).toBe(12345);
      expect(report.summary.wallets).toBe(3);
      expect(report.summary.traderCandidates).toBe(1);
      expect(report.summary.airdropNoise).toBe(1);
      expect(report.summary.lowActivity).toBe(1);
    } finally {
      store.close();
    }
  });

  test("Solana activeTxCount ignores feeNative only until program/method metadata exists", () => {
    const store = Store.open(":memory:");
    try {
      const solWallet = parseAddress(
        "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
        "solana",
      );
      const solTx = parseTxHash("5".repeat(88), "solana");
      store.upsertTrade({
        network: "solana",
        wallet: solWallet,
        txHash: solTx,
        blockNumber: 10,
        blockTimestamp: 1500,
        source: "solana",
        method: null,
        nonce: null,
        feeNative: 5_000n,
      });
      store.upsertLeg({
        network: "solana",
        wallet: solWallet,
        txHash: solTx,
        direction: "in",
        token: null,
        symbol: "SOL",
        decimals: 9,
        amountBaseUnits: 1_000n,
        usdValue: null,
      });
      const solana = screenWallets(store, "solana", [solWallet], 1000, 2000)[0]!;
      expect(solana.records).toBe(1);
      expect(solana.activeTxCount).toBe(0);

      seedTrade(store, W1, {
        n: 1,
        ts: 1500,
        feeNative: 5_000n,
        legs: [{ direction: "in", token: null, symbol: "ETH" }],
      });
      const evm = screenWallets(store, "eth", [W1], 1000, 2000)[0]!;
      expect(evm.records).toBe(1);
      expect(evm.activeTxCount).toBe(1);
    } finally {
      store.close();
    }
  });
});

  test("Solana with absent method metadata and 17 paired swaps over 36 records is trader_candidate", () => {
    const store = Store.open(":memory:");
    try {
      for (let n = 1; n <= 17; n++) seedSolTrade(store, n, "paired");
      for (let n = 18; n <= 36; n++) seedSolTrade(store, n, "inOnly");
      const screening = screenWallets(store, "solana", [SOL_WALLET], 1000, 2000)[0]!;
      expect(screening.records).toBe(36);
      expect(screening.pairedSwaps).toBe(17);
      expect(screening.activeTxCount).toBe(0);
      expect(screening.classification).toBe("trader_candidate");
    } finally {
      store.close();
    }
  });

  test("Solana with fewer than 3 paired swaps stays low_activity", () => {
    const store = Store.open(":memory:");
    try {
      for (let n = 1; n <= 2; n++) seedSolTrade(store, n, "paired");
      const screening = screenWallets(store, "solana", [SOL_WALLET], 1000, 2000)[0]!;
      expect(screening.records).toBe(2);
      expect(screening.pairedSwaps).toBe(2);
      expect(screening.activeTxCount).toBe(0);
      expect(screening.classification).toBe("low_activity");
    } finally {
      store.close();
    }
  });

  test("Solana in-only wallet is airdrop_noise", () => {
    const store = Store.open(":memory:");
    try {
      for (let n = 1; n <= 3; n++) seedSolTrade(store, n, "inOnly");
      const screening = screenWallets(store, "solana", [SOL_WALLET], 1000, 2000)[0]!;
      expect(screening.records).toBe(3);
      expect(screening.pairedSwaps).toBe(0);
      expect(screening.inOnly).toBe(3);
      expect(screening.classification).toBe("airdrop_noise");
    } finally {
      store.close();
    }
  });

  test("EVM takes no paired-swap fallback when activeTxCount is below 10", () => {
    const store = Store.open(":memory:");
    try {
      for (let n = 1; n <= 17; n++) {
        seedTrade(store, W1, {
          n,
          ts: 1500,
          legs: [
            { direction: "in", token: USDC, symbol: "USDC", decimals: 6 },
            { direction: "out", token: LONG_A, symbol: "LONG" },
          ],
        });
      }
      const screening = screenWallets(store, "eth", [W1], 1000, 2000)[0]!;
      expect(screening.records).toBe(17);
      expect(screening.pairedSwaps).toBe(17);
      expect(screening.activeTxCount).toBe(0);
      expect(screening.classification).toBe("low_activity");
    } finally {
      store.close();
    }
  });

describe("price requirements", () => {
  function seedPriceWallet(store: Store): void {
    seedTrade(store, W1, {
      n: 1,
      ts: 1000,
      legs: [
        { direction: "out", token: WETH, symbol: "WETH" },
        { direction: "in", token: USDC, symbol: "USDC", decimals: 6 },
      ],
    });
    seedTrade(store, W1, {
      n: 2,
      ts: 2000,
      legs: [
        { direction: "out", token: WETH, symbol: "WETH" },
        { direction: "in", token: USDC, symbol: "USDC", decimals: 6 },
      ],
    });
    seedTrade(store, W1, {
      n: 3,
      ts: 3000,
      legs: [{ direction: "in", token: null, symbol: "ETH" }],
    });
  }

  test("native token=null maps to the chain asset and price coverage is verified per leg", () => {
    const store = Store.open(":memory:");
    try {
      seedPriceWallet(store);

      const partial = analyzeDataRequirements(store, "eth", [W1], 0, 10_000, {
        prices: fakePrices((asset, ts) =>
          asset === "ETH" && (ts === 1000 || ts === 3000) ? 2000 : null,
        ),
        priceDbPath: "/tmp/fake-prices.sqlite",
        nowSec: 9999,
      });
      expect(partial.priceRequirements).toEqual([
        {
          asset: "ETH",
          legs: 3,
          trades: 3,
          minTs: 1000,
          maxTs: 3000,
          coveredLegs: 2,
          missingLegs: 1,
          covered: false,
        },
      ]);
      expect(partial.stables).toEqual(["USDC"]);
      expect(partial.summary.requiredAssets).toEqual(["ETH"]);
      expect(partial.summary.coveredAssets).toBe(0);
      expect(partial.summary.missingAssets).toEqual(["ETH"]);
      expect(partial.summary.allRequiredPricesCovered).toBe(false);
      expect(partial.priceDb).toBe("/tmp/fake-prices.sqlite");

      const allCovered = analyzeDataRequirements(store, "eth", [W1], 0, 10_000, {
        prices: fakePrices(() => 2000),
        priceDbPath: "x.sqlite",
        nowSec: 1,
      });
      expect(allCovered.priceRequirements[0]!.covered).toBe(true);
      expect(allCovered.priceRequirements[0]!.coveredLegs).toBe(3);
      expect(allCovered.priceRequirements[0]!.missingLegs).toBe(0);
      expect(allCovered.summary.coveredAssets).toBe(1);
      expect(allCovered.summary.missingAssets).toEqual([]);
      expect(allCovered.summary.allRequiredPricesCovered).toBe(true);

      const unverified = analyzeDataRequirements(store, "eth", [W1], 0, 10_000);
      expect(unverified.priceRequirements[0]).toEqual({
        asset: "ETH",
        legs: 3,
        trades: 3,
        minTs: 1000,
        maxTs: 3000,
        coveredLegs: 0,
        missingLegs: 0,
        covered: null,
      });
      expect(unverified.summary.coveredAssets).toBe(0);
      expect(unverified.summary.missingAssets).toEqual([]);
      expect(unverified.summary.allRequiredPricesCovered).toBeNull();
      expect(unverified.priceDb).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("swap-implied versus unpriced legs", () => {
  function seedSwaps(store: Store): void {
    seedTrade(store, W1, {
      n: 1,
      ts: 1000,
      legs: [
        { direction: "out", token: WETH, symbol: "WETH" },
        { direction: "in", token: LONG_A, symbol: "LONGA" },
      ],
    });
    seedTrade(store, W1, {
      n: 2,
      ts: 2000,
      legs: [
        { direction: "out", token: LONG_B, symbol: "LONGB" },
        { direction: "in", token: LONG_C, symbol: "LONGC" },
      ],
    });
    seedTrade(store, W1, {
      n: 3,
      ts: 3000,
      legs: [
        { direction: "out", token: USDC, symbol: "USDC", decimals: 6 },
        { direction: "in", token: LONG_D, symbol: "LONGD" },
      ],
    });
    seedTrade(store, W1, {
      n: 4,
      ts: 4000,
      legs: [{ direction: "in", token: LONG_E, symbol: "LONGE" }],
    });
    seedTrade(store, W1, {
      n: 5,
      ts: 5000,
      legs: [
        { direction: "in", token: LONG_B, symbol: "LONGB" },
        { direction: "out", token: LONG_C, symbol: "LONGC" },
      ],
    });
  }

  test("swap-implied counts only unknowns opposite a known side; others stay unpriced", () => {
    const store = Store.open(":memory:");
    try {
      seedSwaps(store);

      const report = analyzeDataRequirements(store, "eth", [W1], 0, 10_000, {
        prices: fakePrices((asset) => (asset === "ETH" ? 2000 : null)),
        priceDbPath: "db",
        nowSec: 1,
      });
      // LONG_A opposite covered WETH, LONG_D opposite stable USDC.
      expect(report.swapImpliedLegs).toBe(2);
      // LONG_B+LONG_C on tx2, LONG_E in-only, LONG_B+LONG_C on tx5.
      expect(report.unpricedLegs).toBe(5);
      expect(report.unpricedTokens).toEqual([
        { token: LONG_B, symbol: "LONGB", legs: 2, sampleTxHash: tx(2) },
        { token: LONG_C, symbol: "LONGC", legs: 2, sampleTxHash: tx(2) },
        { token: LONG_E, symbol: "LONGE", legs: 1, sampleTxHash: tx(4) },
      ]);
      expect(report.summary.swapImpliedLegs).toBe(2);
      expect(report.summary.unpricedLegs).toBe(5);
      expect(report.priceRequirements).toHaveLength(1);
      expect(report.priceRequirements[0]!.asset).toBe("ETH");
      expect(report.stables).toEqual(["USDC"]);

      // Without a price db canonical assets are structurally known, so the
      // swap-implied/unpriced split is unchanged while coverage is null.
      const noDb = analyzeDataRequirements(store, "eth", [W1], 0, 10_000);
      expect(noDb.swapImpliedLegs).toBe(2);
      expect(noDb.unpricedLegs).toBe(5);
      expect(noDb.summary.allRequiredPricesCovered).toBeNull();

      // With a price db missing ETH coverage, tx1's WETH side is not known,
      // so LONG_A becomes unpriced instead of swap-implied.
      const missingEth = analyzeDataRequirements(store, "eth", [W1], 0, 10_000, {
        prices: fakePrices(() => null),
        priceDbPath: "db",
        nowSec: 1,
      });
      expect(missingEth.swapImpliedLegs).toBe(1);
      expect(missingEth.unpricedLegs).toBe(6);
      expect(missingEth.summary.missingAssets).toEqual(["ETH"]);
      expect(missingEth.summary.allRequiredPricesCovered).toBe(false);
    } finally {
      store.close();
    }
  });

  test("unpricedTokens keeps top 20 by legs desc then token asc", () => {
    const store = Store.open(":memory:");
    try {
      const hashFor = (i: number) => tx(1000 + i);
      for (let i = 1; i <= 21; i++) {
        const token = `0x${i.toString(16).padStart(40, "0")}` as TokenAddress;
        const hash = hashFor(i);
        store.upsertTrade({
          network: "eth",
          wallet: W1,
          txHash: hash,
          blockNumber: 100 + i,
          blockTimestamp: 1000 + i,
          source: "etherscan",
        });
        store.upsertLeg({
          network: "eth",
          wallet: W1,
          txHash: hash,
          direction: "in",
          token,
          symbol: `T${i}`,
          decimals: 18,
          amountBaseUnits: 1n,
          usdValue: null,
        });
      }
      // Give token 0x15 (21) a second leg in another tx so it sorts first.
      const hash22 = tx(2000);
      store.upsertTrade({
        network: "eth",
        wallet: W1,
        txHash: hash22,
        blockNumber: 200,
        blockTimestamp: 3000,
        source: "etherscan",
      });
      store.upsertLeg({
        network: "eth",
        wallet: W1,
        txHash: hash22,
        direction: "in",
        token: `0x${(21).toString(16).padStart(40, "0")}` as TokenAddress,
        symbol: "T21",
        decimals: 18,
        amountBaseUnits: 2n,
        usdValue: null,
      });

      const report = analyzeDataRequirements(store, "eth", [W1], 0, 10_000);
      expect(report.unpricedLegs).toBe(22);
      expect(report.unpricedTokens).toHaveLength(20);
      expect(report.unpricedTokens[0]).toEqual({
        token: "0x0000000000000000000000000000000000000015",
        symbol: "T21",
        legs: 2,
        sampleTxHash: tx(1021),
      });
      const rest = report.unpricedTokens.slice(1).map((entry) => entry.token);
      expect(rest).toEqual(
        Array.from({ length: 19 }, (_, index) =>
          `0x${(index + 1).toString(16).padStart(40, "0")}`,
        ),
      );
    } finally {
      store.close();
    }
  });

  test("legs with a provided USD value are priced, not unpriced", () => {
    const store = Store.open(":memory:");
    try {
      seedTrade(store, W1, {
        n: 60,
        ts: 1000,
        legs: [
          { direction: "out", token: LONG_A, symbol: "LONGA", usdValue: 12.5 },
          { direction: "in", token: LONG_B, symbol: "LONGB" },
        ],
      });
      const report = analyzeDataRequirements(store, "eth", [W1], 0, 10_000);
      expect(report.swapImpliedLegs).toBe(1);
      expect(report.unpricedLegs).toBe(0);
      expect(report.unpricedTokens).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("renderRequirementsMarkdown", () => {
  test("includes screening, price coverage, backfill, unpriced lists and workflow note", () => {
    const store = Store.open(":memory:");
    try {
      seedTrade(store, W1, {
        n: 1,
        ts: 1000,
        method: "swap",
        legs: [
          { direction: "out", token: WETH, symbol: "WETH" },
          { direction: "in", token: LONG_A, symbol: "LONGA" },
        ],
      });
      const missing = analyzeDataRequirements(store, "eth", [W1], 0, 10_000, {
        prices: fakePrices(() => null),
        priceDbPath: "/tmp/db.sqlite",
        nowSec: 2000,
      });
      const markdown = renderRequirementsMarkdown(missing);
      expect(markdown).toContain("# Data Requirements — eth");
      expect(markdown).toContain("## Wallet screening");
      expect(markdown).toContain("## Required price assets");
      expect(markdown).toContain("## Missing price backfill");
      expect(markdown).toContain(BACKFILL_SCRIPT);
      expect(markdown).toContain("Missing assets: ETH");
      expect(markdown).toContain("## Swap-implied and unpriced tokens");
      expect(markdown).toContain("## Workflow");
      expect(markdown).toContain("Solana");
      expect(markdown).toContain("D28 method metadata");
      expect(markdown).toContain(">=3 paired swaps with >=20% paired ratio");
      expect(markdown).toContain(LONG_A);
      expect(markdown).toContain(W1);

      const unverified = analyzeDataRequirements(store, "eth", [W1], 0, 10_000, {
        nowSec: 2000,
      });
      const markdown2 = renderRequirementsMarkdown(unverified);
      expect(markdown2).toContain("unverified (no price db)");
      expect(markdown2).toContain(BACKFILL_SCRIPT);
      expect(markdown2).toContain("no price db");
    } finally {
      store.close();
    }
  });
});

function semanticTrade(
  n: number,
  options: {
    network?: Network;
    method?: string | null;
    nonce?: number | null;
    feeNative?: bigint | null;
    legs: TradeRecord["legs"];
  },
): TradeRecord {
  const network = options.network ?? "eth";
  const wallet =
    network === "solana"
      ? parseAddress("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "solana")
      : W1;
  const txHash =
    network === "solana"
      ? solTx(n)
      : tx(n);
  return {
    network,
    wallet,
    txHash,
    blockNumber: 100 + n,
    blockTimestamp: 1500,
    source: network === "solana" ? "solana" : "etherscan",
    side: null,
    method: options.method ?? null,
    nonce: options.nonce ?? null,
    gasUsed: null,
    gasLimit: null,
    gasPrice: null,
    feeUsd: null,
    feeNative: options.feeNative ?? null,
    pairing: "partial",
    volumeUsd: null,
    legs: options.legs,
  };
}

function semLeg(
  network: Network,
  wallet: Address,
  txHash: TxHash,
  direction: "in" | "out",
  amountBaseUnits: bigint,
  decimals: number,
  symbol: string,
): TradeRecord["legs"][number] {
  return {
    network,
    wallet,
    txHash,
    blockNumber: 101,
    blockTimestamp: 1500,
    token: null,
    symbol,
    decimals,
    direction,
    amountBaseUnits,
    usdValue: null,
  };
}

describe("shared non-trading predicate", () => {
  test("flags dust and passive inbound, keeps active and paired records", () => {
    const passive = semanticTrade(1, {
      legs: [
        semLeg("eth", W1, tx(1), "in", 10n ** 18n, 18, "AIR"),
      ],
    });
    const dust = semanticTrade(2, {
      method: "swap",
      nonce: 1,
      legs: [
        semLeg("eth", W1, tx(2), "in", 1n, 18, "USDC"),
        semLeg("eth", W1, tx(2), "out", 1n, 18, "WETH"),
      ],
    });
    const active = semanticTrade(3, {
      feeNative: 21_000n,
      legs: [
        semLeg("eth", W1, tx(3), "in", 10n ** 18n, 18, "AIR"),
      ],
    });
    const solPaired = semanticTrade(4, {
      network: "solana",
      feeNative: 5_000n,
      legs: [
        semLeg(
          "solana",
          parseAddress("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "solana"),
          solTx(4),
          "in",
          10n ** 9n,
          9,
          "SOL",
        ),
        semLeg(
          "solana",
          parseAddress("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "solana"),
          solTx(4),
          "out",
          10n ** 6n,
          6,
          "USDC",
        ),
      ],
    });
    expect(isClearlyNonTradingTrade("eth", passive)).toBe(true);
    expect(isClearlyNonTradingTrade("eth", dust)).toBe(true);
    expect(isClearlyNonTradingTrade("eth", active)).toBe(false);
    expect(isClearlyNonTradingTrade("solana", solPaired)).toBe(false);
  });

  test("active evidence follows the screening rule for EVM and Solana", () => {
    expect(
      hasActiveTransactionEvidence("eth", {
        method: null,
        nonce: null,
        feeNative: 21_000n,
      }),
    ).toBe(true);
    expect(
      hasActiveTransactionEvidence("solana", {
        method: null,
        nonce: null,
        feeNative: 5_000n,
      }),
    ).toBe(false);
    expect(
      hasActiveTransactionEvidence("solana", {
        method: "Jupiter",
        nonce: null,
        feeNative: 5_000n,
      }),
    ).toBe(true);
  });

  test("screening keeps counting passive/dust records while sharing the predicate", () => {
    const store = Store.open(":memory:");
    try {
      seedTrade(store, W2, {
        n: 301,
        ts: 1500,
        legs: [{ direction: "in", token: LONG_A, symbol: "AIR" }],
      });
      const screening = screenWallets(store, "eth", [W2], 1000, 2000)[0]!;
      expect(screening.records).toBe(1);
      expect(screening.inOnly).toBe(1);
      expect(screening.activeTxCount).toBe(0);
      const [trade] = store.listTrades("eth", W2);
      expect(trade).toBeDefined();
      expect(isClearlyNonTradingTrade("eth", trade!)).toBe(true);
    } finally {
      store.close();
    }
  });
});
