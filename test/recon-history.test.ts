import { describe, expect, test } from "bun:test";
import { Store } from "../src/store/store";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { ChainHistory } from "../src/sources/chain-history";
import type { FlowTick, Page, TxTick } from "../src/sources/ports";
import type { Address, Network } from "../src/domain/types";
import { fetchWalletWindow } from "../src/recon/history";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const NETWORK: Network = "eth";

function txHash(seed: number) {
  return parseTxHash(`0x${seed.toString(16).padStart(64, "0")}`, "eth");
}

function flow(seed: number, blockTimestamp: number, overrides: Partial<FlowTick> = {}): FlowTick {
  return {
    network: NETWORK,
    wallet: WALLET,
    txHash: txHash(seed),
    blockNumber: seed * 10,
    blockTimestamp,
    token: null,
    symbol: "ETH",
    decimals: 18,
    direction: "out",
    amountBaseUnits: 1_000_000_000_000_000_000n,
    usdValue: 2000,
    ...overrides,
  };
}

function tx(seed: number, blockTimestamp: number, overrides: Partial<TxTick> = {}): TxTick {
  return {
    network: NETWORK,
    wallet: WALLET,
    txHash: txHash(seed),
    blockNumber: seed * 10,
    blockTimestamp,
    method: "swap",
    nonce: seed,
    gasUsed: 21000n,
    gasLimit: 100000n,
    gasPrice: 10n,
    feeUsd: 0.5,
    feeNative: 210000n,
    ...overrides,
  };
}

const EMPTY = { items: [], next: null };

interface FakeHandlers {
  flows?: (network: Network, wallet: Address, cursor: string | null) => Promise<Page<FlowTick>>;
  txs?: (network: Network, wallet: Address, cursor: string | null) => Promise<Page<TxTick>>;
}

function fakeHistory(handlers: FakeHandlers = {}): ChainHistory {
  return {
    walletFlows: handlers.flows ?? (async () => EMPTY),
    walletTransactions: handlers.txs ?? (async () => EMPTY),
  } as unknown as ChainHistory;
}

describe("fetchWalletWindow", () => {
  test("stops at the cutoff, marks reachedSince, and drops out-of-window items", async () => {
    const store = Store.open(":memory:");
    const history = fakeHistory({
      flows: async (_network, _wallet, cursor) => {
        if (cursor === null) {
          return { items: [flow(1, 3000), flow(2, 2000)], next: "page2" };
        }
        if (cursor === "page2") {
          return { items: [flow(3, 1000)], next: "page3" };
        }
        throw new Error("unexpected cursor");
      },
    });

    const coverage = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1500,
      untilSec: 4000,
    });

    expect(coverage.flowPages).toBe(2);
    expect(coverage.flowsStored).toBe(2);
    expect(coverage.legsStored).toBe(2);
    expect(coverage.visibleTrades).toBe(2);
    expect(coverage.oldestTs).toBe(2000);
    expect(coverage.newestTs).toBe(3000);
    expect(coverage.reachedSince).toBe(true);
    expect(coverage.truncated).toBe(false);
    expect(coverage.errors).toEqual([]);
    expect(store.listTrades(NETWORK, WALLET)).toHaveLength(2);
    expect(store.listTrades(NETWORK, WALLET).some((trade) => trade.txHash === txHash(3))).toBe(false);
    store.close();
  });

  test("stops at the page cap and marks truncated before reaching since", async () => {
    const store = Store.open(":memory:");
    const history = fakeHistory({
      flows: async () => ({ items: [flow(1, 3000)], next: "page2" }),
    });

    const coverage = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
      maxFlowPages: 1,
    });

    expect(coverage.flowPages).toBe(1);
    expect(coverage.flowsStored).toBe(1);
    expect(coverage.reachedSince).toBe(false);
    expect(coverage.truncated).toBe(true);
    store.close();
  });

  test("stores trades, legs and transaction fields with min/max timestamps", async () => {
    const store = Store.open(":memory:");
    const history = fakeHistory({
      flows: async () => ({
        items: [flow(1, 2000), flow(2, 3000)],
        next: null,
      }),
      txs: async () => ({
        items: [tx(1, 2000, { method: "exactInputSingle", nonce: 7 })],
        next: null,
      }),
    });

    const coverage = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
    });

    expect(coverage.flowPages).toBe(1);
    expect(coverage.txPages).toBe(1);
    expect(coverage.flowsStored).toBe(2);
    expect(coverage.txsStored).toBe(1);
    expect(coverage.legsStored).toBe(2);
    expect(coverage.visibleTrades).toBe(2);
    expect(coverage.oldestTs).toBe(2000);
    expect(coverage.newestTs).toBe(3000);
    expect(coverage.reachedSince).toBe(true);
    expect(coverage.truncated).toBe(false);

    const trades = store.listTrades(NETWORK, WALLET);
    expect(trades).toHaveLength(2);
    const merged = trades.find((trade) => trade.txHash === txHash(1));
    expect(merged?.method).toBe("exactInputSingle");
    expect(merged?.nonce).toBe(7);
    expect(merged?.gasUsed).toBe(21000n);
    expect(merged?.source).toBe("blockscout");
    expect(merged?.legs).toHaveLength(1);
    expect(merged?.blockTimestamp).toBe(2000);
    expect(store.listLegs(NETWORK, WALLET)).toHaveLength(2);
    store.close();
  });

  test("persists cursors and resumes from the saved cursor on a second call", async () => {
    const store = Store.open(":memory:");
    const seenCursors: Array<string | null> = [];
    const history = fakeHistory({
      flows: async (_network, _wallet, cursor) => {
        seenCursors.push(cursor);
        if (cursor === null) {
          return { items: [flow(1, 3000)], next: "page2" };
        }
        if (cursor === "page2") {
          return { items: [flow(2, 2500)], next: null };
        }
        throw new Error(`unexpected cursor ${cursor}`);
      },
    });

    const first = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
      maxFlowPages: 1,
    });
    expect(first.flowPages).toBe(1);
    expect(first.flowsStored).toBe(1);
    expect(first.reachedSince).toBe(false);
    expect(first.truncated).toBe(true);
    expect(store.getCursor(`recon-flows:${NETWORK}:${WALLET}`)).toBe("page2");

    const second = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
      maxFlowPages: 1,
    });
    expect(seenCursors).toEqual([null, "page2"]);
    expect(second.flowPages).toBe(1);
    expect(second.flowsStored).toBe(1);
    expect(second.reachedSince).toBe(true);
    expect(second.truncated).toBe(false);
    expect(store.getCursor(`recon-flows:${NETWORK}:${WALLET}`)).toBeNull();
    expect(store.getCursor(`recon-txs:${NETWORK}:${WALLET}`)).toBeNull();
    expect(store.listTrades(NETWORK, WALLET)).toHaveLength(2);
    store.close();
  });

  test("retries a failing page and records the error without throwing", async () => {
    const store = Store.open(":memory:");
    let calls = 0;
    const failing = fakeHistory({
      flows: async () => {
        calls += 1;
        throw new Error("explorer down");
      },
    });

    const coverage = await fetchWalletWindow(store, failing, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
    });

    expect(calls).toBe(2);
    expect(coverage.flowPages).toBe(0);
    expect(coverage.flowsStored).toBe(0);
    expect(coverage.errors).toEqual(["explorer down"]);
    store.close();

    // A single retry that succeeds leaves errors empty.
    const store2 = Store.open(":memory:");
    let attempts = 0;
    const flaky = fakeHistory({
      flows: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary");
        return { items: [flow(1, 3000)], next: null };
      },
    });
    const recovered = await fetchWalletWindow(store2, flaky, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
    });
    expect(attempts).toBe(2);
    expect(recovered.errors).toEqual([]);
    expect(recovered.flowsStored).toBe(1);
    store2.close();
  });

  test("counts only value-moving trades in visibleTrades while txsStored keeps stored tx rows", async () => {
    const store = Store.open(":memory:");
    const history = fakeHistory({
      flows: async () => ({ items: [flow(1, 2000)], next: null }),
      txs: async () => ({ items: [tx(1, 2000), tx(2, 2100)], next: null }),
    });

    const coverage = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
    });

    expect(coverage.flowsStored).toBe(1);
    expect(coverage.txsStored).toBe(2);
    expect(coverage.visibleTrades).toBe(1);
    expect(store.listTrades(NETWORK, WALLET)).toHaveLength(1);
    store.close();
  });

  test("caps between pages so resume advances without duplicate counting", async () => {
    const store = Store.open(":memory:");
    const scope = `recon-flows:${NETWORK}:${WALLET}`;
    const seenCursors: Array<string | null> = [];
    const history = fakeHistory({
      flows: async (_network, _wallet, cursor) => {
        seenCursors.push(cursor);
        if (cursor === null) {
          return { items: [flow(1, 3000), flow(2, 2900), flow(3, 2800)], next: "page2" };
        }
        if (cursor === "page2") {
          return { items: [flow(4, 2700)], next: null };
        }
        throw new Error(`unexpected cursor ${cursor}`);
      },
    });

    const first = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
      maxRecords: 2,
    });
    expect(first.flowPages).toBe(1);
    expect(first.flowsStored).toBe(3);
    expect(first.legsStored).toBe(3);
    expect(first.visibleTrades).toBe(3);
    expect(first.reachedSince).toBe(false);
    expect(first.truncated).toBe(true);
    expect(store.getCursor(scope)).toBe("page2");
    expect(store.listTrades(NETWORK, WALLET)).toHaveLength(3);

    const second = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
      maxRecords: 2,
    });
    expect(seenCursors).toEqual([null, "page2"]);
    expect(second.flowPages).toBe(1);
    expect(second.flowsStored).toBe(1);
    expect(second.legsStored).toBe(1);
    expect(second.visibleTrades).toBe(4);
    expect(second.reachedSince).toBe(true);
    expect(second.truncated).toBe(false);
    expect(store.getCursor(scope)).toBeNull();
    expect(store.listTrades(NETWORK, WALLET)).toHaveLength(4);
    store.close();
  });
});

describe("coverage truth edge cases", () => {
  test("an empty page with a non-null next is not exhaustion", async () => {
    const store = Store.open(":memory:");
    let page = 0;
    const history = fakeHistory({
      flows: async () => {
        page += 1;
        return page === 1
          ? { items: [], next: "more" }
          : { items: [flow(1, 2000)], next: null };
      },
    });
    const coverage = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
    });
    expect(page).toBe(2);
    expect(coverage.flowPages).toBe(2);
    expect(coverage.flowsStored).toBe(1);
    expect(coverage.reachedSince).toBe(true);
    store.close();
  });

  test("records the provider that answered as trade source", async () => {
    const store = Store.open(":memory:");
    const history = fakeHistory({
      flows: async () => ({
        items: [flow(1, 2000)],
        next: null,
        provider: "etherscan",
      }),
      txs: async () => ({
        items: [tx(1, 2000)],
        next: null,
        provider: "etherscan",
      }),
    });
    const coverage = await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
    });
    expect(coverage.source).toBe("etherscan");
    expect(store.listTrades(NETWORK, WALLET)[0]?.source).toBe("etherscan");
    store.close();
  });

  test("a failed stream marks coverage truncated instead of untruncated error", async () => {
    const store = Store.open(":memory:");
    const failing = fakeHistory({
      flows: async () => {
        throw new Error("provider down");
      },
    });
    const coverage = await fetchWalletWindow(store, failing, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
    });
    expect(coverage.reachedSince).toBe(false);
    expect(coverage.truncated).toBe(true);
    expect(coverage.errors).toEqual(["provider down"]);
    store.close();
  });
});

describe("flow pricing in fetchWalletWindow", () => {
  test("reuses a cached token price without calling the price source", async () => {
    const store = Store.open(":memory:");
    const token = "0x00000000000000000000000000000000000000aa" as FlowTick["token"];
    store.setTokenPrice(NETWORK, token!, 2);
    let calls = 0;
    const history = fakeHistory({
      flows: async () => ({
        items: [
          flow(1, 2000, {
            token,
            decimals: 18,
            amountBaseUnits: 3_000_000_000_000_000_000n,
            usdValue: null,
          }),
        ],
        next: null,
      }),
    });
    const prices = {
      tokenInfo: async () => {
        calls += 1;
        return { usdRate: 999, decimals: 18 };
      },
    };

    await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
      prices,
    });

    expect(calls).toBe(0);
    expect(store.listLegs(NETWORK, WALLET)[0]?.usdValue).toBeCloseTo(6);
    // History stores leg facts only; volume_usd is derived by enrichment, so the
    // store view is null until enrichment persists it (no leg-derived fallback).
    expect(store.listTrades(NETWORK, WALLET)[0]).toBeDefined();
    expect(store.listTrades(NETWORK, WALLET)[0]?.volumeUsd).toBeNull();
    store.close();
  });

  test("queries a missing price and fills missing decimals", async () => {
    const store = Store.open(":memory:");
    const token = "0x00000000000000000000000000000000000000bb" as FlowTick["token"];
    let calls = 0;
    const history = fakeHistory({
      flows: async () => ({
        items: [
          flow(1, 2000, {
            token,
            decimals: 0,
            amountBaseUnits: 2_000_000n,
            usdValue: null,
          }),
        ],
        next: null,
      }),
    });
    const prices = {
      tokenInfo: async () => {
        calls += 1;
        return { usdRate: 5, decimals: 6 };
      },
    };

    await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
      prices,
    });

    expect(calls).toBe(1);
    expect(store.getTokenPrice(NETWORK, token!)).toBe(5);
    const legs = store.listLegs(NETWORK, WALLET);
    expect(legs[0]?.decimals).toBe(6);
    expect(legs[0]?.usdValue).toBeCloseTo(10);
    store.close();
  });

  test("caches the answer so a second flow does not call the price source", async () => {
    const store = Store.open(":memory:");
    const token = "0x00000000000000000000000000000000000000dd" as FlowTick["token"];
    let calls = 0;
    const history = fakeHistory({
      flows: async () => ({
        items: [
          flow(1, 2000, { token, decimals: 6, amountBaseUnits: 2_000_000n, usdValue: null }),
          flow(2, 2100, { token, decimals: 6, amountBaseUnits: 3_000_000n, usdValue: null }),
        ],
        next: null,
      }),
    });
    const prices = {
      tokenInfo: async () => {
        calls += 1;
        return { usdRate: 5, decimals: 6 };
      },
    };

    await fetchWalletWindow(store, history, NETWORK, WALLET, {
      sinceSec: 1000,
      untilSec: 4000,
      prices,
    });

    expect(calls).toBe(1);
    const legs = store.listLegs(NETWORK, WALLET);
    expect(legs.map((leg) => leg.usdValue)).toEqual([10, 15]);
    store.close();
  });
});
