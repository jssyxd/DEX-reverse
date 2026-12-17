import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { SourceId, TokenAddress, TxHash } from "../src/domain/types";
import { Store } from "../src/store/store";
import type { ReceiptEvidenceRecord } from "../src/recon/receipt-evidence";
import type {
  NativeTransfer,
  PriceLookup,
  SemanticLegInput,
} from "../src/recon/enrich";
import {
  NATIVE_ASSETS,
  STABLE_SYMBOLS,
  STABLE_TOKENS,
  TOKEN_ASSETS,
  canonicalAsset,
  deriveTradeSemantics,
  enrichWallet,
  isStableSymbol,
  isStableToken,
  openPriceDb,
  renderTradeRecordLine,
} from "../src/recon/enrich";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const OTHER = parseAddress("0xd8da6bf26964af9d7eed9e03e53415d37aa96045", "eth");
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as TokenAddress;
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as TokenAddress;
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f" as TokenAddress;
const LONG = "0x1111111111111111111111111111111111111111" as TokenAddress;
const LONG2 = "0x2222222222222222222222222222222222222222" as TokenAddress;
const FAKE_ETH = "0x3333333333333333333333333333333333333333" as TokenAddress;
const FAKE_USDC = "0x4444444444444444444444444444444444444444" as TokenAddress;
const WBTC_ETH = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599" as TokenAddress;
const POLYGON_USDC = "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359" as TokenAddress;
const WPOL = "0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270" as TokenAddress;
const BRIDGED_ETH_POLYGON = "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619" as TokenAddress;
const AVAX_BTC = "0x152b9d0fdc40c096657f570a51e494bd4b943e50" as TokenAddress;
const AVAX_ETH = "0x49d5c2bdffac6ce2bfdb6640f4f80f226bc10bab" as TokenAddress;
const WBNB_BSC = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c" as TokenAddress;
const WSOL_MINT = "So11111111111111111111111111111111111111112" as TokenAddress;
const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" as TokenAddress;
const SOL_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as typeof WALLET;
const SOL_TOKEN_MINT = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as TokenAddress;
const SOL_TX = "5".repeat(88) as TxHash;

function tx(n: number): TxHash {
  return parseTxHash(`0x${n.toString(16).padStart(64, "0")}`, "eth");
}

interface SeedTradeOptions {
  ts?: number;
  method?: string | null;
  feeNative?: bigint | null;
  feeUsd?: number | null;
  volumeUsd?: number | null;
  side?: "buy" | "sell" | null;
  source?: SourceId;
}

function seedTrade(
  store: Store,
  n: number,
  options: SeedTradeOptions = {},
): TxHash {
  const hash = tx(n);
  store.upsertTrade({
    network: "eth",
    wallet: WALLET,
    txHash: hash,
    blockNumber: 100 + n,
    blockTimestamp: options.ts ?? 1000,
    source: options.source ?? "etherscan",
    method: options.method ?? null,
    feeNative: options.feeNative ?? null,
    feeUsd: options.feeUsd ?? null,
    volumeUsd: options.volumeUsd ?? null,
    side: options.side ?? null,
  });
  return hash;
}

interface SeedLegOptions {
  direction: "in" | "out";
  token: TokenAddress | null;
  symbol: string | null;
  decimals?: number;
  amountBaseUnits: bigint;
  usdValue?: number | null;
  txHash: TxHash;
}

function seedLeg(store: Store, options: SeedLegOptions): void {
  store.upsertLeg({
    network: "eth",
    wallet: WALLET,
    txHash: options.txHash,
    direction: options.direction,
    token: options.token,
    symbol: options.symbol,
    decimals: options.decimals ?? 18,
    amountBaseUnits: options.amountBaseUnits,
    usdValue: options.usdValue ?? null,
  });
}

function nativeTransfer(
  overrides: Partial<NativeTransfer> & { txHash: TxHash },
): NativeTransfer {
  return {
    network: "eth",
    wallet: WALLET,
    blockNumber: 100,
    blockTimestamp: 1000,
    from: OTHER,
    to: WALLET,
    valueBaseUnits: 1_000_000_000_000_000_000n,
    ...overrides,
  };
}

function fakePrices(prices: Record<string, number>): PriceLookup {
  return { priceAt: (asset) => prices[asset] ?? null };
}

describe("canonical assets", () => {
  test("token identity is by address and Solana native resolves without a symbol", () => {
    // Legacy symbol helpers remain exported, but they do not drive mapping/pricing.
    expect(isStableSymbol(" usdc.e ")).toBe(true);
    expect(isStableSymbol("DAI")).toBe(true);
    expect(isStableSymbol("PEPE")).toBe(false);
    expect(STABLE_SYMBOLS.has("USDC")).toBe(true);
    expect(STABLE_SYMBOLS.has("USDC.E")).toBe(true);

    expect(TOKEN_ASSETS.eth[WETH]).toBe("ETH");
    expect(TOKEN_ASSETS.solana[WSOL_MINT]).toBe("SOL");
    expect(isStableToken("eth", USDC)).toBe(true);
    expect(isStableToken("eth", FAKE_USDC)).toBe(false);
    expect(isStableToken("eth", null)).toBe(false);
    expect(STABLE_TOKENS.eth.has(USDC)).toBe(true);

    expect(canonicalAsset("eth", { token: WETH, symbol: "WBTC" })).toBe("ETH");
    expect(canonicalAsset("eth", { token: WBTC_ETH, symbol: "WBTC" })).toBe("BTC");
    expect(canonicalAsset("eth", { token: WETH, symbol: null })).toBe("ETH");
    expect(canonicalAsset("eth", { token: FAKE_ETH, symbol: "ETH" })).toBeNull();
    expect(canonicalAsset("eth", { token: FAKE_USDC, symbol: "USDC" })).toBeNull();
    expect(canonicalAsset("eth", { token: USDC, symbol: "USDC" })).toBeNull();
    expect(canonicalAsset("eth", { token: null, symbol: null })).toBe("ETH");
    expect(canonicalAsset("solana", { token: null, symbol: null })).toBe("SOL");
    expect(canonicalAsset("solana", { token: WSOL_MINT, symbol: null })).toBe("SOL");
    expect(canonicalAsset("solana", { token: USDC_SOL, symbol: null })).toBeNull();
    expect(canonicalAsset("bsc", { token: WBNB_BSC, symbol: null })).toBe("BNB");
    expect(canonicalAsset("eth", { token: WETH, symbol: "PEPE" })).toBe("ETH");
    expect(NATIVE_ASSETS.solana).toEqual({ symbol: "SOL", decimals: 9, asset: "SOL" });
    expect(NATIVE_ASSETS.polygon_pos).toEqual({ symbol: "POL", decimals: 18, asset: "POL" });
  });

  test("fake ETH/USDC symbols are neither priced nor quote legs", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1);
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: FAKE_ETH,
      symbol: "ETH",
      amountBaseUnits: 1_000_000_000_000_000_000n,
    });
    seedLeg(store, {
      txHash: hash,
      direction: "out",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 100n,
    });
    const usdcHash = seedTrade(store, 2);
    seedLeg(store, {
      txHash: usdcHash,
      direction: "in",
      token: FAKE_USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
    });
    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));
    const fakeEthTrade = byHash.get(hash)!;
    expect(fakeEthTrade.action).toBe("swap");
    expect(fakeEthTrade.legs.every((leg) => leg.usdValue === null)).toBe(true);
    expect(fakeEthTrade.side).toBeNull();
    expect(fakeEthTrade.volumeUsd).toBeNull();
    expect(byHash.get(usdcHash)?.legs[0]?.usdValue).toBeNull();
    store.close();
  });

  test("Solana native leg with null symbol and 9 decimals maps to SOL", () => {
    const store = Store.open(":memory:");
    store.upsertTrade({
      network: "solana",
      wallet: SOL_WALLET,
      txHash: SOL_TX,
      blockNumber: 10,
      blockTimestamp: 1000,
      source: "solana",
    });
    store.upsertLeg({
      network: "solana",
      wallet: SOL_WALLET,
      txHash: SOL_TX,
      direction: "in",
      token: null,
      symbol: null,
      decimals: 9,
      amountBaseUnits: 1_500_000_000n,
      usdValue: null,
    });
    store.upsertLeg({
      network: "solana",
      wallet: SOL_WALLET,
      txHash: SOL_TX,
      direction: "out",
      token: SOL_TOKEN_MINT,
      symbol: null,
      decimals: 6,
      amountBaseUnits: 1_000_000n,
      usdValue: null,
    });
    const result = enrichWallet(store, {
      network: "solana",
      wallet: SOL_WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ SOL: 100 }),
    });
    const record = result.records[0]!;
    const nativeLeg = record.legs.find((leg) => leg.token === null)!;
    expect(nativeLeg.symbol).toBeNull();
    expect(nativeLeg.decimals).toBe(9);
    expect(nativeLeg.amountHuman).toBe("1.5");
    expect(nativeLeg.usdValue).toBe(150);
    expect(nativeLeg.usdSource).toBe("series");
    expect(record.action).toBe("swap");
    expect(record.side).toBe("sell");
    const tokenLeg = record.legs.find((leg) => leg.token === SOL_TOKEN_MINT);
    expect(tokenLeg?.usdValue).toBe(150);
    expect(tokenLeg?.usdSource).toBe("swap_implied");
    store.close();
  });
});
describe("native legs", () => {
  test("aggregates per tx and skips failed, cancelled, mismatched, and unscoped transfers", () => {
    const store = Store.open(":memory:");

    // tx1: token out, native ETH in from two transfers.
    seedTrade(store, 0xab);
    seedLeg(store, {
      txHash: tx(0xab),
      direction: "out",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 1_000n,
    });

    // tx2: visible trade with no token leg — native must not attach.
    seedTrade(store, 2, { volumeUsd: 5 });

    // tx3: token out with native in and out cancelling — skip both native legs.
    seedTrade(store, 3);
    seedLeg(store, {
      txHash: tx(3),
      direction: "out",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
    });

    const transfers: NativeTransfer[] = [
      nativeTransfer({
        txHash: tx(0xab),
        from: OTHER,
        to: WALLET,
        valueBaseUnits: 600_000_000_000_000_000n,
      }),
      nativeTransfer({
        txHash: tx(0xab).toUpperCase() as TxHash,
        wallet: WALLET.toUpperCase() as typeof WALLET,
        from: OTHER.toUpperCase(),
        to: WALLET.toUpperCase(),
        valueBaseUnits: 400_000_000_000_000_000n,
      }),
      nativeTransfer({
        txHash: tx(0xab),
        from: WALLET,
        to: OTHER,
        valueBaseUnits: 9n,
        isError: true,
      }),
      nativeTransfer({ txHash: tx(0xab), network: "bsc", valueBaseUnits: 5n * 10n ** 18n }),
      nativeTransfer({ txHash: tx(0xab), wallet: OTHER, valueBaseUnits: 7n * 10n ** 18n }),
      nativeTransfer({ txHash: tx(0xab), valueBaseUnits: 0n }),
      nativeTransfer({ txHash: tx(2), valueBaseUnits: 9n * 10n ** 18n }),
      nativeTransfer({
        txHash: tx(3),
        from: OTHER,
        to: WALLET,
        valueBaseUnits: 1n * 10n ** 18n,
      }),
      nativeTransfer({
        txHash: tx(3),
        from: WALLET,
        to: OTHER,
        valueBaseUnits: 1n * 10n ** 18n,
      }),
      nativeTransfer({ txHash: tx(99), valueBaseUnits: 1n * 10n ** 18n }),
    ];

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      nativeTransfers: transfers,
    });

    expect(result.records).toHaveLength(3);
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));

    const tx1 = byHash.get(tx(0xab))!;
    expect(tx1.action).toBe("swap");
    expect(tx1.pairing).toBe("paired");
    expect(tx1.side).toBe("sell");
    const nativeIn = tx1.legs.find((leg) => leg.token === null && leg.direction === "in");
    expect(nativeIn).toBeDefined();
    expect(nativeIn?.symbol).toBe("ETH");
    expect(nativeIn?.decimals).toBe(18);
    expect(nativeIn?.amountBaseUnits).toBe(1_000_000_000_000_000_000n.toString());
    expect(nativeIn?.amountHuman).toBe("1");
    expect(tx1.legs.filter((leg) => leg.token === null)).toHaveLength(1);

    const tx2 = byHash.get(tx(2))!;
    expect(tx2.action).toBe("unknown");
    expect(tx2.pairing).toBe("unknown");
    expect(tx2.legs).toHaveLength(0);
    expect(tx2.volumeUsd).toBe(5);

    const tx3 = byHash.get(tx(3))!;
    expect(tx3.legs.filter((leg) => leg.token === null)).toHaveLength(0);
    expect(tx3.action).toBe("transfer_out");
    expect(tx3.legs).toHaveLength(1);

    const storedLegs = store.listLegs("eth", WALLET);
    expect(storedLegs.filter((leg) => leg.txHash === tx(0xab) && leg.token === null)).toHaveLength(1);
    expect(storedLegs.filter((leg) => leg.txHash === tx(2))).toHaveLength(0);
    expect(storedLegs.filter((leg) => leg.txHash === tx(3) && leg.token === null)).toHaveLength(0);
    store.close();
  });
});

describe("USD pricing", () => {
  test("stables price at 1, mapped assets use the lookup, source USD is kept", () => {
    const store = Store.open(":memory:");

    const tx1 = seedTrade(store, 1);
    seedLeg(store, {
      txHash: tx1,
      direction: "out",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 2_500_000n,
    });
    seedLeg(store, {
      txHash: tx1,
      direction: "out",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 100n * 10n ** 18n,
    });
    seedLeg(store, {
      txHash: tx1,
      direction: "in",
      token: WETH,
      symbol: "WETH",
      amountBaseUnits: 500_000_000_000_000_000n,
    });

    const tx2 = seedTrade(store, 2);
    seedLeg(store, {
      txHash: tx2,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
      usdValue: 99,
    });

    const tx3 = seedTrade(store, 3);
    seedLeg(store, {
      txHash: tx3,
      direction: "in",
      token: WETH,
      symbol: "WETH",
      amountBaseUnits: 1_000_000_000_000_000_000n,
    });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));

    const r1 = byHash.get(tx1)!;
    const usdLeg = r1.legs.find((leg) => leg.token === USDC)!;
    const longLeg = r1.legs.find((leg) => leg.token === LONG)!;
    const wethLeg = r1.legs.find((leg) => leg.token === WETH)!;
    expect(usdLeg.usdValue).toBe(2.5);
    expect(usdLeg.usdSource).toBe("stable");
    expect(usdLeg.amountHuman).toBe("2.5");
    expect(wethLeg.usdValue).toBe(1000);
    expect(wethLeg.usdSource).toBe("series");
    expect(longLeg.usdValue).toBeNull();
    expect(longLeg.usdSource).toBeNull();
    expect(r1.volumeUsd).toBe(1000);
    expect(r1.side).toBe("buy");

    const r2 = byHash.get(tx2)!;
    expect(r2.legs[0]?.usdValue).toBe(99);
    expect(r2.legs[0]?.usdSource).toBe("provided");

    // Missing price: mapped asset stays null.
    const storeNoPrice = Store.open(":memory:");
    const tx3NoPrice = seedTrade(storeNoPrice, 3);
    seedLeg(storeNoPrice, {
      txHash: tx3NoPrice,
      direction: "in",
      token: WETH,
      symbol: "WETH",
      amountBaseUnits: 1_000_000_000_000_000_000n,
    });
    const resultNoPrice = enrichWallet(storeNoPrice, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({}),
      persist: false,
    });
    expect(resultNoPrice.records[0]?.legs[0]?.usdValue).toBeNull();
    store.close();
    storeNoPrice.close();
  });

  test("openPriceDb enforces maxAgeSec, returns null on missing/closed, and enrich honors maxPriceAgeSec", () => {
    const dir = mkdtempSync(join(tmpdir(), "enrich-prices-"));
    const path = join(dir, "price_bars.sqlite");
    try {
      const writer = new Database(path, { create: true });
      writer.exec(`
        CREATE TABLE prices (
          asset TEXT NOT NULL,
          ts INTEGER NOT NULL,
          close REAL NOT NULL,
          source TEXT NOT NULL,
          PRIMARY KEY (asset, ts, source)
        );
        CREATE INDEX prices_by_asset_ts ON prices (asset, ts);
      `);
      const insert = writer.query("INSERT INTO prices (asset, ts, close, source) VALUES (?, ?, ?, ?)");
      insert.run("ETH", 1000, 2000, "test");
      insert.run("BTC", 1000, 50000, "test");
      writer.close();

      const lookup = openPriceDb(path, { maxAgeSec: 300 });
      expect(lookup.priceAt("ETH", 1000)).toBe(2000);
      expect(lookup.priceAt("ETH", 1300)).toBe(2000);
      expect(lookup.priceAt("ETH", 1301)).toBeNull();
      expect(lookup.priceAt("BTC", 900)).toBeNull();
      expect(lookup.priceAt("SOL", 1000)).toBeNull();
      lookup.close();
      expect(lookup.priceAt("ETH", 1000)).toBeNull();

      const defaultAge = openPriceDb(path);
      expect(defaultAge.priceAt("ETH", 1000 + 1800)).toBe(2000);
      expect(defaultAge.priceAt("ETH", 1001 + 1800)).toBeNull();
      defaultAge.close();

      const store = Store.open(":memory:");
      const hash = seedTrade(store, 1, { ts: 1500 });
      seedLeg(store, {
        txHash: hash,
        direction: "in",
        token: WETH,
        symbol: "WETH",
        amountBaseUnits: 1_000_000_000_000_000_000n,
      });
      const stale = openPriceDb(path);
      const staleResult = enrichWallet(store, {
        network: "eth",
        wallet: WALLET,
        sinceSec: 0,
        untilSec: 2000,
        prices: stale,
        maxPriceAgeSec: 300,
        persist: false,
      });
      expect(staleResult.records[0]?.legs[0]?.usdValue).toBeNull();
      const freshResult = enrichWallet(store, {
        network: "eth",
        wallet: WALLET,
        sinceSec: 0,
        untilSec: 2000,
        prices: stale,
        maxPriceAgeSec: 600,
        persist: false,
      });
      expect(freshResult.records[0]?.legs[0]?.usdValue).toBe(2000);
      stale.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("openPriceDb prefers companion price_series binary over sqlite and falls back safely", () => {
    const dir = mkdtempSync(join(tmpdir(), "enrich-prices-series-"));
    const path = join(dir, "price_bars.sqlite");
    const seriesDir = join(dir, "price_series");
    const writeSeries = (asset: string, values: number[]): void => {
      mkdirSync(seriesDir, { recursive: true });
      const buffer = Buffer.alloc(values.length * 8);
      for (let i = 0; i < values.length; i++) {
        buffer.writeDoubleLE(values[i]!, i * 8);
      }
      writeFileSync(join(seriesDir, `${asset}.f64`), buffer);
    };
    try {
      const writer = new Database(path, { create: true });
      writer.exec(`
        CREATE TABLE prices (
          asset TEXT NOT NULL,
          ts INTEGER NOT NULL,
          close REAL NOT NULL,
          source TEXT NOT NULL,
          PRIMARY KEY (asset, ts, source)
        )
      `);
      const insert = writer.query(
        "INSERT INTO prices (asset, ts, close, source) VALUES (?, ?, ?, ?)",
      );
      insert.run("ETH", 1500, 999, "test");
      insert.run("BTC", 1000, 50000, "test");
      insert.run("SOL", 1000, 150, "test");
      writer.close();

      writeSeries("ETH", [1000, 2000, 2000, 2100]);
      // Malformed (3 values, odd length) must fall back to sqlite below.
      writeSeries("SOL", [1000, 150, 2000]);

      const lookup = openPriceDb(path, { maxAgeSec: 300 });
      expect(lookup.priceAt("ETH", 1000)).toBe(2000);
      expect(lookup.priceAt("ETH", 1250)).toBe(2000);
      expect(lookup.priceAt("ETH", 1301)).toBeNull();
      expect(lookup.priceAt("ETH", 2000)).toBe(2100);
      const aged = lookup as unknown as {
        priceAtWithin(asset: string, tsSec: number, maxAgeSec: number): number | null;
      };
      expect(aged.priceAtWithin("ETH", 2299, 300)).toBe(2100);
      expect(aged.priceAtWithin("ETH", 2301, 300)).toBeNull();
      expect(aged.priceAtWithin("ETH", 2000 + 1800, 1800)).toBe(2100);
      expect(aged.priceAtWithin("ETH", 2000 + 1801, 1800)).toBeNull();
      // No binary file: sqlite fallback still answers.
      expect(lookup.priceAt("BTC", 1000)).toBe(50000);
      // Malformed binary file: fallback to sqlite rather than null.
      expect(lookup.priceAt("SOL", 1000)).toBe(150);
      lookup.close();
      expect(lookup.priceAt("ETH", 1000)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("side and volume", () => {
  test("side is buy/sell on quote-vs-longtail swaps and null otherwise", () => {
    const store = Store.open(":memory:");

    // buy via WETH: quote out, long-tail in
    const buy = seedTrade(store, 1);
    seedLeg(store, { txHash: buy, direction: "out", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n });
    seedLeg(store, { txHash: buy, direction: "in", token: LONG, symbol: "LONG", amountBaseUnits: 100n });

    // sell via stable: quote in, long-tail out
    const sell = seedTrade(store, 2);
    seedLeg(store, { txHash: sell, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });
    seedLeg(store, { txHash: sell, direction: "out", token: LONG, symbol: "LONG", amountBaseUnits: 100n });

    // buy via stable: stable out, long-tail in
    const stableBuy = seedTrade(store, 3);
    seedLeg(store, { txHash: stableBuy, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });
    seedLeg(store, { txHash: stableBuy, direction: "in", token: LONG, symbol: "LONG", amountBaseUnits: 100n });

    // sell via WETH: quote in, long-tail out
    const wethSell = seedTrade(store, 4);
    seedLeg(store, { txHash: wethSell, direction: "in", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n });
    seedLeg(store, { txHash: wethSell, direction: "out", token: LONG2, symbol: "LONG2", amountBaseUnits: 100n });

    // token-token has no quote
    const tokenToken = seedTrade(store, 5);
    seedLeg(store, { txHash: tokenToken, direction: "out", token: LONG, symbol: "LONG", amountBaseUnits: 100n });
    seedLeg(store, { txHash: tokenToken, direction: "in", token: LONG2, symbol: "LONG2", amountBaseUnits: 100n });

    // direction-only actions
    const transferIn = seedTrade(store, 6);
    seedLeg(store, { txHash: transferIn, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });
    const transferOut = seedTrade(store, 7);
    seedLeg(store, { txHash: transferOut, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));

    expect(byHash.get(buy)?.side).toBe("buy");
    expect(byHash.get(sell)?.side).toBe("sell");
    expect(byHash.get(stableBuy)?.side).toBe("buy");
    expect(byHash.get(wethSell)?.side).toBe("sell");
    expect(byHash.get(tokenToken)?.side).toBeNull();
    expect(byHash.get(tokenToken)?.action).toBe("swap");
    expect(byHash.get(transferIn)?.action).toBe("transfer_in");
    expect(byHash.get(transferIn)?.side).toBeNull();
    expect(byHash.get(transferOut)?.action).toBe("transfer_out");
    expect(byHash.get(transferOut)?.side).toBeNull();
    store.close();
  });

  test("volume is all-or-none on a side and preserves source volume", () => {
    const store = Store.open(":memory:");

    // partial out side: USDC priced, LONG unpriced => no volume
    const partial = seedTrade(store, 1);
    seedLeg(store, { txHash: partial, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 2_500_000n });
    seedLeg(store, { txHash: partial, direction: "out", token: LONG, symbol: "LONG", amountBaseUnits: 100n });

    // in side all priced => sum(in)
    const inOnly = seedTrade(store, 2);
    seedLeg(store, { txHash: inOnly, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 5_000_000n });
    seedLeg(store, { txHash: inOnly, direction: "in", token: WETH, symbol: "WETH", amountBaseUnits: 500_000_000_000_000_000n });

    // out side all priced => sum(out)
    const outOnly = seedTrade(store, 3);
    seedLeg(store, { txHash: outOnly, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 2_000_000n });
    seedLeg(store, { txHash: outOnly, direction: "out", token: DAI, symbol: "DAI", decimals: 18, amountBaseUnits: 3n * 10n ** 18n });

    // existing source volume is preserved
    const sourceVolume = seedTrade(store, 4, { volumeUsd: 777 });
    seedLeg(store, { txHash: sourceVolume, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));

    expect(byHash.get(partial)?.volumeUsd).toBeNull();
    expect(byHash.get(inOnly)?.volumeUsd).toBe(1005);
    expect(byHash.get(outOnly)?.volumeUsd).toBe(5);
    expect(byHash.get(sourceVolume)?.volumeUsd).toBe(777);
    store.close();
  });

  test("swap USD propagates to a single unpriced leg on the other side", () => {
    const store = Store.open(":memory:");

    const buy = seedTrade(store, 1);
    seedLeg(store, { txHash: buy, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000_000n });
    seedLeg(store, { txHash: buy, direction: "in", token: LONG, symbol: "LONG", amountBaseUnits: 100n });

    const sell = seedTrade(store, 2);
    seedLeg(store, { txHash: sell, direction: "in", token: WETH, symbol: "WETH", amountBaseUnits: 1_000_000_000_000_000_000n });
    seedLeg(store, { txHash: sell, direction: "out", token: LONG, symbol: "LONG", amountBaseUnits: 100n });

    const multiOut = seedTrade(store, 3);
    seedLeg(store, { txHash: multiOut, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 100_000_000n });
    seedLeg(store, { txHash: multiOut, direction: "out", token: LONG, symbol: "LONG", amountBaseUnits: 100n });
    seedLeg(store, { txHash: multiOut, direction: "out", token: LONG2, symbol: "LONG2", amountBaseUnits: 200n });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));

    const r1 = byHash.get(buy)!;
    const r1In = r1.legs.find((leg) => leg.direction === "in")!;
    expect(r1In.usdValue).toBe(1000);
    expect(r1In.usdSource).toBe("swap_implied");
    expect(r1.legs.find((leg) => leg.direction === "out")?.usdSource).toBe("stable");
    expect(r1.volumeUsd).toBe(1000);
    expect(r1.side).toBe("buy");

    const r2 = byHash.get(sell)!;
    const r2Out = r2.legs.find((leg) => leg.direction === "out")!;
    expect(r2Out.usdValue).toBe(2000);
    expect(r2Out.usdSource).toBe("swap_implied");
    expect(r2.legs.find((leg) => leg.direction === "in")?.usdSource).toBe("series");
    expect(r2.volumeUsd).toBe(2000);
    expect(r2.side).toBe("sell");

    const r3 = byHash.get(multiOut)!;
    expect(r3.side).toBe("sell");
    expect(r3.legs.filter((leg) => leg.direction === "out").every((leg) => leg.usdValue === null)).toBe(true);
    expect(r3.volumeUsd).toBe(100);
    store.close();
  });
});

describe("fee USD", () => {
  test("derives from the native price when missing and preserves source feeUsd", () => {
    const store = Store.open(":memory:");

    const derived = seedTrade(store, 1, { feeNative: 1_000_000_000_000_000n });
    seedLeg(store, { txHash: derived, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });

    const preserved = seedTrade(store, 2, { feeNative: 1_000_000_000_000_000_000n, feeUsd: 9.5 });
    seedLeg(store, { txHash: preserved, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });

    const priced = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const byHash = new Map(priced.records.map((record) => [record.txHash, record]));
    expect(byHash.get(derived)?.feeUsd).toBe(2);
    expect(byHash.get(derived)?.feeNative).toBe(1_000_000_000_000_000n);
    expect(byHash.get(preserved)?.feeUsd).toBe(9.5);

    const storeNoPrice = Store.open(":memory:");
    const unpriced = seedTrade(storeNoPrice, 1, { feeNative: 1_000_000_000_000_000n });
    seedLeg(storeNoPrice, {
      txHash: unpriced,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
    });
    const noPrice = enrichWallet(storeNoPrice, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
    });
    expect(noPrice.records[0]?.feeUsd).toBeNull();
    store.close();
    storeNoPrice.close();
  });
});

describe("method labels", () => {
  test("decodes labels, persists them, and leaves unknown selectors untouched", () => {
    const store = Store.open(":memory:");

    const known = seedTrade(store, 1, { method: "0x771d503f" });
    seedLeg(store, { txHash: known, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });
    const unknown = seedTrade(store, 2, { method: "0xdeadbeef" });
    seedLeg(store, { txHash: unknown, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });
    const named = seedTrade(store, 3, { method: "deposit" });
    seedLeg(store, { txHash: named, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });

    const labels = new Map([["0x771d503f", "swapExactTokensForTokens"]]);
    const first = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      methodLabels: labels,
    });
    const firstByHash = new Map(first.records.map((record) => [record.txHash, record]));
    expect(firstByHash.get(known)?.method).toBe("0x771d503f");
    expect(firstByHash.get(known)?.methodLabel).toBe("swapExactTokensForTokens");
    expect(firstByHash.get(unknown)?.method).toBe("0xdeadbeef");
    expect(firstByHash.get(unknown)?.methodLabel).toBeNull();
    expect(firstByHash.get(named)?.method).toBe("deposit");
    expect(firstByHash.get(named)?.methodLabel).toBe("deposit");

    const stored = new Map(store.listTrades("eth", WALLET).map((trade) => [trade.txHash, trade.method]));
    expect(stored.get(known)).toBe("swapExactTokensForTokens");
    expect(stored.get(unknown)).toBe("0xdeadbeef");
    expect(stored.get(named)).toBe("deposit");

    const second = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      methodLabels: labels,
    });
    expect(second.updatedTrades).toBe(0);
    expect(second.updatedLegs).toBe(0);
    const secondByHash = new Map(second.records.map((record) => [record.txHash, record]));
    expect(secondByHash.get(known)?.method).toBe("swapExactTokensForTokens");
    expect(secondByHash.get(known)?.methodLabel).toBe("swapExactTokensForTokens");
    store.close();
  });
});

describe("persistence", () => {
  test("a second enrichment run is idempotent", () => {
    const store = Store.open(":memory:");

    // swap with propagation
    const swap = seedTrade(store, 1, { feeNative: 1_000_000_000_000_000n });
    seedLeg(store, { txHash: swap, direction: "in", token: WETH, symbol: "WETH", amountBaseUnits: 500_000_000_000_000_000n });
    seedLeg(store, { txHash: swap, direction: "out", token: LONG, symbol: "LONG", amountBaseUnits: 100n });

    // partially priced out side: volume must stay null on both runs (not leg-derived partial sum)
    const partial = seedTrade(store, 2);
    seedLeg(store, { txHash: partial, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });
    seedLeg(store, { txHash: partial, direction: "out", token: LONG, symbol: "LONG", amountBaseUnits: 2n * 10n ** 18n });

    // token in + native in
    const nativeTx = seedTrade(store, 3);
    seedLeg(store, { txHash: nativeTx, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });

    const options = {
      network: "eth" as const,
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
      nativeTransfers: [nativeTransfer({ txHash: nativeTx, valueBaseUnits: 10n ** 18n })],
    };

    const first = enrichWallet(store, options);
    expect(first.updatedTrades).toBeGreaterThan(0);
    expect(first.updatedLegs).toBeGreaterThan(0);
    const firstByHash = new Map(first.records.map((record) => [record.txHash, record]));
    expect(firstByHash.get(swap)?.volumeUsd).toBe(1000);
    expect(firstByHash.get(partial)?.volumeUsd).toBeNull();
    expect(firstByHash.get(nativeTx)?.volumeUsd).toBe(2001);
    expect(firstByHash.get(nativeTx)?.legs.filter((leg) => leg.token === null)).toHaveLength(1);

    const firstLines = first.records.map(renderTradeRecordLine);
    const second = enrichWallet(store, options);
    expect(second.updatedTrades).toBe(0);
    expect(second.updatedLegs).toBe(0);
    const stripUsdSource = (line: string) => {
      const parsed = JSON.parse(line);
      for (const leg of parsed.legs) delete leg.usdSource;
      return parsed;
    };
    // Persisted derived USD becomes "provided" on the next pass; other fields stay identical.
    expect(second.records.map(renderTradeRecordLine).map(stripUsdSource)).toEqual(
      firstLines.map(stripUsdSource),
    );

    const nativeLegs = store
      .listLegs("eth", WALLET)
      .filter((leg) => leg.txHash === nativeTx && leg.token === null);
    expect(nativeLegs).toHaveLength(1);
    expect(nativeLegs[0]?.usdValue).toBe(2000);

    // persisted derived trade fields
    const stored = new Map(store.listTrades("eth", WALLET).map((trade) => [trade.txHash, trade]));
    expect(stored.get(swap)?.side).toBe("sell");
    expect(stored.get(swap)?.volumeUsd).toBe(1000);
    expect(stored.get(swap)?.feeUsd).toBe(2);
    const rawPartial = store.db
      .query<{ volume_usd: number | null }, [string, string, string]>(
        "SELECT volume_usd FROM trades WHERE network = ? AND wallet = ? AND tx_hash = ?",
      )
      .get("eth", WALLET, partial);
    expect(rawPartial?.volume_usd).toBeNull();
    store.close();
  });

  test("persist:false computes records without touching the store", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1, {
      method: "0x771d503f",
      feeNative: 1_000_000_000_000_000n,
    });
    seedLeg(store, { txHash: hash, direction: "out", token: LONG, symbol: "LONG", amountBaseUnits: 100n });

    const beforeLegs = store.listLegs("eth", WALLET).length;
    const beforeTrade = store.listTrades("eth", WALLET)[0]!;

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
      methodLabels: new Map([["0x771d503f", "swapExactTokensForTokens"]]),
      nativeTransfers: [nativeTransfer({ txHash: hash, valueBaseUnits: 10n ** 18n })],
      persist: false,
    });

    expect(result.updatedTrades).toBe(0);
    expect(result.updatedLegs).toBe(0);
    const record = result.records[0]!;
    expect(record.action).toBe("swap");
    expect(record.side).toBe("sell");
    expect(record.volumeUsd).toBe(2000);
    expect(record.feeUsd).toBe(2);
    expect(record.method).toBe("0x771d503f");
    expect(record.methodLabel).toBe("swapExactTokensForTokens");
    expect(record.legs).toHaveLength(2);
    expect(record.legs.find((leg) => leg.token === null)?.amountHuman).toBe("1");

    expect(store.listLegs("eth", WALLET)).toHaveLength(beforeLegs);
    const afterTrade = store.listTrades("eth", WALLET)[0]!;
    expect(afterTrade.method).toBe(beforeTrade.method);
    expect(afterTrade.feeUsd).toBe(beforeTrade.feeUsd);
    expect(afterTrade.volumeUsd).toBe(beforeTrade.volumeUsd);
    expect(afterTrade.side).toBe(beforeTrade.side);
    expect(store.listLegs("eth", WALLET).some((leg) => leg.token === null)).toBe(false);
    store.close();
  });
});

describe("renderTradeRecordLine", () => {
  test("writes one JSON line that parses back to the record", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1, { feeNative: 1_000_000_000_000_000n });
    seedLeg(store, { txHash: hash, direction: "in", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });
    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
    });
    const record = result.records[0]!;
    const line = renderTradeRecordLine(record);
    expect(line.includes("\n")).toBe(false);
    const parsed = JSON.parse(line);
    expect(parsed).toMatchObject({
      network: "eth",
      wallet: WALLET,
      txHash: hash,
      isoTime: new Date(1000 * 1000).toISOString(),
      action: "transfer_in",
      side: null,
      pairing: "partial",
      method: null,
      methodLabel: null,
      volumeUsd: 1,
      feeUsd: null,
      flags: [],
      source: "etherscan",
    });
    expect(parsed.feeNative).toBe("1000000000000000");
    expect(parsed.legs[0]).toMatchObject({
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: "1000000",
      amountHuman: "1",
      usdValue: 1,
      usdSource: "stable",
    });

    const plain = { ...record, feeNative: null };
    expect(renderTradeRecordLine(plain)).toBe(JSON.stringify(plain));
    expect(JSON.parse(renderTradeRecordLine(plain))).toEqual(plain);
    store.close();
  });
});

describe("fix 1 regressions", () => {
  test("wrap/unwrap is not a swap, has no side or computed volume, preserves source volume", () => {
    const store = Store.open(":memory:");

    const unwrap = seedTrade(store, 1);
    seedLeg(store, { txHash: unwrap, direction: "out", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n });
    seedLeg(store, { txHash: unwrap, direction: "in", token: null, symbol: "ETH", amountBaseUnits: 10n ** 18n });

    const wrapWithVolume = seedTrade(store, 2, { volumeUsd: 500 });
    seedLeg(store, { txHash: wrapWithVolume, direction: "out", token: null, symbol: "ETH", amountBaseUnits: 10n ** 18n });
    seedLeg(store, { txHash: wrapWithVolume, direction: "in", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n });

    const stableSwap = seedTrade(store, 3);
    seedLeg(store, { txHash: stableSwap, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n });
    seedLeg(store, { txHash: stableSwap, direction: "in", token: DAI, symbol: "DAI", amountBaseUnits: 10n ** 18n });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));

    const r1 = byHash.get(unwrap)!;
    expect(r1.action).toBe("wrap_unwrap");
    expect(r1.pairing).toBe("paired");
    expect(r1.side).toBeNull();
    expect(r1.volumeUsd).toBeNull();
    expect(r1.legs.every((leg) => leg.usdValue === 2000)).toBe(true);

    const r2 = byHash.get(wrapWithVolume)!;
    expect(r2.action).toBe("wrap_unwrap");
    expect(r2.side).toBeNull();
    expect(r2.volumeUsd).toBe(500);

    const r3 = byHash.get(stableSwap)!;
    expect(r3.action).toBe("swap");
    expect(r3.side).toBeNull();
    expect(r3.volumeUsd).toBe(1);

    // Wrap/unwrap rows keep a null stored volume instead of an out-leg fallback.
    const storedTrades = new Map(
      store.listTrades("eth", WALLET).map((trade) => [trade.txHash, trade]),
    );
    expect(storedTrades.get(unwrap)?.volumeUsd).toBeNull();
    expect(storedTrades.get(wrapWithVolume)?.volumeUsd).toBe(500);
    store.close();
  });

  test("decimals=0 legs stay unpriced and force side null on swaps", () => {
    const store = Store.open(":memory:");

    const stableZero = seedTrade(store, 1);
    seedLeg(store, {
      txHash: stableZero,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 0,
      amountBaseUnits: 1_000_000n,
    });

    const mappedZero = seedTrade(store, 2);
    seedLeg(store, {
      txHash: mappedZero,
      direction: "in",
      token: WETH,
      symbol: "WETH",
      decimals: 0,
      amountBaseUnits: 10n ** 18n,
    });

    const swapZero = seedTrade(store, 3);
    seedLeg(store, {
      txHash: swapZero,
      direction: "in",
      token: WETH,
      symbol: "WETH",
      amountBaseUnits: 500_000_000_000_000_000n,
    });
    seedLeg(store, {
      txHash: swapZero,
      direction: "out",
      token: LONG,
      symbol: "LONG",
      decimals: 0,
      amountBaseUnits: 100n,
    });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));

    expect(byHash.get(stableZero)?.legs[0]?.usdValue).toBeNull();
    expect(byHash.get(stableZero)?.volumeUsd).toBeNull();
    expect(byHash.get(mappedZero)?.legs[0]?.usdValue).toBeNull();

    const r3 = byHash.get(swapZero)!;
    expect(r3.action).toBe("swap");
    expect(r3.side).toBeNull();
    expect(r3.legs.find((leg) => leg.token === LONG)?.usdValue).toBeNull();
    expect(r3.volumeUsd).toBe(1000);
    store.close();
  });

  test("openPriceDb throws on missing path or invalid prices schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "enrich-prices-bad-"));
    try {
      const missing = join(dir, "missing.sqlite");
      expect(() => openPriceDb(missing)).toThrow(/price db not found or unreadable/);

      const noTable = join(dir, "empty.sqlite");
      const writer = new Database(noTable, { create: true });
      writer.exec("CREATE TABLE other (x INTEGER)");
      writer.close();
      expect(() => openPriceDb(noTable)).toThrow(/missing prices\(asset, ts, close\) schema/);

      const wrongSchema = join(dir, "wrong-schema.sqlite");
      const wrongWriter = new Database(wrongSchema, { create: true });
      wrongWriter.exec("CREATE TABLE prices (x INTEGER)");
      wrongWriter.close();
      expect(() => openPriceDb(wrongSchema)).toThrow(/missing prices\(asset, ts, close\) schema/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Store.listTrades does not fabricate volume from priced legs", () => {
    const store = Store.open(":memory:");
    const partial = seedTrade(store, 1);
    seedLeg(store, { txHash: partial, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n, usdValue: 1 });
    seedLeg(store, { txHash: partial, direction: "out", token: LONG, symbol: "LONG", amountBaseUnits: 10n ** 18n, usdValue: null });

    const complete = seedTrade(store, 2);
    seedLeg(store, { txHash: complete, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 2_000_000n, usdValue: 2 });
    seedLeg(store, { txHash: complete, direction: "out", token: DAI, symbol: "DAI", amountBaseUnits: 3n * 10n ** 18n, usdValue: 3 });

    const withVolume = seedTrade(store, 3, { volumeUsd: 12.5 });
    seedLeg(store, { txHash: withVolume, direction: "out", token: USDC, symbol: "USDC", decimals: 6, amountBaseUnits: 1_000_000n, usdValue: 9 });

    const trades = new Map(store.listTrades("eth", WALLET).map((trade) => [trade.txHash, trade]));
    expect(trades.get(partial)?.volumeUsd).toBeNull();
    expect(trades.get(complete)?.volumeUsd).toBeNull();
    expect(trades.get(withVolume)?.volumeUsd).toBe(12.5);
    store.close();
  });
});

describe("native retry merging", () => {
  test("retry replaces a derived native leg, recomputes USD and stale stored volume", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1);
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000_000n,
    });

    const base = {
      network: "eth" as const,
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    };
    const run1 = enrichWallet(store, {
      ...base,
      nativeTransfers: [
        nativeTransfer({
          txHash: hash,
          from: WALLET,
          to: OTHER,
          valueBaseUnits: 10n ** 18n,
        }),
      ],
    });
    const r1 = run1.records[0]!;
    expect(r1.volumeUsd).toBe(2000);
    expect(r1.legs.find((leg) => leg.token === null)?.usdSource).toBe("series");
    expect(run1.updatedLegs).toBe(2);
    expect(run1.updatedTrades).toBe(1);
    expect(store.listTrades("eth", WALLET)[0]?.volumeUsd).toBe(2000);

    const transfers2 = [
      nativeTransfer({
        txHash: hash,
        from: OTHER,
        to: WALLET,
        valueBaseUnits: 500_000_000_000_000_000n,
      }),
      nativeTransfer({
        txHash: hash,
        from: WALLET,
        to: OTHER,
        valueBaseUnits: 2n * 10n ** 18n,
      }),
    ];
    const run2 = enrichWallet(store, { ...base, nativeTransfers: transfers2 });
    const r2 = run2.records[0]!;
    const nativeIn = r2.legs.find((leg) => leg.token === null && leg.direction === "in")!;
    const nativeOut = r2.legs.find((leg) => leg.token === null && leg.direction === "out")!;
    expect(nativeIn.amountBaseUnits).toBe((500_000_000_000_000_000n).toString());
    expect(nativeIn.usdValue).toBe(1000);
    expect(nativeIn.usdSource).toBe("series");
    expect(nativeOut.amountBaseUnits).toBe((2n * 10n ** 18n).toString());
    expect(nativeOut.usdValue).toBe(4000);
    expect(nativeOut.usdSource).toBe("series");
    expect(r2.volumeUsd).toBe(4000);
    expect(run2.updatedLegs).toBe(2);
    expect(run2.updatedTrades).toBe(1);

    const storedLegs = store
      .listLegs("eth", WALLET)
      .filter((leg) => leg.txHash === hash && leg.token === null);
    expect(storedLegs).toHaveLength(2);
    expect(
      storedLegs.find((leg) => leg.direction === "in")?.amountBaseUnits,
    ).toBe(500_000_000_000_000_000n);
    expect(storedLegs.find((leg) => leg.direction === "in")?.usdValue).toBe(1000);
    expect(
      storedLegs.find((leg) => leg.direction === "out")?.amountBaseUnits,
    ).toBe(2n * 10n ** 18n);
    expect(storedLegs.find((leg) => leg.direction === "out")?.usdValue).toBe(4000);
    expect(store.listTrades("eth", WALLET)[0]?.volumeUsd).toBe(4000);
    const rawVolume = store.db
      .query<{ volume_usd: number | null }, [string, string, string]>(
        "SELECT volume_usd FROM trades WHERE network = ? AND wallet = ? AND tx_hash = ?",
      )
      .get("eth", WALLET, hash);
    expect(rawVolume?.volume_usd).toBe(4000);

    const run3 = enrichWallet(store, { ...base, nativeTransfers: transfers2 });
    expect(run3.updatedTrades).toBe(0);
    expect(run3.updatedLegs).toBe(0);
    const stripUsdSource = (line: string) => {
      const parsed = JSON.parse(line);
      for (const leg of parsed.legs) delete leg.usdSource;
      return parsed;
    };
    expect(run3.records.map(renderTradeRecordLine).map(stripUsdSource)).toEqual(
      run2.records.map(renderTradeRecordLine).map(stripUsdSource),
    );
    store.close();
  });

  test("missing or cancelled native transfers leave existing native legs untouched", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 2);
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000_000n,
    });
    const base = {
      network: "eth" as const,
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    };
    const outOnly = [
      nativeTransfer({
        txHash: hash,
        from: WALLET,
        to: OTHER,
        valueBaseUnits: 10n ** 18n,
      }),
    ];

    enrichWallet(store, { ...base, nativeTransfers: outOnly });
    const nativeLegs = () =>
      store.listLegs("eth", WALLET).filter((leg) => leg.txHash === hash && leg.token === null);
    expect(nativeLegs()).toHaveLength(1);
    expect(nativeLegs()[0]?.amountBaseUnits).toBe(10n ** 18n);

    const noNative = enrichWallet(store, { ...base, nativeTransfers: [] });
    expect(noNative.updatedTrades).toBe(0);
    expect(noNative.updatedLegs).toBe(0);
    expect(nativeLegs()).toHaveLength(1);
    expect(nativeLegs()[0]?.amountBaseUnits).toBe(10n ** 18n);

    const cancelled = enrichWallet(store, {
      ...base,
      nativeTransfers: [
        nativeTransfer({
          txHash: hash,
          from: OTHER,
          to: WALLET,
          valueBaseUnits: 10n ** 18n,
        }),
        nativeTransfer({
          txHash: hash,
          from: WALLET,
          to: OTHER,
          valueBaseUnits: 10n ** 18n,
        }),
      ],
    });
    expect(cancelled.updatedTrades).toBe(0);
    expect(cancelled.updatedLegs).toBe(0);
    expect(nativeLegs()).toHaveLength(1);
    expect(nativeLegs()[0]?.direction).toBe("out");
    expect(nativeLegs()[0]?.amountBaseUnits).toBe(10n ** 18n);
    store.close();
  });
});

describe("side precedence and ambiguity", () => {
  test("source-provided side wins over derived side and rerun is idempotent", () => {
    const store = Store.open(":memory:");
    const derivedSell = seedTrade(store, 1, { side: "buy" });
    seedLeg(store, {
      txHash: derivedSell,
      direction: "in",
      token: WETH,
      symbol: "WETH",
      amountBaseUnits: 10n ** 18n,
    });
    seedLeg(store, {
      txHash: derivedSell,
      direction: "out",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 100n,
    });
    const derivedNone = seedTrade(store, 2, { side: "buy" });
    seedLeg(store, {
      txHash: derivedNone,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
    });

    const options = {
      network: "eth" as const,
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    };
    const first = enrichWallet(store, options);
    const byHash = new Map(first.records.map((record) => [record.txHash, record]));
    expect(byHash.get(derivedSell)?.side).toBe("buy");
    expect(byHash.get(derivedNone)?.side).toBe("buy");
    const storedSides = new Map(
      store.listTrades("eth", WALLET).map((trade) => [trade.txHash, trade.side]),
    );
    expect(storedSides.get(derivedSell)).toBe("buy");
    expect(storedSides.get(derivedNone)).toBe("buy");

    const second = enrichWallet(store, options);
    expect(second.updatedTrades).toBe(0);
    expect(second.updatedLegs).toBe(0);
    const secondByHash = new Map(second.records.map((record) => [record.txHash, record]));
    expect(secondByHash.get(derivedSell)?.side).toBe("buy");
    expect(secondByHash.get(derivedNone)?.side).toBe("buy");
    store.close();
  });

  test("ambiguous quote and non-quote legs on both sides leave side null", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1);
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
    });
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 100n,
    });
    seedLeg(store, {
      txHash: hash,
      direction: "out",
      token: DAI,
      symbol: "DAI",
      amountBaseUnits: 10n ** 18n,
    });
    seedLeg(store, {
      txHash: hash,
      direction: "out",
      token: LONG2,
      symbol: "LONG2",
      amountBaseUnits: 100n,
    });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const record = result.records[0]!;
    expect(record.action).toBe("swap");
    expect(record.side).toBeNull();
    expect(store.listTrades("eth", WALLET)[0]?.side).toBeNull();
    store.close();
  });
});

describe("deriveTradeSemantics", () => {
  const leg = (
    overrides: Partial<SemanticLegInput> &
      Pick<SemanticLegInput, "direction" | "amountBaseUnits">,
  ): SemanticLegInput => ({
    token: LONG,
    symbol: "LONG",
    decimals: 18,
    ...overrides,
  });

  test("empty legs are unknown with no flags", () => {
    expect(deriveTradeSemantics("eth", [])).toEqual({
      action: "unknown",
      side: null,
      flags: [],
    });
  });

  test("standard wallet side semantics for quote vs non-quote swaps", () => {
    const buy = deriveTradeSemantics("eth", [
      leg({
        direction: "out",
        token: USDC,
        symbol: "USDC",
        decimals: 6,
        amountBaseUnits: "1000000",
      }),
      leg({ direction: "in", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(buy).toEqual({ action: "swap", side: "buy", flags: [] });

    const sell = deriveTradeSemantics("eth", [
      leg({ direction: "in", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n }),
      leg({ direction: "out", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(sell).toEqual({ action: "swap", side: "sell", flags: [] });

    const stableAcrossWrapped = deriveTradeSemantics("eth", [
      leg({
        direction: "in",
        token: USDC,
        symbol: "USDC",
        decimals: 6,
        amountBaseUnits: 1_000_000n,
      }),
      leg({ direction: "out", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(stableAcrossWrapped).toEqual({ action: "swap", side: "sell", flags: [] });

    const longBothSides = deriveTradeSemantics("eth", [
      leg({ direction: "in", amountBaseUnits: 100n }),
      leg({ direction: "out", token: LONG2, symbol: "LONG2", amountBaseUnits: 100n }),
    ]);
    expect(longBothSides.side).toBeNull();

    const wrap = deriveTradeSemantics("eth", [
      leg({ direction: "out", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n }),
      leg({
        direction: "in",
        token: null,
        symbol: "ETH",
        amountBaseUnits: 10n ** 18n,
      }),
    ]);
    expect(wrap).toEqual({ action: "wrap_unwrap", side: null, flags: [] });
  });

  test("quote tiers resolve quote-quote swaps", () => {
    const stableOutWrappedIn = deriveTradeSemantics("polygon_pos", [
      leg({
        direction: "out",
        token: POLYGON_USDC,
        symbol: "USDC",
        decimals: 6,
        amountBaseUnits: 1_000_000n,
      }),
      leg({ direction: "in", token: WPOL, symbol: "WPOL", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(stableOutWrappedIn).toEqual({ action: "swap", side: "buy", flags: [] });

    const wrappedOutStableIn = deriveTradeSemantics("polygon_pos", [
      leg({ direction: "out", token: WPOL, symbol: "WPOL", amountBaseUnits: 10n ** 18n }),
      leg({
        direction: "in",
        token: POLYGON_USDC,
        symbol: "USDC",
        decimals: 6,
        amountBaseUnits: 1_000_000n,
      }),
    ]);
    expect(wrappedOutStableIn).toEqual({ action: "swap", side: "sell", flags: [] });

    const wethOutWbtcIn = deriveTradeSemantics("eth", [
      leg({ direction: "out", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n }),
      leg({
        direction: "in",
        token: WBTC_ETH,
        symbol: "WBTC",
        decimals: 8,
        amountBaseUnits: 100_000_000n,
      }),
    ]);
    expect(wethOutWbtcIn).toEqual({ action: "swap", side: "buy", flags: [] });

    const wbtcOutWethIn = deriveTradeSemantics("eth", [
      leg({
        direction: "out",
        token: WBTC_ETH,
        symbol: "WBTC",
        decimals: 8,
        amountBaseUnits: 100_000_000n,
      }),
      leg({ direction: "in", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(wbtcOutWethIn).toEqual({ action: "swap", side: "sell", flags: [] });

    const wpolyOutBridgedEthIn = deriveTradeSemantics("polygon_pos", [
      leg({ direction: "out", token: WPOL, symbol: "WPOL", amountBaseUnits: 10n ** 18n }),
      leg({
        direction: "in",
        token: BRIDGED_ETH_POLYGON,
        symbol: "WETH",
        amountBaseUnits: 10n ** 18n,
      }),
    ]);
    expect(wpolyOutBridgedEthIn).toEqual({ action: "swap", side: "buy", flags: [] });

    const bridgedEthOutWpolyIn = deriveTradeSemantics("polygon_pos", [
      leg({
        direction: "out",
        token: BRIDGED_ETH_POLYGON,
        symbol: "WETH",
        amountBaseUnits: 10n ** 18n,
      }),
      leg({ direction: "in", token: WPOL, symbol: "WPOL", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(bridgedEthOutWpolyIn).toEqual({ action: "swap", side: "sell", flags: [] });
  });

  test("equal quote tiers, non-quote legs, zero decimals, and wraps stay null", () => {
    const stableTie = deriveTradeSemantics("eth", [
      leg({
        direction: "in",
        token: USDC,
        symbol: "USDC",
        decimals: 6,
        amountBaseUnits: 1_000_000n,
      }),
      leg({ direction: "out", token: DAI, symbol: "DAI", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(stableTie).toEqual({ action: "swap", side: null, flags: [] });

    const majorTie = deriveTradeSemantics("avax", [
      leg({ direction: "in", token: AVAX_ETH, symbol: "ETH", amountBaseUnits: 10n ** 18n }),
      leg({ direction: "out", token: AVAX_BTC, symbol: "BTC", decimals: 8, amountBaseUnits: 100_000_000n }),
    ]);
    expect(majorTie).toEqual({ action: "swap", side: null, flags: [] });

    const tokenToken = deriveTradeSemantics("eth", [
      leg({ direction: "out", amountBaseUnits: 10n ** 18n }),
      leg({ direction: "in", token: LONG2, symbol: "LONG2", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(tokenToken).toEqual({ action: "swap", side: null, flags: [] });

    const zeroDecimals = deriveTradeSemantics("polygon_pos", [
      leg({
        direction: "out",
        token: POLYGON_USDC,
        symbol: "USDC",
        decimals: 6,
        amountBaseUnits: 1_000_000n,
      }),
      leg({
        direction: "in",
        token: WPOL,
        symbol: "WPOL",
        decimals: 0,
        amountBaseUnits: 10n ** 18n,
      }),
    ]);
    expect(zeroDecimals).toEqual({ action: "swap", side: null, flags: [] });

    const ethWrap = deriveTradeSemantics("eth", [
      leg({ direction: "out", token: WETH, symbol: "WETH", amountBaseUnits: 10n ** 18n }),
      leg({ direction: "in", token: null, symbol: "ETH", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(ethWrap).toEqual({ action: "wrap_unwrap", side: null, flags: [] });

    const polyWrap = deriveTradeSemantics("polygon_pos", [
      leg({ direction: "out", token: WPOL, symbol: "WPOL", amountBaseUnits: 10n ** 18n }),
      leg({ direction: "in", token: null, symbol: "POL", amountBaseUnits: 10n ** 18n }),
    ]);
    expect(polyWrap).toEqual({ action: "wrap_unwrap", side: null, flags: [] });
  });

  test("dust, passive_inbound, and spam_airdrop flags", () => {
    const solLamport = deriveTradeSemantics(
      "solana",
      [
        leg({
          direction: "in",
          token: null,
          symbol: null,
          decimals: 9,
          amountBaseUnits: 1n,
        }),
      ],
      { method: null, feeNative: 5000n },
    );
    expect(solLamport.action).toBe("transfer_in");
    expect(solLamport.flags).toEqual(["dust", "passive_inbound"]);

    const tinyEvmNative = deriveTradeSemantics("eth", [
      leg({
        direction: "in",
        token: null,
        symbol: "ETH",
        amountBaseUnits: 1n,
      }),
    ]);
    expect(tinyEvmNative.flags).toEqual(["dust", "passive_inbound"]);

    const suspiciousAirdrop = deriveTradeSemantics("eth", [
      leg({
        direction: "in",
        symbol: "CLAIM https://free-aio.io",
        amountBaseUnits: 10n ** 18n,
      }),
    ]);
    expect(suspiciousAirdrop.action).toBe("transfer_in");
    expect(suspiciousAirdrop.flags).toEqual(["passive_inbound", "spam_airdrop"]);

    const plainInbound = deriveTradeSemantics("eth", [
      leg({
        direction: "in",
        token: USDC,
        symbol: "USDC",
        decimals: 6,
        amountBaseUnits: 1_000_000n,
      }),
    ]);
    expect(plainInbound.flags).toEqual(["passive_inbound"]);

    const paidInbound = deriveTradeSemantics(
      "eth",
      [
        leg({
          direction: "in",
          token: USDC,
          symbol: "USDC",
          decimals: 6,
          amountBaseUnits: 1_000_000n,
        }),
      ],
      { method: null, feeNative: 21_000n },
    );
    expect(paidInbound.flags).toEqual([]);

    const methodInbound = deriveTradeSemantics(
      "eth",
      [
        leg({
          direction: "in",
          token: USDC,
          symbol: "USDC",
          decimals: 6,
          amountBaseUnits: 1_000_000n,
        }),
      ],
      { method: "0x12345678", feeNative: null },
    );
    expect(methodInbound.flags).toEqual([]);
  });
});

describe("semantic flags through enrichment", () => {
  test("attaches dust, passive_inbound, and spam_airdrop to enriched records", () => {
    const store = Store.open(":memory:");
    const airdrop = seedTrade(store, 1);
    seedLeg(store, {
      txHash: airdrop,
      direction: "in",
      token: LONG,
      symbol: "https://claim-airdrop.io",
      amountBaseUnits: 10n ** 18n,
    });
    const tiny = seedTrade(store, 2);
    seedLeg(store, {
      txHash: tiny,
      direction: "in",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 1n,
    });
    const plain = seedTrade(store, 3);
    seedLeg(store, {
      txHash: plain,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
    });
    const paid = seedTrade(store, 4, { feeNative: 21_000n });
    seedLeg(store, {
      txHash: paid,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
    });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
    });
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));
    expect(byHash.get(airdrop)?.action).toBe("transfer_in");
    expect(byHash.get(airdrop)?.flags).toEqual(["passive_inbound", "spam_airdrop"]);
    expect(byHash.get(tiny)?.flags).toEqual(["dust", "passive_inbound"]);
    expect(byHash.get(plain)?.flags).toEqual(["passive_inbound"]);
    expect(byHash.get(paid)?.flags).toEqual([]);
    store.close();
  });
});

describe("USD provenance", () => {
  test("records provided, stable, series, swap_implied, and null sources", () => {
    const store = Store.open(":memory:");
    const swap = seedTrade(store, 1);
    seedLeg(store, {
      txHash: swap,
      direction: "out",
      token: WETH,
      symbol: "WETH",
      amountBaseUnits: 10n ** 18n,
    });
    seedLeg(store, {
      txHash: swap,
      direction: "in",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 100n,
    });

    const stableSwap = seedTrade(store, 2);
    seedLeg(store, {
      txHash: stableSwap,
      direction: "out",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
    });
    seedLeg(store, {
      txHash: stableSwap,
      direction: "in",
      token: LONG2,
      symbol: "LONG2",
      amountBaseUnits: 100n,
    });

    const unpriced = seedTrade(store, 3);
    seedLeg(store, {
      txHash: unpriced,
      direction: "out",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 100n,
    });

    const zeroDecimals = seedTrade(store, 4);
    seedLeg(store, {
      txHash: zeroDecimals,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 0,
      amountBaseUnits: 1_000_000n,
    });

    const providedStable = seedTrade(store, 5);
    seedLeg(store, {
      txHash: providedStable,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
      usdValue: 99,
    });

    const providedSeries = seedTrade(store, 6);
    seedLeg(store, {
      txHash: providedSeries,
      direction: "in",
      token: WETH,
      symbol: "WETH",
      amountBaseUnits: 10n ** 18n,
      usdValue: 777,
    });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
    });
    const byHash = new Map(result.records.map((record) => [record.txHash, record]));

    const r1 = byHash.get(swap)!;
    const r1Weth = r1.legs.find((leg) => leg.token === WETH)!;
    const r1Long = r1.legs.find((leg) => leg.token === LONG)!;
    expect(r1Weth.usdValue).toBe(2000);
    expect(r1Weth.usdSource).toBe("series");
    expect(r1Long.usdValue).toBe(2000);
    expect(r1Long.usdSource).toBe("swap_implied");

    const r2 = byHash.get(stableSwap)!;
    const r2Usdc = r2.legs.find((leg) => leg.token === USDC)!;
    const r2Long = r2.legs.find((leg) => leg.token === LONG2)!;
    expect(r2Usdc.usdValue).toBe(1);
    expect(r2Usdc.usdSource).toBe("stable");
    expect(r2Long.usdValue).toBe(1);
    expect(r2Long.usdSource).toBe("swap_implied");

    const r3 = byHash.get(unpriced)!;
    expect(r3.legs[0]?.usdValue).toBeNull();
    expect(r3.legs[0]?.usdSource).toBeNull();

    const r4 = byHash.get(zeroDecimals)!;
    expect(r4.legs[0]?.usdValue).toBeNull();
    expect(r4.legs[0]?.usdSource).toBeNull();

    const r5 = byHash.get(providedStable)!;
    expect(r5.legs[0]?.usdValue).toBe(99);
    expect(r5.legs[0]?.usdSource).toBe("provided");

    const r6 = byHash.get(providedSeries)!;
    expect(r6.legs[0]?.usdValue).toBe(777);
    expect(r6.legs[0]?.usdSource).toBe("provided");
    store.close();
  });
});

describe("native replacement provenance", () => {
  test("resets a replaced native leg's provided USD and recomputes provenance", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1);
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000_000n,
    });
    seedLeg(store, {
      txHash: hash,
      direction: "out",
      token: null,
      symbol: "ETH",
      amountBaseUnits: 10n ** 18n,
      usdValue: 50,
    });

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
      nativeTransfers: [
        nativeTransfer({
          txHash: hash,
          from: WALLET,
          to: OTHER,
          valueBaseUnits: 2n * 10n ** 18n,
        }),
      ],
    });
    const nativeOut = result.records[0]!.legs.find(
      (leg) => leg.token === null && leg.direction === "out",
    )!;
    expect(nativeOut.amountBaseUnits).toBe((2n * 10n ** 18n).toString());
    expect(nativeOut.usdValue).toBe(4000);
    expect(nativeOut.usdSource).toBe("series");
    const stored = store
      .listLegs("eth", WALLET)
      .find((leg) => leg.txHash === hash && leg.token === null && leg.direction === "out");
    expect(stored?.usdValue).toBe(4000);
    store.close();
  });
});

function swapEvidence(
  overrides: Partial<ReceiptEvidenceRecord> = {},
): ReceiptEvidenceRecord {
  const base: ReceiptEvidenceRecord = {
    network: "eth",
    txHash: tx(1),
    blockNumber: 101,
    wallet: WALLET,
    walletResolution: "explicit",
    action: "swap",
    status: "success",
    legs: [
      { direction: "in", token: LONG, amountBaseUnits: (5n * 10n ** 18n).toString() },
      { direction: "out", token: USDC, amountBaseUnits: "10000000" },
    ],
    transfers: [],
    swaps: [],
    exchangeRate: {
      inToken: LONG,
      outToken: USDC,
      inAmountHuman: "5",
      outAmountHuman: "10",
      outPerIn: 2,
      usdPerIn: 2,
      usdPerOut: null,
    },
    source: "receipt",
    confidence: 0.9,
  };
  return { ...base, ...overrides };
}

describe("receipt evidence fallback", () => {
  test("fills missing leg USD from persisted same-tx receipt evidence", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1);
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 5n * 10n ** 18n,
    });
    store.upsertSwapEvidence(swapEvidence({ txHash: hash }));

    const off = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({}),
      persist: false,
    });
    expect(off.records[0]?.legs[0]?.usdValue).toBeNull();
    expect("receiptEvidence" in off.records[0]!).toBe(false);

    const on = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({}),
      receiptEvidence: true,
    });
    const record = on.records[0]!;
    expect(record.legs[0]?.usdValue).toBe(10);
    expect(record.legs[0]?.usdSource).toBe("receipt_evidence");
    expect(record.receiptEvidence).toEqual({
      status: "filled",
      filledLegs: 1,
      reason: null,
    });
    expect(record.volumeUsd).toBe(10);
    expect(store.listLegs("eth", WALLET)[0]?.usdValue).toBe(10);
    store.close();
  });

  test("matches a native leg against the zero address identity", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1);
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: null,
      symbol: "ETH",
      decimals: 18,
      amountBaseUnits: 10n ** 18n,
    });
    const zero = "0x0000000000000000000000000000000000000000";
    store.upsertSwapEvidence(
      swapEvidence({
        txHash: hash,
        legs: [
          { direction: "in", token: zero, amountBaseUnits: (10n ** 18n).toString() },
          { direction: "out", token: USDC, amountBaseUnits: "2000000000" },
        ],
        exchangeRate: {
          inToken: zero,
          outToken: USDC,
          inAmountHuman: "1",
          outAmountHuman: "2000",
          outPerIn: 2000,
          usdPerIn: 2000,
          usdPerOut: null,
        },
      }),
    );

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({}),
      receiptEvidence: true,
    });
    expect(result.records[0]?.legs[0]?.usdValue).toBe(2000);
    expect(result.records[0]?.legs[0]?.usdSource).toBe("receipt_evidence");
    store.close();
  });

  test("never overwrites authoritative USD from normal enrichment", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1);
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: WETH,
      symbol: "WETH",
      amountBaseUnits: 500_000_000_000_000_000n,
    });
    store.upsertSwapEvidence(
      swapEvidence({
        txHash: hash,
        legs: [
          {
            direction: "in",
            token: WETH,
            amountBaseUnits: 500_000_000_000_000_000n.toString(),
          },
          { direction: "out", token: USDC, amountBaseUnits: "1500000000" },
        ],
        exchangeRate: {
          inToken: WETH,
          outToken: USDC,
          inAmountHuman: "0.5",
          outAmountHuman: "1500",
          outPerIn: 3000,
          usdPerIn: 3000,
          usdPerOut: null,
        },
      }),
    );

    const result = enrichWallet(store, {
      network: "eth",
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({ ETH: 2000 }),
      receiptEvidence: true,
    });
    const record = result.records[0]!;
    expect(record.legs[0]?.usdValue).toBe(1000);
    expect(record.legs[0]?.usdSource).toBe("series");
    expect(record.receiptEvidence).toEqual({
      status: "not_filled",
      filledLegs: 0,
      reason: "usd_already_present",
    });
    store.close();
  });

  test("leaves USD null with a reason on token, amount, decimals, or shape mismatch", () => {
    const cases: Array<{
      name: string;
      tradeDecimals?: number;
      evidence: Partial<ReceiptEvidenceRecord>;
      reason: string;
    }> = [
      {
        name: "token",
        evidence: {
          legs: [
            { direction: "in", token: LONG2, amountBaseUnits: (5n * 10n ** 18n).toString() },
            { direction: "out", token: USDC, amountBaseUnits: "10000000" },
          ],
          exchangeRate: {
            inToken: LONG2,
            outToken: USDC,
            inAmountHuman: "5",
            outAmountHuman: "10",
            outPerIn: 2,
            usdPerIn: 2,
            usdPerOut: null,
          },
        },
        reason: "token_mismatch",
      },
      {
        name: "amount",
        evidence: {
          legs: [
            { direction: "in", token: LONG, amountBaseUnits: (6n * 10n ** 18n).toString() },
            { direction: "out", token: USDC, amountBaseUnits: "10000000" },
          ],
        },
        reason: "amount_mismatch",
      },
      {
        name: "decimals",
        tradeDecimals: 6,
        evidence: {},
        reason: "decimals_mismatch",
      },
      {
        name: "ambiguous",
        evidence: {
          legs: [
            { direction: "in", token: LONG, amountBaseUnits: (5n * 10n ** 18n).toString() },
            { direction: "out", token: USDC, amountBaseUnits: "10000000" },
            { direction: "out", token: WETH, amountBaseUnits: "1000000000000000" },
          ],
        },
        reason: "evidence_ambiguous",
      },
    ];

    for (const testCase of cases) {
      const store = Store.open(":memory:");
      const hash = seedTrade(store, 1);
      seedLeg(store, {
        txHash: hash,
        direction: "in",
        token: LONG,
        symbol: "LONG",
        decimals: testCase.tradeDecimals ?? 18,
        amountBaseUnits: 5n * 10n ** 18n,
      });
      store.upsertSwapEvidence(swapEvidence({ txHash: hash, ...testCase.evidence }));

      const result = enrichWallet(store, {
        network: "eth",
        wallet: WALLET,
        sinceSec: 0,
        untilSec: 2000,
        prices: fakePrices({}),
        receiptEvidence: true,
      });
      const record = result.records[0]!;
      expect(record.legs[0]?.usdValue, testCase.name).toBeNull();
      expect(record.legs[0]?.usdSource, testCase.name).toBeNull();
      expect(record.receiptEvidence, testCase.name).toEqual({
        status: "not_filled",
        filledLegs: 0,
        reason: testCase.reason,
      });
      store.close();
    }
  });

  test("rerunning with receipt evidence is idempotent", () => {
    const store = Store.open(":memory:");
    const hash = seedTrade(store, 1);
    seedLeg(store, {
      txHash: hash,
      direction: "in",
      token: LONG,
      symbol: "LONG",
      amountBaseUnits: 5n * 10n ** 18n,
    });
    store.upsertSwapEvidence(swapEvidence({ txHash: hash }));
    const options = {
      network: "eth" as const,
      wallet: WALLET,
      sinceSec: 0,
      untilSec: 2000,
      prices: fakePrices({}),
      receiptEvidence: true,
    };
    const first = enrichWallet(store, options);
    const second = enrichWallet(store, options);
    expect(first.records[0]?.legs[0]?.usdValue).toBe(10);
    expect(second.records[0]?.legs[0]?.usdValue).toBe(10);
    expect(second.records[0]?.legs[0]?.usdSource).toBe("provided");
    expect(second.records[0]?.volumeUsd).toBe(10);
    expect(store.listLegs("eth", WALLET)).toHaveLength(1);
    expect(store.listTrades("eth", WALLET)).toHaveLength(1);
    expect(store.listSwapEvidence("eth", WALLET)).toHaveLength(1);
    store.close();
  });
});
