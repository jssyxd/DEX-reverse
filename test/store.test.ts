import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/store";
import { parseAddress, parseTxHash, poolKey } from "../src/domain/ids";
import type { ReceiptEvidenceRecord } from "../src/recon/receipt-evidence";
import type { TokenAddress, TxHash } from "../src/domain/types";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const OTHER = parseAddress("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "eth");
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as TokenAddress;
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as TokenAddress;

function tx(seed: number): TxHash {
  return parseTxHash(`0x${seed.toString(16).padStart(64, "0")}`, "eth");
}

describe("store", () => {
  test("a repeated fetch does not duplicate a trade", () => {
    const store = Store.open(":memory:");
    for (let i = 0; i < 3; i++) {
      store.upsertTrade({
        network: "eth",
        source: "geckoterminal",
        wallet: WALLET,
        txHash: tx(1),
        blockNumber: 100,
        blockTimestamp: 1000,
        volumeUsd: 10,
      });
    }
    expect(store.listTrades("eth", WALLET)).toHaveLength(1);
    store.close();
  });

  test("a transaction that moved no value for the wallet is not a trade", () => {
    const store = Store.open(":memory:");
    store.upsertTrade({
      network: "eth",
      source: "geckoterminal",
      wallet: WALLET,
      txHash: tx(99),
      blockNumber: 100,
      blockTimestamp: 1000,
      method: "approve",
    });
    expect(store.listTrades("eth", WALLET)).toHaveLength(0);
    store.close();
  });

  test("a second source fills in the fields the first one left empty", () => {
    const store = Store.open(":memory:");
    store.upsertTrade({
      network: "eth",
      source: "geckoterminal",
      wallet: WALLET,
      txHash: tx(2),
      blockNumber: 100,
      blockTimestamp: 1000,
      volumeUsd: 42,
    });
    store.upsertTrade({
      network: "eth",
      source: "geckoterminal",
      wallet: WALLET,
      txHash: tx(2),
      blockNumber: 100,
      blockTimestamp: 1000,
      method: "exactInputSingle",
      nonce: 7,
    });
    const trades = store.listTrades("eth", WALLET);
    expect(trades).toHaveLength(1);
    expect(trades[0]?.volumeUsd).toBe(42);
    expect(trades[0]?.method).toBe("exactInputSingle");
    expect(trades[0]?.nonce).toBe(7);
    store.close();
  });

  test("the same movement from two sources is one leg, not two", () => {
    const store = Store.open(":memory:");
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: tx(3),
      direction: "out",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1000_000n,
      usdValue: null,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: tx(3),
      direction: "out",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1000_000n,
      usdValue: 1,
    });
    const legs = store.listLegs("eth", WALLET);
    expect(legs).toHaveLength(1);
    expect(legs[0]?.usdValue).toBe(1);
    store.close();
  });

  test("a trade with both directions is paired and one with a single side is partial", () => {
    const store = Store.open(":memory:");
    store.upsertTrade({
      network: "eth",
      source: "geckoterminal",
      wallet: WALLET,
      txHash: tx(4),
      blockNumber: 100,
      blockTimestamp: 1000,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: tx(4),
      direction: "out",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1000_000n,
      usdValue: 1,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: tx(4),
      direction: "in",
      token: WETH,
      symbol: "WETH",
      decimals: 18,
      amountBaseUnits: 500_000_000_000_000n,
      usdValue: 2,
    });
    store.upsertTrade({
      network: "eth",
      source: "geckoterminal",
      wallet: OTHER,
      txHash: tx(5),
      blockNumber: 100,
      blockTimestamp: 1000,
    });
    store.upsertLeg({
      network: "eth",
      wallet: OTHER,
      txHash: tx(5),
      direction: "in",
      token: WETH,
      symbol: "WETH",
      decimals: 18,
      amountBaseUnits: 1n,
      usdValue: 3,
    });

    const paired = store.listTrades("eth", WALLET);
    expect(paired[0]?.pairing).toBe("paired");
    // Volume comes from the stored trade row, never from leg USD values.
    expect(paired[0]?.volumeUsd).toBeNull();

    const partial = store.listTrades("eth", OTHER);
    expect(partial[0]?.pairing).toBe("partial");
    store.close();
  });

  test("candidates are derived from the trades, so a rerun converges", () => {
    const store = Store.open(":memory:");
    for (let i = 0; i < 5; i++) {
      store.upsertTrade({
        network: "eth",
        source: "geckoterminal",
        wallet: WALLET,
        txHash: tx(100 + i),
        blockNumber: 100 + i,
        blockTimestamp: 1000 + i * 60,
        volumeUsd: 10,
        side: "buy",
      });
      store.linkPool("eth", WALLET, tx(100 + i), poolKey("0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640"));
    }
    store.rebuildCandidates("eth");
    store.rebuildCandidates("eth");

    const candidates = store.listCandidates("eth", 10);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.tradeCount).toBe(5);
    expect(candidates[0]?.buyCount).toBe(5);
    expect(candidates[0]?.totalVolumeUsd).toBe(50);
    expect(candidates[0]?.rank).toBe(1);
    store.close();
  });

  test("a cursor survives a reopen", () => {
    const store = Store.open(":memory:");
    store.setCursor("flows:eth:0xabc", "index=42");
    expect(store.getCursor("flows:eth:0xabc")).toBe("index=42");
    store.setCursor("flows:eth:0xabc", null);
    expect(store.getCursor("flows:eth:0xabc")).toBeNull();
    store.close();
  });
});

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function evidenceRecord(overrides: Partial<ReceiptEvidenceRecord> = {}): ReceiptEvidenceRecord {
  return {
    network: "eth",
    txHash: tx(1),
    blockNumber: 100,
    wallet: WALLET,
    walletResolution: "explicit",
    action: "swap",
    status: "success",
    legs: [],
    transfers: [],
    swaps: [],
    exchangeRate: null,
    source: "receipt",
    confidence: 0.9,
    evidenceHash: "a".repeat(64),
    ...overrides,
  };
}

describe("swap evidence store", () => {
  test("upserts idempotently by network, tx hash and wallet", () => {
    const store = Store.open(":memory:");
    const record = evidenceRecord();
    store.upsertSwapEvidence(record, 1000);
    store.upsertSwapEvidence(record, 1001);
    expect(store.listSwapEvidence("eth")).toHaveLength(1);
    expect(store.getSwapEvidence("eth", record.txHash, WALLET)).toEqual(record);
    const updated = evidenceRecord({ confidence: 0.5, action: "transfer_in" });
    store.upsertSwapEvidence(updated, 1002);
    expect(store.listSwapEvidence("eth")).toHaveLength(1);
    expect(store.getSwapEvidence("eth", record.txHash, WALLET)?.confidence).toBe(0.5);
    const row = store.db
      .query<{ action: string; updated_at: number; evidence_json: string }, []>(
        "SELECT action, updated_at, evidence_json FROM swap_evidence",
      )
      .get();
    expect(row?.action).toBe("transfer_in");
    expect(row?.updated_at).toBe(1002);
    expect(JSON.parse(row?.evidence_json ?? "{}")).toEqual(updated);
    store.close();
  });

  test("lists evidence by network and optional wallet", () => {
    const store = Store.open(":memory:");
    const a = evidenceRecord({ blockNumber: 2 });
    const b = evidenceRecord({ txHash: tx(2), wallet: OTHER, blockNumber: 1 });
    store.upsertSwapEvidence(a);
    store.upsertSwapEvidence(b);
    expect(store.listSwapEvidence("eth").map((item) => item.txHash)).toEqual([
      tx(2),
      tx(1),
    ]);
    expect(store.listSwapEvidence("eth", WALLET).map((item) => item.txHash)).toEqual([
      tx(1),
    ]);
    expect(store.listSwapEvidence("bsc")).toEqual([]);
    store.close();
  });

  test("rejects evidence without a resolved wallet", () => {
    const store = Store.open(":memory:");
    expect(() =>
      store.upsertSwapEvidence(
        evidenceRecord({ wallet: null, walletResolution: "ambiguous" }),
      ),
    ).toThrow("cannot store swap evidence without a resolved wallet");
    expect(store.listSwapEvidence("eth")).toEqual([]);
    store.close();
  });

  test("opening an old database migrates in the swap_evidence table", () => {
    const dir = mkdtempSync(join(tmpdir(), "store-migration-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "old.db");
    const oldDb = new Database(dbPath, { create: true });
    oldDb.exec(`
      CREATE TABLE cursors (
        scope TEXT PRIMARY KEY,
        cursor TEXT,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO cursors (scope, cursor, updated_at) VALUES ('old', 'kept', 1);
    `);
    oldDb.close();

    const store = Store.open(dbPath);
    const columns = store.db
      .query<{ name: string }, []>("PRAGMA table_info(swap_evidence)")
      .all()
      .map((column) => column.name);
    expect(columns).toContain("network");
    expect(columns).toContain("tx_hash");
    expect(columns).toContain("wallet");
    expect(columns).toContain("block_number");
    expect(columns).toContain("action");
    expect(columns).toContain("source");
    expect(columns).toContain("confidence");
    expect(columns).toContain("evidence_json");
    expect(columns).toContain("updated_at");
    expect(store.getCursor("old")).toBe("kept");
    const record = evidenceRecord();
    store.upsertSwapEvidence(record, 10);
    expect(store.getSwapEvidence("eth", record.txHash, WALLET)).toEqual(record);
    store.close();
  });
});
