import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { TokenAddress } from "../src/domain/types";
import { Store } from "../src/store/store";
import { parseCliArgs } from "../tools/recon";

const WALLET1 = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const WALLET2 = parseAddress("0x6c43453fce04b92e190f391a83136bfbecedefd2", "eth");
const TOKEN_A = "0x1111111111111111111111111111111111111111" as TokenAddress;
const TOKEN_B = "0x2222222222222222222222222222222222222222" as TokenAddress;
const REPO_ROOT = join(import.meta.dir, "..");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "recon-ledger-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedDb(dbPath: string): { now: number } {
  const now = Math.floor(Date.now() / 1000);
  const store = Store.open(dbPath);
  const tx1 = parseTxHash(`0x${"1".repeat(64)}`, "eth");
  const tx2 = parseTxHash(`0x${"2".repeat(64)}`, "eth");
  const tx3 = parseTxHash(`0x${"3".repeat(64)}`, "eth");

  store.upsertTrade({
    network: "eth",
    wallet: WALLET1,
    txHash: tx1,
    blockNumber: 100,
    blockTimestamp: now - 1_000,
    source: "blockscout",
    method: "transfer",
    volumeUsd: 100,
  });
  store.upsertLeg({
    network: "eth",
    wallet: WALLET1,
    txHash: tx1,
    direction: "in",
    token: TOKEN_A,
    symbol: "AAA",
    decimals: 18,
    amountBaseUnits: 10n * 10n ** 18n,
    usdValue: 100,
  });

  store.upsertTrade({
    network: "eth",
    wallet: WALLET1,
    txHash: tx2,
    blockNumber: 101,
    blockTimestamp: now - 500,
    source: "blockscout",
    method: "transfer",
    volumeUsd: 150,
  });
  store.upsertLeg({
    network: "eth",
    wallet: WALLET1,
    txHash: tx2,
    direction: "out",
    token: TOKEN_A,
    symbol: "AAA",
    decimals: 18,
    amountBaseUnits: 10n * 10n ** 18n,
    usdValue: 150,
  });

  store.upsertTrade({
    network: "eth",
    wallet: WALLET2,
    txHash: tx3,
    blockNumber: 90,
    blockTimestamp: now - 800,
    source: "blockscout",
    method: "transfer",
  });
  store.upsertLeg({
    network: "eth",
    wallet: WALLET2,
    txHash: tx3,
    direction: "in",
    token: TOKEN_B,
    symbol: "BBB",
    decimals: 18,
    amountBaseUnits: 4n * 10n ** 18n,
    usdValue: 24,
  });
  store.close();
  return { now };
}

function runCli(args: string[]): {
  code: number;
  stdout: string;
  stderr: string;
} {
  const child = Bun.spawnSync({
    cmd: ["bun", "run", "tools/recon.ts", ...args],
    cwd: REPO_ROOT,
    env: { ...process.env, ETHERSCAN_API_KEY: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: child.exitCode,
    stdout: new TextDecoder().decode(child.stdout),
    stderr: new TextDecoder().decode(child.stderr),
  };
}

describe("recon CLI ledger command", () => {
  test("parses ledger flags including --as-of", () => {
    const parsed = parseCliArgs([
      "ledger",
      "--network",
      "eth",
      "--addresses-file",
      "addresses.txt",
      "--db",
      "recon.db",
      "--out",
      "out",
      "--since-days",
      "30",
      "--limit",
      "10",
      "--offset",
      "2",
      "--as-of",
      "1797000000",
    ]);
    expect(parsed.command).toBe("ledger");
    expect(parsed.flags).toMatchObject({
      network: "eth",
      "addresses-file": "addresses.txt",
      db: "recon.db",
      out: "out",
      "since-days": "30",
      limit: "10",
      offset: "2",
      "as-of": "1797000000",
    });
  });

  test("writes per-wallet JSONL and aggregate summary deterministically", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");
    const outDir2 = join(dir, "out2");
    seedDb(dbPath);
    writeFileSync(
      addressesPath,
      ["# wallets", WALLET1, "", WALLET2, ""].join("\n"),
      "utf8",
    );

    const first = runCli([
      "ledger",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
    ]);
    expect(first.code, first.stderr).toBe(0);
    const stdoutLines = first.stdout.trimEnd().split("\n");
    expect(stdoutLines).toHaveLength(1);
    const stdout = JSON.parse(stdoutLines[0]!);
    expect(stdout).toMatchObject({
      command: "ledger",
      network: "eth",
      wallets: 2,
      trades: 3,
      positions: 2,
      closedPositions: 1,
      openPositions: 1,
      realizedPnlUsd: 50,
      unpricedOutflows: 0,
      unmatchedOutflows: 0,
      skippedLegs: 0,
      out: outDir,
    });

    const jsonlPath = join(outDir, "ledger.jsonl");
    const summaryPath = join(outDir, "ledger-summary.json");
    expect(existsSync(jsonlPath)).toBe(true);
    expect(existsSync(summaryPath)).toBe(true);
    const jsonlLines = readFileSync(jsonlPath, "utf8").trimEnd().split("\n");
    expect(jsonlLines).toHaveLength(2);
    const wallet1Report = JSON.parse(jsonlLines[0]!);
    const wallet2Report = JSON.parse(jsonlLines[1]!);
    expect(wallet1Report.wallet).toBe(WALLET1);
    expect(wallet1Report.positions[0]).toMatchObject({
      token: TOKEN_A,
      status: "closed",
      pnlUsd: 50,
    });
    expect(wallet2Report.wallet).toBe(WALLET2);
    expect(wallet2Report.positions[0]).toMatchObject({
      token: TOKEN_B,
      status: "open",
      costUsd: 24,
    });
    const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
    expect(summary).toMatchObject({
      wallets: 2,
      trades: 3,
      realizedPnlUsd: 50,
      closedPositions: 1,
      openPositions: 1,
    });

    const second = runCli([
      "ledger",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir2,
    ]);
    expect(second.code, second.stderr).toBe(0);
    expect(readFileSync(join(outDir2, "ledger.jsonl"), "utf8")).toBe(
      readFileSync(jsonlPath, "utf8"),
    );
    expect(readFileSync(join(outDir2, "ledger-summary.json"), "utf8")).toBe(
      readFileSync(summaryPath, "utf8"),
    );
  });

  test("respects limit/offset and --as-of without writing --out", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    const { now } = seedDb(dbPath);
    writeFileSync(addressesPath, `${WALLET1}\n${WALLET2}\n`, "utf8");

    const trimmed = runCli([
      "ledger",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--limit",
      "1",
      "--offset",
      "1",
    ]);
    expect(trimmed.code, trimmed.stderr).toBe(0);
    const trimmedOut = JSON.parse(trimmed.stdout.trim());
    expect(trimmedOut.wallets).toBe(1);
    expect(trimmedOut.trades).toBe(1);
    expect(trimmedOut.out).toBeUndefined();

    const asOf = now - 700;
    const outDir = join(dir, "asof-out");
    const asOfRun = runCli([
      "ledger",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--out",
      outDir,
      "--as-of",
      String(asOf),
    ]);
    expect(asOfRun.code, asOfRun.stderr).toBe(0);
    expect(JSON.parse(asOfRun.stdout.trim())).toMatchObject({ asOf });
    const lines = readFileSync(join(outDir, "ledger.jsonl"), "utf8").trimEnd().split("\n");
    const wallet1 = JSON.parse(lines[0]!);
    expect(wallet1.asOf).toBe(asOf);
    expect(wallet1.periodBalances).toEqual([
      expect.objectContaining({
        token: TOKEN_A,
        quantity: 10,
        markValueUsd: 100,
      }),
    ]);
    const wallet2 = JSON.parse(lines[1]!);
    expect(wallet2.periodBalances).toEqual([
      expect.objectContaining({
        token: TOKEN_B,
        quantity: 4,
        markValueUsd: 24,
      }),
    ]);
  });

  test("leaves the SQLite database byte-identical (read-only)", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    seedDb(dbPath);
    writeFileSync(addressesPath, `${WALLET1}\n${WALLET2}\n`, "utf8");
    const before = readFileSync(dbPath);

    const result = runCli([
      "ledger",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
  });

  test("rejects unknown flags, missing flags, bad network, negative as-of, and missing db", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "recon.db");
    const addressesPath = join(dir, "addresses.txt");
    seedDb(dbPath);
    writeFileSync(addressesPath, `${WALLET1}\n`, "utf8");

    const unknownFlag = runCli([
      "ledger",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--bogus",
      "1",
    ]);
    expect(unknownFlag.code).toBe(1);
    expect(unknownFlag.stderr).toContain("unknown flag --bogus");

    const missingFlag = runCli(["ledger", "--network", "eth", "--db", dbPath]);
    expect(missingFlag.code).toBe(1);
    expect(missingFlag.stderr).toContain("missing required flag --addresses-file");

    const badNetwork = runCli([
      "ledger",
      "--network",
      "not-a-chain",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
    ]);
    expect(badNetwork.code).toBe(1);
    expect(badNetwork.stderr).toContain("unknown network");

    const negativeAsOf = runCli([
      "ledger",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      dbPath,
      "--as-of",
      "-1",
    ]);
    expect(negativeAsOf.code).toBe(1);
    expect(negativeAsOf.stderr).toContain("--as-of must be >= 0");

    const missingDb = runCli([
      "ledger",
      "--network",
      "eth",
      "--addresses-file",
      addressesPath,
      "--db",
      join(dir, "absent.db"),
    ]);
    expect(missingDb.code).toBe(1);
    expect(missingDb.stderr).toContain("db not found or unreadable");
  });
});
