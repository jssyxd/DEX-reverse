import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { LegRow, TokenAddress, TradeRecord } from "../src/domain/types";
import { Store } from "../src/store/store";
import { main, parseCliArgs, selectNativeTxHints } from "../tools/recon";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as TokenAddress;
const LONG1 = "0x1111111111111111111111111111111111111111" as TokenAddress;
const LONG2 = "0x2222222222222222222222222222222222222222" as TokenAddress;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "recon-enrich-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function txHashOf(n: number) {
  return parseTxHash(`0x${n.toString(16).padStart(64, "0")}`, "eth");
}

function makePriceDb(path: string, rows: Array<{ asset: string; ts: number; close: number }>): void {
  const db = new Database(path, { create: true });
  db.run(`
    CREATE TABLE prices (
      asset TEXT NOT NULL,
      ts INTEGER NOT NULL,
      close REAL NOT NULL,
      source TEXT NOT NULL,
      PRIMARY KEY (asset, ts, source)
    )
  `);
  const insert = db.prepare(
    "INSERT INTO prices (asset, ts, close, source) VALUES (?, ?, ?, ?)",
  );
  for (const row of rows) {
    insert.run(row.asset, row.ts, row.close, "binance_vision");
  }
  db.close();
}

async function runMain(argv: string[]): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const out: string[] = [];
  const err: string[] = [];
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await main(argv);
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

function seedSwapWallet(dbPath: string, tradeTs: number): void {
  const store = Store.open(dbPath);
  const txHash = txHashOf(1);
  store.upsertTrade({
    network: "eth",
    wallet: WALLET,
    txHash,
    blockNumber: 100,
    blockTimestamp: tradeTs,
    source: "blockscout",
    method: "swap",
    feeNative: 1_000_000_000_000_000n,
    feeUsd: null,
    volumeUsd: null,
    side: null,
  });
  store.upsertLeg({
    network: "eth",
    wallet: WALLET,
    txHash,
    direction: "in",
    token: WETH,
    symbol: "WETH",
    decimals: 18,
    amountBaseUnits: 500_000_000_000_000_000n,
    usdValue: null,
  });
  store.upsertLeg({
    network: "eth",
    wallet: WALLET,
    txHash,
    direction: "out",
    token: LONG1,
    symbol: "LONG1",
    decimals: 18,
    amountBaseUnits: 500_000_000_000_000_000_000n,
    usdValue: null,
  });
  store.close();
}

function snapshotWalletState(dbPath: string): unknown {
  const store = Store.open(dbPath);
  try {
    return store.listTradesInWindow("eth", WALLET, 0, Number.MAX_SAFE_INTEGER);
  } finally {
    store.close();
  }
}

function jsonFetchResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mcpEnvelopeResponse(envelope: unknown): Response {
  return jsonFetchResponse({
    result: {
      content: [{ type: "text", text: JSON.stringify(envelope) }],
    },
  });
}

function fetchUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

describe("recon CLI enrich command", () => {
  test("selectNativeTxHints keeps only txlist-backed leg trades, deduped", () => {
    const leg = (txHash: ReturnType<typeof txHashOf>): LegRow => ({
      network: "eth",
      wallet: WALLET,
      txHash,
      blockNumber: 100,
      blockTimestamp: 1000,
      token: WETH,
      symbol: "WETH",
      decimals: 18,
      direction: "in",
      amountBaseUnits: 1n,
      usdValue: null,
    });
    const trade = (
      n: number,
      overrides: Partial<TradeRecord> = {},
    ): TradeRecord => {
      const txHash = txHashOf(n);
      return {
        network: "eth",
        wallet: WALLET,
        txHash,
        blockNumber: 100 + n,
        blockTimestamp: 1000 + n,
        source: "blockscout",
        side: null,
        method: null,
        nonce: null,
        gasUsed: null,
        gasLimit: null,
        gasPrice: null,
        feeUsd: null,
        feeNative: null,
        pairing: "unknown",
        volumeUsd: null,
        legs: [leg(txHash)],
        ...overrides,
      };
    };

    const flowOnly = trade(1);
    const txListNonce = trade(2, { nonce: 0 });
    const txListFee = trade(3, { feeNative: 1_000n });
    const txListGas = trade(4, { gasUsed: 21_000n });
    const legless = trade(5, { nonce: 7, legs: [] });
    const dupFirst = trade(6, { nonce: 1, blockTimestamp: 6000 });
    const dupSecond = trade(6, { gasLimit: 30_000n, blockTimestamp: 7000 });

    const hints = selectNativeTxHints([
      flowOnly,
      txListNonce,
      txListFee,
      txListGas,
      legless,
      dupFirst,
      dupSecond,
    ]);
    expect(hints).toEqual([
      { txHash: txListNonce.txHash, blockTimestamp: txListNonce.blockTimestamp },
      { txHash: txListFee.txHash, blockTimestamp: txListFee.blockTimestamp },
      { txHash: txListGas.txHash, blockTimestamp: txListGas.blockTimestamp },
      { txHash: dupFirst.txHash, blockTimestamp: 6000 },
    ]);
  });

  test("enriches token legs with prices, writes artifacts and logs, and prints summary", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const priceDbPath = join(dir, "prices.sqlite");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");

    const nowSec = Math.floor(Date.now() / 1000);
    const tradeTs = nowSec - 3600;
    makePriceDb(priceDbPath, [{ asset: "ETH", ts: tradeTs - 60, close: 2000 }]);
    seedSwapWallet(dbPath, tradeTs);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const result = await runMain([
      "enrich",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
      "--price-db",
      priceDbPath,
      "--no-native",
    ]);
    expect(result.code, result.stderr).toBe(0);

    const stdoutLines = result.stdout.trimEnd().split("\n");
    expect(stdoutLines).toHaveLength(1);
    expect(JSON.parse(stdoutLines[0]!)).toEqual({
      command: "enrich",
      network: "eth",
      wallets: 1,
      records: 1,
      updatedTrades: 1,
      updatedLegs: 2,
      pricedRecords: 1,
      swapRecords: 1,
      errors: 0,
      out: outDir,
    });

    const recordsPath = join(outDir, "trade-records.jsonl");
    expect(existsSync(recordsPath)).toBe(true);
    const recordLines = readFileSync(recordsPath, "utf8").trimEnd().split("\n");
    expect(recordLines).toHaveLength(1);
    const record = JSON.parse(recordLines[0]!);
    expect(record.network).toBe("eth");
    expect(record.wallet).toBe(WALLET);
    expect(record.action).toBe("swap");
    expect(record.side).toBe("sell");
    expect(record.volumeUsd).toBeCloseTo(1000, 6);
    expect(record.feeUsd).toBeCloseTo(2, 6);
    const outLeg = record.legs.find((leg: { direction: string }) => leg.direction === "out");
    const inLeg = record.legs.find((leg: { direction: string }) => leg.direction === "in");
    expect(outLeg.usdValue).toBeCloseTo(1000, 6);
    expect(outLeg.usdSource).toBe("swap_implied");
    expect(inLeg.usdValue).toBeCloseTo(1000, 6);
    expect(inLeg.usdSource).toBe("series");

    const enrichmentPath = join(outDir, "enrichment.jsonl");
    const enrichmentLines = readFileSync(enrichmentPath, "utf8").trimEnd().split("\n");
    expect(enrichmentLines).toHaveLength(1);
    const row = JSON.parse(enrichmentLines[0]!);
    expect(row).toMatchObject({
      network: "eth",
      wallet: WALLET,
      records: 1,
      updatedTrades: 1,
      updatedLegs: 2,
      complete: true,
      skipped: false,
      errors: [],
    });

    const walletLogPath = join(outDir, "logs", `eth__${WALLET}.log`);
    const summaryLogPath = join(outDir, "logs", "eth__summary.log");
    expect(existsSync(walletLogPath)).toBe(true);
    expect(existsSync(summaryLogPath)).toBe(true);
    const walletLog = readFileSync(walletLogPath, "utf8");
    expect(walletLog).toContain("[卖出]");
    expect(walletLog).toContain("side=sell");
    expect(walletLog).toContain("usd=1000.00");
    expect(walletLog).toContain("fee=1000000000000000/2.00");
  });

  test("rerun without --force skips the complete wallet and leaves stored state unchanged", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const priceDbPath = join(dir, "prices.sqlite");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");

    const nowSec = Math.floor(Date.now() / 1000);
    const tradeTs = nowSec - 3600;
    makePriceDb(priceDbPath, [{ asset: "ETH", ts: tradeTs - 60, close: 2000 }]);
    seedSwapWallet(dbPath, tradeTs);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const argv = [
      "enrich",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
      "--price-db",
      priceDbPath,
      "--no-native",
    ];
    const first = await runMain(argv);
    expect(first.code, first.stderr).toBe(0);
    const recordsPath = join(outDir, "trade-records.jsonl");
    const firstRecords = readFileSync(recordsPath, "utf8");
    const before = snapshotWalletState(dbPath);

    const second = await runMain(argv);
    expect(second.code, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout.trim())).toMatchObject({
      command: "enrich",
      wallets: 1,
      records: 1,
      updatedTrades: 0,
      updatedLegs: 0,
      pricedRecords: 1,
      swapRecords: 1,
      errors: 0,
    });
    const row = JSON.parse(readFileSync(join(outDir, "enrichment.jsonl"), "utf8").trim());
    expect(row).toMatchObject({
      wallet: WALLET,
      records: 1,
      updatedTrades: 0,
      updatedLegs: 0,
      complete: true,
      skipped: true,
    });
    const stripUsdSource = (text: string) =>
      text
        .trimEnd()
        .split("\n")
        .map((line) => {
          const record = JSON.parse(line);
          for (const leg of record.legs) delete leg.usdSource;
          return record;
        });
    // Skipped rerun recomputes records from persisted legs, so derived USD
    // becomes "provided"; every other field matches the first run.
    expect(stripUsdSource(readFileSync(recordsPath, "utf8"))).toEqual(
      stripUsdSource(firstRecords),
    );
    const secondRecord = JSON.parse(readFileSync(recordsPath, "utf8").trim());
    expect(secondRecord.side).toBe("sell");
    expect(
      secondRecord.legs.every(
        (leg: { usdSource: string }) => leg.usdSource === "provided",
      ),
    ).toBe(true);
    expect(snapshotWalletState(dbPath)).toEqual(before);
  });

  test("rerun with --force processes the wallet again", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const priceDbPath = join(dir, "prices.sqlite");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");

    const nowSec = Math.floor(Date.now() / 1000);
    const tradeTs = nowSec - 3600;
    makePriceDb(priceDbPath, [{ asset: "ETH", ts: tradeTs - 60, close: 2000 }]);
    seedSwapWallet(dbPath, tradeTs);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const baseArgv = [
      "enrich",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
      "--price-db",
      priceDbPath,
      "--no-native",
    ];
    const first = await runMain(baseArgv);
    expect(first.code, first.stderr).toBe(0);

    const forced = await runMain([...baseArgv, "--force"]);
    expect(forced.code, forced.stderr).toBe(0);
    expect(JSON.parse(forced.stdout.trim())).toMatchObject({
      command: "enrich",
      wallets: 1,
      records: 1,
      errors: 0,
    });
    const row = JSON.parse(readFileSync(join(outDir, "enrichment.jsonl"), "utf8").trim());
    expect(row).toMatchObject({
      wallet: WALLET,
      records: 1,
      complete: true,
      skipped: false,
    });
  });

  test("token-token swap with no quote side keeps side null and volume null", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const priceDbPath = join(dir, "prices.sqlite");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");

    const nowSec = Math.floor(Date.now() / 1000);
    const tradeTs = nowSec - 3600;
    makePriceDb(priceDbPath, [{ asset: "ETH", ts: tradeTs - 60, close: 2000 }]);

    const store = Store.open(dbPath);
    const txHash = txHashOf(2);
    store.upsertTrade({
      network: "eth",
      wallet: WALLET,
      txHash,
      blockNumber: 200,
      blockTimestamp: tradeTs,
      source: "blockscout",
      method: null,
      volumeUsd: null,
      side: null,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash,
      direction: "out",
      token: LONG1,
      symbol: "LONG1",
      decimals: 18,
      amountBaseUnits: 100_000_000_000_000_000_000n,
      usdValue: null,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash,
      direction: "in",
      token: LONG2,
      symbol: "LONG2",
      decimals: 18,
      amountBaseUnits: 200_000_000_000_000_000_000n,
      usdValue: null,
    });
    store.close();
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const result = await runMain([
      "enrich",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
      "--price-db",
      priceDbPath,
      "--no-native",
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      command: "enrich",
      records: 1,
      pricedRecords: 0,
      swapRecords: 1,
      errors: 0,
    });

    const record = JSON.parse(
      readFileSync(join(outDir, "trade-records.jsonl"), "utf8").trim(),
    );
    expect(record.action).toBe("swap");
    expect(record.side).toBeNull();
    expect(record.volumeUsd).toBeNull();
    for (const leg of record.legs) {
      expect(leg.usdValue).toBeNull();
    }

    const walletLog = readFileSync(join(outDir, "logs", `eth__${WALLET}.log`), "utf8");
    expect(walletLog).toContain("side=-");
    expect(walletLog).toContain("usd=-");
  });

  test("--decode-methods uses a pre-populated cache without network", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const priceDbPath = join(dir, "prices.sqlite");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");
    const cachePath = join(dir, "4byte.json");

    const nowSec = Math.floor(Date.now() / 1000);
    const tradeTs = nowSec - 3600;
    makePriceDb(priceDbPath, [{ asset: "ETH", ts: tradeTs - 60, close: 2000 }]);
    const store = Store.open(dbPath);
    const txHash = txHashOf(3);
    store.upsertTrade({
      network: "eth",
      wallet: WALLET,
      txHash,
      blockNumber: 300,
      blockTimestamp: tradeTs,
      source: "blockscout",
      method: "0x12345678",
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash,
      direction: "in",
      token: WETH,
      symbol: "WETH",
      decimals: 18,
      amountBaseUnits: 1_000_000_000_000_000_000n,
      usdValue: null,
    });
    store.close();
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");
    writeFileSync(
      cachePath,
      `${JSON.stringify({ "0x12345678": "swapExactTokensForTokens" })}\n`,
      "utf8",
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("network should not be called");
    }) as unknown as typeof fetch;
    try {
      const result = await runMain([
        "enrich",
        "--network",
        "eth",
        "--addresses-file",
        addressesPath,
        "--db",
        dbPath,
        "--out",
        outDir,
        "--price-db",
        priceDbPath,
        "--no-native",
        "--decode-methods",
        "--method-cache",
        cachePath,
      ]);
      expect(result.code, result.stderr).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const record = JSON.parse(
      readFileSync(join(outDir, "trade-records.jsonl"), "utf8").trim(),
    );
    expect(record.method).toBe("0x12345678");
    expect(record.methodLabel).toBe("swapExactTokensForTokens");

    const after = Store.open(dbPath);
    try {
      const trades = after.listTradesInWindow("eth", WALLET, 0, Number.MAX_SAFE_INTEGER);
      expect(trades[0]!.method).toBe("swapExactTokensForTokens");
    } finally {
      after.close();
    }
  });

  test("parseCliArgs accepts valueless enrich boolean flags", () => {
    const parsed = parseCliArgs([
      "enrich",
      "--network",
      "eth",
      "--no-native",
      "--force",
      "--decode-methods",
      "--receipt-evidence",
    ]);
    expect(parsed.command).toBe("enrich");
    expect(parsed.flags).toMatchObject({
      network: "eth",
      "no-native": "true",
      force: "true",
      "decode-methods": "true",
      "receipt-evidence": "true",
    });
  });

  test("missing price db file fails clearly", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const result = await runMain([
      "enrich",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
      "--price-db",
      join(dir, "missing.sqlite"),
      "--no-native",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("price db not found");
  });

  test("missing --price-db and RECON_PRICE_DB fails clearly", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");
    const originalEnv = process.env.RECON_PRICE_DB;
    delete process.env.RECON_PRICE_DB;
    try {
      const result = await runMain([
        "enrich",
        "--network",
        "eth",
        "--addresses-file",
        addressesPath,
        "--db",
        dbPath,
        "--out",
        outDir,
        "--no-native",
      ]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("missing --price-db");
    } finally {
      if (originalEnv === undefined) delete process.env.RECON_PRICE_DB;
      else process.env.RECON_PRICE_DB = originalEnv;
    }
  });

  test("normal run treats V2 refusal fallback as complete and skipped rerun carries provenance", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const priceDbPath = join(dir, "prices.sqlite");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");
    const nowSec = Math.floor(Date.now() / 1000);
    const tradeTs = nowSec - 3600;
    makePriceDb(priceDbPath, [{ asset: "ETH", ts: tradeTs - 60, close: 2000 }]);
    seedSwapWallet(dbPath, tradeTs);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const originalFetch = globalThis.fetch;
    const originalKey = process.env.ETHERSCAN_API_KEY;
    process.env.ETHERSCAN_API_KEY = "test-key";
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = fetchUrl(input);
      if (url.startsWith("https://api.etherscan.io/v2/api")) {
        return jsonFetchResponse({
          status: "0",
          message: "NOTOK",
          result:
            "Free API access is not supported for this chain. Please upgrade your plan.",
        });
      }
      if (url.includes("mcp-keyless.etherscan.io")) {
        return mcpEnvelopeResponse({
          ok: true,
          status: "1",
          message: "OK",
          result: [],
        });
      }
      if (url.includes("ethereum-rpc.publicnode.com")) {
        const body = JSON.parse(String(init?.body)) as Array<{ id: number }>;
        return jsonFetchResponse(
          body.map((req) => ({
            jsonrpc: "2.0",
            id: req.id,
            result: null,
          })),
        );
      }
      throw new Error(`unexpected url ${url}`);
    }) as typeof fetch;
    try {
      const argv = [
        "enrich",
        "--network",
        "eth",
        "--addresses-file",
        addressesPath,
        "--db",
        dbPath,
        "--out",
        outDir,
        "--price-db",
        priceDbPath,
      ];
      const first = await runMain(argv);
      expect(first.code, first.stderr).toBe(0);
      const firstRow = JSON.parse(
        readFileSync(join(outDir, "enrichment.jsonl"), "utf8").trim(),
      );
      expect(firstRow.complete).toBe(true);
      expect(firstRow.skipped).toBe(false);
      expect(firstRow.sources).toEqual(["etherscan-mcp", "rpc"]);
      expect(
        firstRow.errors.some((e: string) =>
          e.includes("Free API access is not supported"),
        ),
      ).toBe(true);
      const store = Store.open(dbPath);
      try {
        const cursor = JSON.parse(
          store.getCursor(`recon-enrich:eth:${WALLET}`)!,
        );
        expect(cursor.noNative).toBe(false);
      } finally {
        store.close();
      }

      const second = await runMain(argv);
      expect(second.code, second.stderr).toBe(0);
      expect(JSON.parse(second.stdout.trim())).toMatchObject({
        updatedTrades: 0,
        updatedLegs: 0,
        errors: firstRow.errors.length,
      });
      const secondRow = JSON.parse(
        readFileSync(join(outDir, "enrichment.jsonl"), "utf8").trim(),
      );
      expect(secondRow).toMatchObject({
        wallet: WALLET,
        records: 1,
        updatedTrades: 0,
        updatedLegs: 0,
        complete: true,
        skipped: true,
        sources: ["etherscan-mcp", "rpc"],
      });
      expect(secondRow.errors).toEqual(firstRow.errors);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.ETHERSCAN_API_KEY;
      else process.env.ETHERSCAN_API_KEY = originalKey;
    }
  });

  test("--no-native cursor does not skip a later normal run", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const priceDbPath = join(dir, "prices.sqlite");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");
    const nowSec = Math.floor(Date.now() / 1000);
    const tradeTs = nowSec - 3600;
    makePriceDb(priceDbPath, [{ asset: "ETH", ts: tradeTs - 60, close: 2000 }]);
    seedSwapWallet(dbPath, tradeTs);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const baseArgv = [
      "enrich",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
      "--price-db",
      priceDbPath,
    ];
    const first = await runMain([...baseArgv, "--no-native"]);
    expect(first.code, first.stderr).toBe(0);
    const store = Store.open(dbPath);
    try {
      const cursor = JSON.parse(store.getCursor(`recon-enrich:eth:${WALLET}`)!);
      expect(cursor.complete).toBe(true);
      expect(cursor.noNative).toBe(true);
    } finally {
      store.close();
    }

    const originalFetch = globalThis.fetch;
    const originalKey = process.env.ETHERSCAN_API_KEY;
    delete process.env.ETHERSCAN_API_KEY;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = fetchUrl(input);
      if (url.includes("mcp-keyless.etherscan.io")) {
        return mcpEnvelopeResponse({
          ok: true,
          status: "1",
          message: "OK",
          result: [],
        });
      }
      if (url.includes("ethereum-rpc.publicnode.com")) {
        const body = JSON.parse(String(init?.body)) as Array<{ id: number }>;
        return jsonFetchResponse(
          body.map((req) => ({
            jsonrpc: "2.0",
            id: req.id,
            result: null,
          })),
        );
      }
      throw new Error(`unexpected url ${url}`);
    }) as typeof fetch;
    try {
      const second = await runMain(baseArgv);
      expect(second.code, second.stderr).toBe(0);
      const row = JSON.parse(
        readFileSync(join(outDir, "enrichment.jsonl"), "utf8").trim(),
      );
      expect(row).toMatchObject({
        wallet: WALLET,
        complete: true,
        skipped: false,
      });
      const after = Store.open(dbPath);
      try {
        const cursor = JSON.parse(
          after.getCursor(`recon-enrich:eth:${WALLET}`)!,
        );
        expect(cursor.noNative).toBe(false);
      } finally {
        after.close();
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.ETHERSCAN_API_KEY;
      else process.env.ETHERSCAN_API_KEY = originalKey;
    }
  });

  test("all internal providers failing marks wallet incomplete and rerun retries", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const priceDbPath = join(dir, "prices.sqlite");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");
    const nowSec = Math.floor(Date.now() / 1000);
    const tradeTs = nowSec - 3600;
    makePriceDb(priceDbPath, [{ asset: "ETH", ts: tradeTs - 60, close: 2000 }]);
    seedSwapWallet(dbPath, tradeTs);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const originalFetch = globalThis.fetch;
    const originalKey = process.env.ETHERSCAN_API_KEY;
    delete process.env.ETHERSCAN_API_KEY;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = fetchUrl(input);
      if (url.includes("mcp-keyless.etherscan.io")) {
        return mcpEnvelopeResponse({
          ok: false,
          status: "0",
          message: "MCP unavailable",
          result: null,
        });
      }
      if (url.includes("eth.blockscout.com")) {
        return new Response("forbidden", { status: 403 });
      }
      if (url.includes("api.routescan.io")) {
        return jsonFetchResponse({
          status: "0",
          message: "chain not supported",
          result: null,
        });
      }
      if (url.includes("ethereum-rpc.publicnode.com")) {
        const body = JSON.parse(String(init?.body)) as Array<{ id: number }>;
        return jsonFetchResponse(
          body.map((req) => ({
            jsonrpc: "2.0",
            id: req.id,
            result: null,
          })),
        );
      }
      throw new Error(`unexpected url ${url}`);
    }) as typeof fetch;
    try {
      const argv = [
        "enrich",
        "--network",
        "eth",
        "--addresses-file",
        addressesPath,
        "--db",
        dbPath,
        "--out",
        outDir,
        "--price-db",
        priceDbPath,
      ];
      const first = await runMain(argv);
      expect(first.code, first.stderr).toBe(0);
      const firstRow = JSON.parse(
        readFileSync(join(outDir, "enrichment.jsonl"), "utf8").trim(),
      );
      expect(firstRow.complete).toBe(false);
      expect(firstRow.skipped).toBe(false);
      const joined = firstRow.errors.join("\n");
      expect(joined).toContain("etherscan-mcp:");
      expect(joined).toContain("blockscout:");
      expect(joined).toContain("routescan:");

      const second = await runMain(argv);
      expect(second.code, second.stderr).toBe(0);
      const secondRow = JSON.parse(
        readFileSync(join(outDir, "enrichment.jsonl"), "utf8").trim(),
      );
      expect(secondRow.complete).toBe(false);
      expect(secondRow.skipped).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.ETHERSCAN_API_KEY;
      else process.env.ETHERSCAN_API_KEY = originalKey;
    }
  });

  test("--receipt-evidence fills missing USD from persisted evidence and reprocesses complete wallets", async () => {
    const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as TokenAddress;
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const priceDbPath = join(dir, "prices.sqlite");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");
    makePriceDb(priceDbPath, []);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const hash = txHashOf(1);
    const tradeTs = Math.floor(Date.now() / 1000) - 3600;
    const store = Store.open(dbPath);
    store.upsertTrade({
      network: "eth",
      wallet: WALLET,
      txHash: hash,
      blockNumber: 100,
      blockTimestamp: tradeTs,
      source: "blockscout",
      method: "swap",
      feeNative: 1_000_000_000_000_000n,
      feeUsd: null,
      volumeUsd: null,
      side: null,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: hash,
      direction: "in",
      token: LONG1,
      symbol: "LONG1",
      decimals: 18,
      amountBaseUnits: 5n * 10n ** 18n,
      usdValue: null,
    });
    store.upsertSwapEvidence({
      network: "eth",
      txHash: hash,
      blockNumber: 100,
      wallet: WALLET,
      walletResolution: "explicit",
      action: "swap",
      status: "success",
      legs: [
        { direction: "in", token: LONG1, amountBaseUnits: (5n * 10n ** 18n).toString() },
        { direction: "out", token: USDC, amountBaseUnits: "10000000" },
      ],
      transfers: [],
      swaps: [],
      exchangeRate: {
        inToken: LONG1,
        outToken: USDC,
        inAmountHuman: "5",
        outAmountHuman: "10",
        outPerIn: 2,
        usdPerIn: 2,
        usdPerOut: null,
      },
      source: "receipt",
      confidence: 0.9,
    });
    store.close();

    const baseArgv = [
      "enrich",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
      "--price-db",
      priceDbPath,
      "--no-native",
    ];
    const first = await runMain(baseArgv);
    expect(first.code, first.stderr).toBe(0);
    const firstRecord = JSON.parse(
      readFileSync(join(outDir, "trade-records.jsonl"), "utf8").trim(),
    );
    expect(firstRecord.legs[0].usdValue).toBeNull();
    expect(firstRecord.volumeUsd).toBeNull();

    const withFlag = [...baseArgv, "--receipt-evidence"];
    const second = await runMain(withFlag);
    expect(second.code, second.stderr).toBe(0);
    const secondRow = JSON.parse(
      readFileSync(join(outDir, "enrichment.jsonl"), "utf8").trim(),
    );
    expect(secondRow.skipped).toBe(false);
    const secondRecord = JSON.parse(
      readFileSync(join(outDir, "trade-records.jsonl"), "utf8").trim(),
    );
    expect(secondRecord.legs[0].usdValue).toBe(10);
    expect(secondRecord.legs[0].usdSource).toBe("receipt_evidence");
    expect(secondRecord.volumeUsd).toBe(10);
    expect(secondRecord.receiptEvidence).toEqual({
      status: "filled",
      filledLegs: 1,
      reason: null,
    });

    const afterSecond = Store.open(dbPath);
    try {
      expect(afterSecond.listLegs("eth", WALLET)[0]?.usdValue).toBe(10);
      const cursor = JSON.parse(
        afterSecond.getCursor(`recon-enrich:eth:${WALLET}`)!,
      );
      expect(cursor.receiptEvidence).toBe(true);
      expect(afterSecond.listSwapEvidence("eth", WALLET)).toHaveLength(1);
    } finally {
      afterSecond.close();
    }

    const third = await runMain(withFlag);
    expect(third.code, third.stderr).toBe(0);
    const thirdRow = JSON.parse(
      readFileSync(join(outDir, "enrichment.jsonl"), "utf8").trim(),
    );
    expect(thirdRow.skipped).toBe(true);
    const thirdRecord = JSON.parse(
      readFileSync(join(outDir, "trade-records.jsonl"), "utf8").trim(),
    );
    expect(thirdRecord.legs[0].usdValue).toBe(10);
    const afterThird = Store.open(dbPath);
    try {
      expect(afterThird.listLegs("eth", WALLET)).toHaveLength(1);
    } finally {
      afterThird.close();
    }
  });
});
