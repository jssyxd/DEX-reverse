import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { TokenAddress } from "../src/domain/types";
import { Store } from "../src/store/store";
import { main, parseCliArgs, readAddressesFile } from "../tools/recon";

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

describe("recon CLI discover source flags", () => {
  test("accepts the new source and holder flags", () => {
    const parsed = parseCliArgs([
      "discover",
      "--network",
      "eth",
      "--out",
      "data/out",
      "--source",
      "holders",
      "--holder-tokens",
      `${WETH},0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
      "--holder-pages",
      "5",
    ]);
    expect(parsed.command).toBe("discover");
    expect(parsed.flags).toMatchObject({
      network: "eth",
      out: "data/out",
      source: "holders",
      "holder-tokens": `${WETH},0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
      "holder-pages": "5",
    });
  });

  test("requires --max-pools only for pool discovery", async () => {
    const dir = makeTempDir();
    const pools = await runMain([
      "discover",
      "--network",
      "eth",
      "--out",
      join(dir, "pools"),
    ]);
    expect(pools.code).toBe(1);
    expect(pools.stderr).toContain("missing required flag --max-pools");

    const holders = await runMain([
      "discover",
      "--network",
      "solana",
      "--source",
      "holders",
      "--out",
      join(dir, "holders"),
      "--holder-tokens",
      WETH,
    ]);
    expect(holders.code).toBe(1);
    expect(holders.stderr).toContain("Blockscout");
    expect(holders.stderr).not.toContain("max-pools");
  });

  test("holder discovery writes discovery.json and tier files, ignoring --db", async () => {
    const dir = makeTempDir();
    const outDir = join(dir, "out");
    const dbPath = join(dir, "recon.db");
    const otherWallet = `0x${"2".repeat(40)}`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: unknown) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input instanceof Request
              ? input.url
              : String(input);
      expect(url).toBe(
        `https://eth.blockscout.com/api/v2/tokens/${WETH}/holders`,
      );
      return Promise.resolve(
        new Response(
          JSON.stringify({
            items: [
              { address: { hash: WALLET, is_contract: false } },
              { address: { hash: otherWallet, is_contract: true } },
            ],
            next_page_params: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }) as typeof fetch;
    try {
      const result = await runMain([
        "discover",
        "--network",
        "eth",
        "--source",
        "holders",
        "--out",
        outDir,
        "--db",
        dbPath,
        "--holder-tokens",
        WETH,
        "--holder-pages",
        "1",
        "--targets",
        "1,5",
        "--min-interval-ms",
        "0",
      ]);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({
        command: "discover",
        network: "eth",
        source: "holders",
        uniqueWallets: 1,
        tierReached: { "1": true, "5": false },
        out: outDir,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(join(outDir, "discovery.json"))).toBe(true);
    const report = JSON.parse(readFileSync(join(outDir, "discovery.json"), "utf8"));
    expect(report.source).toBe("holders");
    expect(report.uniqueWallets).toBe(1);
    expect(readFileSync(join(outDir, "addresses", "tier-1.txt"), "utf8")).toBe(
      `${WALLET}\n`,
    );
    expect(readFileSync(join(outDir, "addresses", "tier-5.txt"), "utf8")).toBe(
      `${WALLET}\n`,
    );
  });
});
