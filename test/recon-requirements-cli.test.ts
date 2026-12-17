import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { TokenAddress } from "../src/domain/types";
import { Store } from "../src/store/store";
import { main } from "../tools/recon";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as TokenAddress;
const LONG = "0x1111111111111111111111111111111111111111" as TokenAddress;
const BACKFILL_SCRIPT =
  "/home/da/桌面/iflow/database/scripts/fetch_recon_market_history.py";

const tempDirs: string[] = [];
let originalPriceDb: string | undefined;

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "recon-requirements-cli-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  originalPriceDb = process.env.RECON_PRICE_DB;
  delete process.env.RECON_PRICE_DB;
});

afterEach(() => {
  if (originalPriceDb === undefined) {
    delete process.env.RECON_PRICE_DB;
  } else {
    process.env.RECON_PRICE_DB = originalPriceDb;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeEmptyPriceDb(path: string): void {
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
  db.close();
}

function seedWalletDb(dbPath: string, tradeTs: number): void {
  const store = Store.open(dbPath);
  const txHash = parseTxHash(`0x${"1".repeat(64)}`, "eth");
  store.upsertTrade({
    network: "eth",
    wallet: WALLET,
    txHash,
    blockNumber: 100,
    blockTimestamp: tradeTs,
    source: "etherscan",
    method: "swap",
    nonce: 1,
    feeNative: 1_000_000_000_000_000n,
  });
  store.upsertLeg({
    network: "eth",
    wallet: WALLET,
    txHash,
    direction: "out",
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
    direction: "in",
    token: LONG,
    symbol: "LONG",
    decimals: 18,
    amountBaseUnits: 1_000_000_000_000_000_000n,
    usdValue: null,
  });
  store.close();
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

describe("recon CLI requirements command", () => {
  test("without price db reports unverified coverage and writes no files without --out", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    const tradeTs = Math.floor(Date.now() / 1000) - 86_400;
    seedWalletDb(dbPath, tradeTs);
    // Invalid address line is skipped; only valid wallets count.
    writeFileSync(addressesPath, `${WALLET}\nnot-an-address\n`, "utf8");

    const result = await runMain([
      "requirements",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
    ]);
    expect(result.code, result.stderr).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      command: "requirements",
      network: "eth",
      wallets: 1,
      traderCandidates: 0,
      airdropNoise: 0,
      requiredAssets: 1,
      coveredAssets: 0,
      missingAssets: 0,
      swapImpliedLegs: 1,
      unpricedLegs: 0,
    });
    expect(existsSync(join(dir, "data-requirements.json"))).toBe(false);
    expect(existsSync(join(dir, "data-requirements.md"))).toBe(false);

    const outDir = join(dir, "out");
    const withOut = await runMain([
      "requirements",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
    ]);
    expect(withOut.code, withOut.stderr).toBe(0);
    const report = JSON.parse(
      readFileSync(join(outDir, "data-requirements.json"), "utf8"),
    );
    expect(report.summary.allRequiredPricesCovered).toBeNull();
    expect(report.priceDb).toBeNull();
    expect(report.priceRequirements[0]).toMatchObject({
      asset: "ETH",
      legs: 1,
      covered: null,
    });
    expect(readFileSync(join(outDir, "data-requirements.md"), "utf8")).toContain(
      BACKFILL_SCRIPT,
    );
  });

  test("with an empty price db and --out writes both files and reports missing ETH", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");
    const priceDbPath = join(dir, "prices.sqlite");
    const tradeTs = Math.floor(Date.now() / 1000) - 86_400;
    seedWalletDb(dbPath, tradeTs);
    makeEmptyPriceDb(priceDbPath);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const result = await runMain([
      "requirements",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--price-db",
      priceDbPath,
      "--out",
      outDir,
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      command: "requirements",
      network: "eth",
      wallets: 1,
      traderCandidates: 0,
      airdropNoise: 0,
      requiredAssets: 1,
      coveredAssets: 0,
      missingAssets: 1,
      swapImpliedLegs: 0,
      unpricedLegs: 1,
      out: outDir,
    });

    const jsonPath = join(outDir, "data-requirements.json");
    const mdPath = join(outDir, "data-requirements.md");
    expect(existsSync(jsonPath)).toBe(true);
    expect(existsSync(mdPath)).toBe(true);
    const report = JSON.parse(readFileSync(jsonPath, "utf8"));
    expect(report.priceDb).toBe(priceDbPath);
    expect(report.summary.allRequiredPricesCovered).toBe(false);
    expect(report.summary.missingAssets).toEqual(["ETH"]);
    expect(report.priceRequirements).toEqual([
      {
        asset: "ETH",
        legs: 1,
        trades: 1,
        minTs: tradeTs,
        maxTs: tradeTs,
        coveredLegs: 0,
        missingLegs: 1,
        covered: false,
      },
    ]);
    const markdown = readFileSync(mdPath, "utf8");
    expect(markdown).toContain("Missing assets: ETH");
    expect(markdown).toContain(BACKFILL_SCRIPT);
    expect(markdown).toContain("Solana");
  });

  test("RECON_PRICE_DB is the fallback when --price-db is absent", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    const priceDbPath = join(dir, "prices.sqlite");
    const tradeTs = Math.floor(Date.now() / 1000) - 86_400;
    seedWalletDb(dbPath, tradeTs);
    makeEmptyPriceDb(priceDbPath);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");
    process.env.RECON_PRICE_DB = priceDbPath;

    const result = await runMain([
      "requirements",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      command: "requirements",
      requiredAssets: 1,
      coveredAssets: 0,
      missingAssets: 1,
    });
  });

  test("missing explicit --price-db path exits non-zero with a clear error", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    const tradeTs = Math.floor(Date.now() / 1000) - 86_400;
    seedWalletDb(dbPath, tradeTs);
    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const result = await runMain([
      "requirements",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--price-db",
      join(dir, "nope.sqlite"),
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("price db not found or unreadable");
    expect(result.stdout).toBe("");
  });
});
