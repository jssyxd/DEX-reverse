import { afterEach, describe, expect, test } from "bun:test";
import type { GeckoTradeDraft } from "../src/sources/adapters";
import {
  aggregateWalletTrades,
  discoverTiers,
  persistDiscoveredTrades,
} from "../src/recon/discover";
import { discoverHolderTiers } from "../src/recon/holders";
import { Store } from "../src/store/store";
import { parseAddress } from "../src/domain/ids";

const originalFetch = globalThis.fetch;
const originalInterval = process.env.RECON_GECKO_INTERVAL_MS;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalInterval === undefined) delete process.env.RECON_GECKO_INTERVAL_MS;
  else process.env.RECON_GECKO_INTERVAL_MS = originalInterval;
});

function walletAddress(n: number): string {
  return `0x${n.toString(16).padStart(40, "0")}`;
}

function txHash(n: number): string {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

function addr(n: number): GeckoTradeDraft["wallet"] {
  return walletAddress(n) as GeckoTradeDraft["wallet"];
}

function draft(
  wallet: number,
  options: {
    pool?: string;
    kind?: "buy" | "sell";
    volumeUsd?: number;
    blockTimestamp?: number;
  } = {},
): GeckoTradeDraft {
  return {
    network: "eth",
    pool: (options.pool ?? "pool-a") as GeckoTradeDraft["pool"],
    wallet: addr(wallet),
    txHash: txHash(wallet) as GeckoTradeDraft["txHash"],
    blockNumber: 1,
    blockTimestamp: options.blockTimestamp ?? 1_000,
    kind: options.kind ?? "buy",
    fromToken: `0x${"a".repeat(40)}` as GeckoTradeDraft["fromToken"],
    toToken: `0x${"b".repeat(40)}` as GeckoTradeDraft["toToken"],
    fromAmountHuman: "1",
    toAmountHuman: "1",
    volumeUsd: options.volumeUsd ?? 10,
    fromPriceUsd: 1,
    toPriceUsd: 1,
  };
}

function jsonResponse(body: unknown, status = 200, statusText = "OK"): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(handler: (url: string) => Response): string[] {
  const calls: string[] = [];
  globalThis.fetch = ((input: unknown) => {
    let url: string;
    if (typeof input === "string") url = input;
    else if (input instanceof URL) url = input.href;
    else if (input instanceof Request) url = input.url;
    else url = String(input);
    calls.push(url);
    return Promise.resolve(handler(url));
  }) as typeof fetch;
  return calls;
}

function poolWire(address: string): unknown {
  return {
    id: `eth_${address}`,
    type: "pool",
    attributes: {
      address,
      name: `Pool ${address}`,
      reserve_in_usd: "1000",
      volume_usd: { h24: "100" },
    },
  };
}

function tradeWire(options: {
  wallet: string;
  tx: string;
  ts: string;
  kind: "buy" | "sell";
  volume: string;
  anomalous?: boolean;
}): unknown {
  return {
    id: `trade-${options.tx}`,
    type: "trade",
    attributes: {
      block_number: 1,
      block_timestamp: options.ts,
      tx_hash: options.tx,
      tx_from_address: options.wallet,
      kind: options.kind,
      from_token_address: `0x${"a".repeat(40)}`,
      to_token_address: `0x${"b".repeat(40)}`,
      from_token_amount: "1",
      to_token_amount: "2",
      price_from_in_usd: "1",
      price_to_in_usd: "1",
      volume_in_usd: options.volume,
      is_anomalous: options.anomalous ?? false,
    },
  };
}

describe("aggregateWalletTrades", () => {
  test("ranks by volume desc, then trade count desc, then address asc", () => {
    const trades: GeckoTradeDraft[] = [
      draft(2, { volumeUsd: 100, blockTimestamp: 10 }),
      draft(1, { volumeUsd: 100, blockTimestamp: 10 }),
      draft(1, { volumeUsd: 100, blockTimestamp: 20 }),
      draft(3, { volumeUsd: 100, blockTimestamp: 10 }),
      draft(4, { volumeUsd: 250, blockTimestamp: 10 }),
    ];
    const { ranked } = aggregateWalletTrades("eth", trades);
    expect(ranked.map((row) => row.address)).toEqual([
      walletAddress(4),
      walletAddress(1),
      walletAddress(2),
      walletAddress(3),
    ]);
    expect(ranked.map((row) => row.rank)).toEqual([1, 2, 3, 4]);
  });

  test("builds ascending tiers, marking reached versus partial counts", () => {
    const trades: GeckoTradeDraft[] = [
      draft(1, { volumeUsd: 30, blockTimestamp: 1 }),
      draft(2, { volumeUsd: 20, blockTimestamp: 1 }),
      draft(3, { volumeUsd: 10, blockTimestamp: 1 }),
    ];
    const { tiers, uniqueWallets } = aggregateWalletTrades("eth", trades, [5, 2, 3]);
    expect(uniqueWallets).toBe(3);
    expect(tiers.map((tier) => tier.target)).toEqual([2, 3, 5]);
    expect(tiers[0]).toMatchObject({ target: 2, reached: true, count: 2 });
    expect(tiers[0]?.addresses.map((row) => row.address)).toEqual([
      walletAddress(1),
      walletAddress(2),
    ]);
    expect(tiers[1]).toMatchObject({ target: 3, reached: true, count: 3 });
    expect(tiers[2]).toMatchObject({ target: 5, reached: false, count: 3 });
  });

  test("dedupes a wallet across pools and tracks counts, volume, pools, and seen range", () => {
    const trades: GeckoTradeDraft[] = [
      draft(1, { pool: "pool-a", kind: "buy", volumeUsd: 10, blockTimestamp: 100 }),
      draft(1, { pool: "pool-b", kind: "sell", volumeUsd: 20, blockTimestamp: 300 }),
      draft(1, { pool: "pool-a", kind: "buy", volumeUsd: 5, blockTimestamp: 200 }),
    ];
    const { ranked, uniqueWallets } = aggregateWalletTrades("eth", trades, [10]);
    expect(uniqueWallets).toBe(1);
    expect(ranked).toEqual([
      {
        rank: 1,
        address: walletAddress(1),
        tradeCount: 3,
        buyCount: 2,
        sellCount: 1,
        totalVolumeUsd: 35,
        distinctPools: 2,
        firstSeenAt: 100,
        lastSeenAt: 300,
        source: "pool",
      },
    ]);
  });

  test("empty trades yield no wallets and all default tiers unreached", () => {
    const { ranked, tiers, uniqueWallets } = aggregateWalletTrades("eth", []);
    expect(ranked).toEqual([]);
    expect(uniqueWallets).toBe(0);
    expect(tiers.map((tier) => tier.target)).toEqual([10, 100, 1000, 2000]);
    for (const tier of tiers) {
      expect(tier.reached).toBe(false);
      expect(tier.count).toBe(0);
      expect(tier.addresses).toEqual([]);
    }
  });
});

describe("discoverTiers", () => {
  test("walks pools up to maxPools, skips anomalous trades, and reports progress", async () => {
    const poolA = `0x${"1".repeat(40)}`;
    const poolB = `0x${"2".repeat(40)}`;
    const poolC = `0x${"3".repeat(40)}`;

    const calls = mockFetch((url) => {
      if (url.includes("/pools?page=1")) {
        return jsonResponse({ data: [poolWire(poolA), poolWire(poolB), poolWire(poolC)] });
      }
      if (url.endsWith(`/pools/${poolA}/trades`)) {
        return jsonResponse({
          data: [
            tradeWire({
              wallet: walletAddress(1),
              tx: txHash(1),
              ts: "2026-12-16T00:00:00Z",
              kind: "buy",
              volume: "1000",
            }),
            tradeWire({
              wallet: walletAddress(2),
              tx: txHash(2),
              ts: "2026-12-16T00:01:00Z",
              kind: "sell",
              volume: "500",
            }),
          ],
        });
      }
      if (url.endsWith(`/pools/${poolB}/trades`)) {
        return jsonResponse({
          data: [
            tradeWire({
              wallet: walletAddress(1),
              tx: txHash(3),
              ts: "2026-12-16T00:02:00Z",
              kind: "sell",
              volume: "200",
            }),
            tradeWire({
              wallet: walletAddress(3),
              tx: txHash(4),
              ts: "2026-12-16T00:03:00Z",
              kind: "buy",
              volume: "300",
              anomalous: true,
            }),
          ],
        });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const progress: Array<{
      poolsScanned: number;
      poolsFailed: number;
      tradesSeen: number;
      uniqueWallets: number;
    }> = [];
    const report = await discoverTiers({
      network: "eth",
      maxPools: 2,
      targets: [1, 3],
      minIntervalMs: 0,
      onProgress: (p) => progress.push(p),
    });

    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("/networks/eth/pools?page=1");
    expect(report.poolsScanned).toBe(2);
    expect(report.poolsFailed).toBe(0);
    expect(report.tradesSeen).toBe(3);
    expect(report.uniqueWallets).toBe(2);
    expect(report.source).toBe("pools");
    expect(report.failureReasons).toEqual([]);
    expect(report.targets).toEqual([1, 3]);
    expect(Number.isNaN(Date.parse(report.generatedAt))).toBe(false);
    expect(report.tiers[0]?.addresses[0]).toMatchObject({
      address: walletAddress(1),
      tradeCount: 2,
      buyCount: 1,
      sellCount: 1,
      totalVolumeUsd: 1200,
      distinctPools: 2,
      firstSeenAt: Date.parse("2026-12-16T00:00:00Z") / 1000,
      lastSeenAt: Date.parse("2026-12-16T00:02:00Z") / 1000,
    });
    expect(report.tiers[1]).toMatchObject({ target: 3, reached: false, count: 2 });
    expect(progress).toEqual([
      { poolsScanned: 1, poolsFailed: 0, tradesSeen: 2, uniqueWallets: 2 },
      { poolsScanned: 2, poolsFailed: 0, tradesSeen: 3, uniqueWallets: 2 },
    ]);
  });

  test("records a per-pool failure and continues with the next pool", async () => {
    const poolA = `0x${"1".repeat(40)}`;
    const poolB = `0x${"2".repeat(40)}`;

    mockFetch((url) => {
      if (url.includes("/pools?page=1")) {
        return jsonResponse({ data: [poolWire(poolA), poolWire(poolB)] });
      }
      if (url.endsWith(`/pools/${poolA}/trades`)) {
        return new Response("first line\nsecond line", {
          status: 404,
          statusText: "Not Found",
        });
      }
      if (url.endsWith(`/pools/${poolB}/trades`)) {
        return jsonResponse({
          data: [
            tradeWire({
              wallet: walletAddress(1),
              tx: txHash(1),
              ts: "2026-12-16T00:00:00Z",
              kind: "buy",
              volume: "42",
            }),
          ],
        });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const report = await discoverTiers({
      network: "eth",
      maxPools: 2,
      minIntervalMs: 0,
    });

    expect(report.poolsScanned).toBe(1);
    expect(report.poolsFailed).toBe(1);
    expect(report.tradesSeen).toBe(1);
    expect(report.uniqueWallets).toBe(1);
    expect(report.failureReasons).toHaveLength(1);
    expect(report.failureReasons[0]).toContain("first line");
    expect(report.failureReasons[0]).not.toContain("second line");
  });

  test("stops paging when a later pool page fails and returns what was scanned", async () => {
    const pools = Array.from({ length: 20 }, (_, i) =>
      poolWire(`0x${(i + 1).toString(16).padStart(40, "0")}`),
    );
    const calls = mockFetch((url) => {
      if (url.includes("/pools?page=1")) return jsonResponse({ data: pools });
      if (url.includes("/pools?page=2")) {
        return new Response("page failed", { status: 404, statusText: "Not Found" });
      }
      if (url.endsWith("/trades")) return jsonResponse({ data: [] });
      throw new Error(`unexpected url ${url}`);
    });

    const report = await discoverTiers({
      network: "eth",
      maxPools: 21,
      minIntervalMs: 0,
    });

    expect(calls).toHaveLength(22);
    expect(calls.some((url) => url.includes("/pools?page=2"))).toBe(true);
    expect(report.poolsScanned).toBe(20);
    expect(report.poolsFailed).toBe(0);
    expect(report.tradesSeen).toBe(0);
    expect(report.uniqueWallets).toBe(0);
    expect(report.failureReasons).toHaveLength(1);
    expect(report.failureReasons[0]).toContain("page failed");
    expect(report.tiers.every((tier) => !tier.reached && tier.count === 0)).toBe(true);
  });

  test("skips a malformed trade without failing its pool", async () => {
    const poolA = `0x${"1".repeat(40)}`;
    mockFetch((url) => {
      if (url.includes("/pools?page=1")) return jsonResponse({ data: [poolWire(poolA)] });
      if (url.endsWith(`/pools/${poolA}/trades`)) {
        return jsonResponse({
          data: [
            tradeWire({
              wallet: "not-an-address",
              tx: txHash(9),
              ts: "2026-12-16T00:00:00Z",
              kind: "buy",
              volume: "999",
            }),
            tradeWire({
              wallet: walletAddress(1),
              tx: txHash(1),
              ts: "2026-12-16T00:01:00Z",
              kind: "sell",
              volume: "42",
            }),
          ],
        });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const report = await discoverTiers({ network: "eth", maxPools: 1, minIntervalMs: 0 });

    expect(report.poolsScanned).toBe(1);
    expect(report.poolsFailed).toBe(0);
    expect(report.tradesSeen).toBe(1);
    expect(report.uniqueWallets).toBe(1);
    expect(report.failureReasons).toEqual([]);
    expect(report.tiers[0]?.addresses[0]).toMatchObject({
      address: walletAddress(1),
      totalVolumeUsd: 42,
    });
  });

  test("accepts RECON_GECKO_INTERVAL_MS=0 without falling back to default pacing", async () => {
    process.env.RECON_GECKO_INTERVAL_MS = "0";
    const poolA = `0x${"1".repeat(40)}`;
    mockFetch((url) => {
      if (url.includes("/pools?page=1")) return jsonResponse({ data: [poolWire(poolA)] });
      if (url.endsWith(`/pools/${poolA}/trades`)) {
        return jsonResponse({
          data: [
            tradeWire({
              wallet: walletAddress(1),
              tx: txHash(1),
              ts: "2026-12-16T00:00:00Z",
              kind: "buy",
              volume: "10",
            }),
          ],
        });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const startedAt = Date.now();
    const report = await discoverTiers({ network: "eth", maxPools: 1 });

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(report.poolsScanned).toBe(1);
    expect(report.tradesSeen).toBe(1);
  });
});

describe("discoverTiers onTrades and persistence", () => {
  test("calls onTrades with each scanned pool's parsed trades", async () => {
    const poolA = `0x${"1".repeat(40)}`;
    const poolB = `0x${"2".repeat(40)}`;
    mockFetch((url) => {
      if (url.includes("/pools?page=1")) {
        return jsonResponse({ data: [poolWire(poolA), poolWire(poolB)] });
      }
      if (url.endsWith(`/pools/${poolA}/trades`)) {
        return jsonResponse({
          data: [
            tradeWire({
              wallet: walletAddress(1),
              tx: txHash(1),
              ts: "2026-12-16T00:00:00Z",
              kind: "buy",
              volume: "10",
            }),
          ],
        });
      }
      if (url.endsWith(`/pools/${poolB}/trades`)) {
        return jsonResponse({
          data: [
            tradeWire({
              wallet: walletAddress(2),
              tx: txHash(2),
              ts: "2026-12-16T00:01:00Z",
              kind: "sell",
              volume: "20",
              anomalous: true,
            }),
          ],
        });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const seen: Array<{ pool: string; wallets: string[] }> = [];
    const report = await discoverTiers({
      network: "eth",
      maxPools: 2,
      targets: [10],
      minIntervalMs: 0,
      onTrades: (trades, context) => {
        seen.push({
          pool: context.pool,
          wallets: trades.map((trade) => trade.wallet as string),
        });
      },
    });

    expect(report.tradesSeen).toBe(1);
    expect(seen).toEqual([
      { pool: poolA, wallets: [walletAddress(1)] },
      { pool: poolB, wallets: [] },
    ]);
  });

  test("persistDiscoveredTrades stores prices, paired legs, volume and pool link", () => {
    const store = Store.open(":memory:");
    const trade = {
      ...draft(1, { pool: "pool-a", kind: "buy", volumeUsd: 42 }),
      fromAmountHuman: "2",
      toAmountHuman: "1.5",
      fromPriceUsd: 10,
      toPriceUsd: 20,
    };
    const wallet = parseAddress(trade.wallet, "eth");

    persistDiscoveredTrades(store, "eth", trade.pool, [trade]);

    expect(store.listWalletTokens("eth", wallet).sort()).toEqual(
      [trade.fromToken, trade.toToken].sort(),
    );
    expect(store.getTokenPrice("eth", trade.fromToken)).toBe(10);
    expect(store.getTokenPrice("eth", trade.toToken)).toBe(20);
    const trades = store.listTrades("eth", wallet);
    expect(trades).toHaveLength(1);
    expect(trades[0]?.pairing).toBe("paired");
    expect(trades[0]?.volumeUsd).toBe(42);
    expect(trades[0]?.legs.map((leg) => leg.direction).sort()).toEqual(["in", "out"]);
    store.close();
  });
});

describe("discoverHolderTiers", () => {
  const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const TOKEN_B = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const HOST = "https://eth.blockscout.com";

  test("filters contracts, dedupes in first-seen order, paginates, and slices tiers", async () => {
    const w1 = walletAddress(1);
    const w2 = walletAddress(2);
    const w3 = walletAddress(3);
    const w4 = walletAddress(4);
    const w5 = walletAddress(5);
    const calls = mockFetch((url) => {
      if (url === `${HOST}/api/v2/tokens/${TOKEN_A}/holders`) {
        return jsonResponse({
          items: [
            { address: { hash: w1.toUpperCase(), is_contract: false } },
            { address: { hash: w2, is_contract: true } },
            { address: { hash: w3, is_contract: false } },
          ],
          next_page_params: { items_count: 3, page: 2 },
        });
      }
      if (url === `${HOST}/api/v2/tokens/${TOKEN_A}/holders?items_count=3&page=2`) {
        return jsonResponse({
          items: [
            { address: { hash: w1, is_contract: false } },
            { address: { hash: w5, is_contract: false } },
          ],
          next_page_params: null,
        });
      }
      if (url === `${HOST}/api/v2/tokens/${TOKEN_B}/holders`) {
        return jsonResponse({
          items: [
            { address: { hash: w3, is_contract: false } },
            { address: { hash: w4, is_contract: false } },
          ],
          next_page_params: null,
        });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const report = await discoverHolderTiers({
      network: "eth",
      tokens: [TOKEN_A, TOKEN_B],
      pages: 4,
      targets: [10, 2],
      minIntervalMs: 0,
    });

    expect(calls).toEqual([
      `${HOST}/api/v2/tokens/${TOKEN_A}/holders`,
      `${HOST}/api/v2/tokens/${TOKEN_A}/holders?items_count=3&page=2`,
      `${HOST}/api/v2/tokens/${TOKEN_B}/holders`,
    ]);
    expect(report.source).toBe("holders");
    expect(report).toMatchObject({
      network: "eth",
      targets: [2, 10],
      poolsScanned: 0,
      poolsFailed: 0,
      tradesSeen: 0,
      uniqueWallets: 4,
      failureReasons: [],
    });
    expect(report.tiers.map((tier) => tier.target)).toEqual([2, 10]);
    expect(report.tiers[0]).toMatchObject({ target: 2, reached: true, count: 2 });
    expect(report.tiers[1]).toMatchObject({ target: 10, reached: false, count: 4 });
    expect(report.tiers[1]?.addresses.map((entry) => entry.address)).toEqual([
      w1,
      w3,
      w5,
      w4,
    ]);
    expect(report.tiers[1]?.addresses.every((entry) => entry.source === "holder")).toBe(true);
    expect(
      report.tiers[1]?.addresses.map((entry) => ({
        tradeCount: entry.tradeCount,
        buyCount: entry.buyCount,
        sellCount: entry.sellCount,
        totalVolumeUsd: entry.totalVolumeUsd,
        distinctPools: entry.distinctPools,
      })),
    ).toEqual(
      Array.from({ length: 4 }, () => ({
        tradeCount: 0,
        buyCount: 0,
        sellCount: 0,
        totalVolumeUsd: 0,
        distinctPools: 0,
      })),
    );
    const byAddress = new Map(
      report.tiers[1]!.addresses.map((entry) => [entry.address, entry]),
    );
    expect(byAddress.get(w1)?.holderTokens).toEqual([TOKEN_A]);
    expect(byAddress.get(w3)?.holderTokens).toEqual([TOKEN_A, TOKEN_B]);
    expect(byAddress.get(w4)?.holderTokens).toEqual([TOKEN_B]);
  });

  test("stops after the page budget and honours maxWallets", async () => {
    const w1 = walletAddress(1);
    const w2 = walletAddress(2);
    const calls = mockFetch((url) => {
      if (url === `${HOST}/api/v2/tokens/${TOKEN_A}/holders`) {
        return jsonResponse({
          items: [
            { address: { hash: w1, is_contract: false } },
            { address: { hash: w2, is_contract: false } },
          ],
          next_page_params: { page: 2 },
        });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const report = await discoverHolderTiers({
      network: "eth",
      tokens: [TOKEN_A, TOKEN_B],
      pages: 1,
      maxWallets: 1,
      targets: [5],
      minIntervalMs: 0,
    });

    expect(calls).toEqual([`${HOST}/api/v2/tokens/${TOKEN_A}/holders`]);
    expect(report.uniqueWallets).toBe(1);
    expect(report.tiers[0]).toMatchObject({ target: 5, reached: false, count: 1 });
  });

  test("rejects a network without a Blockscout host", async () => {
    await expect(
      discoverHolderTiers({ network: "solana", tokens: [TOKEN_A] }),
    ).rejects.toThrow(/Blockscout/);
  });

  test("records a token failure and continues with the next token", async () => {
    const w1 = walletAddress(1);
    mockFetch((url) => {
      if (url === `${HOST}/api/v2/tokens/${TOKEN_A}/holders`) {
        return new Response("token failed", { status: 404, statusText: "Not Found" });
      }
      if (url === `${HOST}/api/v2/tokens/${TOKEN_B}/holders`) {
        return jsonResponse({
          items: [{ address: { hash: w1, is_contract: false } }],
          next_page_params: null,
        });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const report = await discoverHolderTiers({
      network: "eth",
      tokens: [TOKEN_A, TOKEN_B],
      pages: 1,
      minIntervalMs: 0,
    });

    expect(report.uniqueWallets).toBe(1);
    expect(report.failureReasons).toHaveLength(1);
    expect(report.failureReasons[0]).toContain("token failed");
  });
});
