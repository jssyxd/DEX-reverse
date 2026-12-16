import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { TokenAddress } from "../src/domain/types";
import { Store } from "../src/store/store";
import { readAddressesFile } from "../tools/recon";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as TokenAddress;
const REPO_ROOT = join(import.meta.dir, "..");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "recon-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("readAddressesFile", () => {
  test("trims, skips blank and comment lines, applies limit, preserves order", () => {
    const dir = makeTempDir();
    const path = join(dir, "addresses.txt");
    writeFileSync(
      path,
      [
        "# leading comment",
        "",
        "  0xaaaa  ",
        "   ",
        "  # indented comment",
        "\t0xbbbb\t",
        "0xaaaa",
        "0xcccc",
        "",
      ].join("\n"),
      "utf8",
    );

    expect(readAddressesFile(path)).toEqual(["0xaaaa", "0xbbbb", "0xaaaa", "0xcccc"]);
    expect(readAddressesFile(path, 2)).toEqual(["0xaaaa", "0xbbbb"]);
    expect(readAddressesFile(path, 0)).toEqual([]);
    expect(readAddressesFile(path, 2, 1)).toEqual(["0xbbbb", "0xaaaa"]);
    expect(readAddressesFile(path, undefined, 2)).toEqual(["0xaaaa", "0xcccc"]);
  });
});

describe("recon CLI log command", () => {
  test("writes wallet logs, summary log, and a summary JSON line", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "test.db");
    const addressesPath = join(dir, "addresses.txt");
    const outDir = join(dir, "out");

    const store = Store.open(dbPath);
    const txHash = parseTxHash(`0x${"1".repeat(64)}`, "eth");
    store.upsertTrade({
      network: "eth",
      wallet: WALLET,
      txHash,
      blockNumber: 100,
      blockTimestamp: Math.floor(Date.now() / 1000) - 86_400,
      source: "blockscout",
      method: "swap",
      side: "buy",
      volumeUsd: 1234.5,
      feeUsd: 0.5,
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
      usdValue: 1234.5,
    });
    store.close();

    writeFileSync(addressesPath, `${WALLET}\n`, "utf8");

    const child = Bun.spawnSync({
      cmd: [
        "bun",
        "run",
        "tools/recon.ts",
        "log",
        "--network",
        "eth",
        "--addresses-file",
        addressesPath,
        "--db",
        dbPath,
        "--out",
        outDir,
        "--since-days",
        "730",
        "--tier",
        "10",
      ],
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });

    const stdout = new TextDecoder().decode(child.stdout);
    const stderr = new TextDecoder().decode(child.stderr);
    expect(child.exitCode, stderr).toBe(0);

    const stdoutLines = stdout.trimEnd().split("\n");
    expect(stdoutLines).toHaveLength(1);
    expect(JSON.parse(stdoutLines[0]!)).toEqual({
      command: "log",
      network: "eth",
      wallets: 1,
      events: 1,
      out: outDir,
    });

    const walletLogPath = join(outDir, "logs", `eth__${WALLET}.log`);
    const summaryLogPath = join(outDir, "logs", "eth__summary.log");
    expect(existsSync(walletLogPath)).toBe(true);
    expect(existsSync(summaryLogPath)).toBe(true);

    const walletLog = readFileSync(walletLogPath, "utf8");
    expect(walletLog).toContain("====");
    expect(walletLog).toContain(WALLET);
    expect(walletLog).toContain("【逐笔交易流水】");

    const summaryLog = readFileSync(summaryLogPath, "utf8");
    expect(summaryLog).toContain("====");
    expect(summaryLog).toContain("目标 Tier 10");
    expect(summaryLog).toContain(WALLET);
  });
});
