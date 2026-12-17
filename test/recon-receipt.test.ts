import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../tools/receipt";
import {
  TRANSFER_TOPIC,
  UNISWAP_V2_SWAP_TOPIC,
  UNISWAP_V3_SWAP_TOPIC,
  analyzeReceipt,
  parseDecimalsArg,
  renderReceiptLogLine,
  type EvmReceipt,
  type RawReceiptLog,
} from "../src/recon/receipt";
import { fetchEvmReceipt } from "../src/sources/evm-receipt";
import {
  buildReceiptEvidence,
  computeEvidenceHash,
  receiptEvidenceKey,
  selectReceiptWallet,
  serializeReceiptEvidence,
  type ReceiptEvidenceRecord,
} from "../src/recon/receipt-evidence";
import { Store } from "../src/store/store";

const WALLET = "0x1111111111111111111111111111111111111111";
const POOL = "0x2222222222222222222222222222222222222222";
const USDC = "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359";
const WPOL = "0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270";
const TOKEN_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function padAddress(address: string): string {
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}

function word(value: bigint): string {
  if (value < 0n) {
    return (value + (1n << 256n)).toString(16).padStart(64, "0");
  }
  return value.toString(16).padStart(64, "0");
}

function transferLog(
  token: string,
  from: string,
  to: string,
  amount: bigint,
): RawReceiptLog {
  return {
    address: token,
    topics: [TRANSFER_TOPIC, padAddress(from), padAddress(to)],
    data: `0x${word(amount)}`,
  };
}

function v3SwapLog(amount0: bigint, amount1: bigint): RawReceiptLog {
  return {
    address: POOL,
    topics: [
      UNISWAP_V3_SWAP_TOPIC,
      padAddress(WALLET),
      padAddress(WALLET),
    ],
    data: `0x${word(amount0)}${word(amount1)}${word(1n)}${word(2n)}${word(0n)}`,
  };
}

function v2SwapLog(
  amount0In: bigint,
  amount1In: bigint,
  amount0Out: bigint,
  amount1Out: bigint,
): RawReceiptLog {
  return {
    address: POOL,
    topics: [
      UNISWAP_V2_SWAP_TOPIC,
      padAddress(WALLET),
      padAddress(WALLET),
    ],
    data: `0x${word(amount0In)}${word(amount1In)}${word(amount0Out)}${word(amount1Out)}`,
  };
}

function receipt(logs: RawReceiptLog[], status = "0x1", from?: string): EvmReceipt {
  return {
    transactionHash: `0x${"a".repeat(64)}`,
    blockNumber: "0x5e8b3f0",
    status,
    logs,
    ...(from !== undefined ? { from } : {}),
  };
}

describe("receipt analysis", () => {
  test("decodes V3 swap, assigns pool tokens and derives same-tx USD rate", () => {
    const analysis = analyzeReceipt({
      network: "polygon_pos",
      txHash: `0x${"a".repeat(64)}`,
      wallet: WALLET,
      decimals: { [USDC]: 6, [WPOL]: 18 },
      receipt: receipt([
        transferLog(USDC, WALLET, POOL, 1_000_000n),
        transferLog(WPOL, POOL, WALLET, 17_280_000_000_000_000_000n),
        v3SwapLog(-17_280_000_000_000_000_000n, 1_000_000n),
      ]),
    });
    expect(analysis.status).toBe("success");
    expect(analysis.blockNumber).toBe(99_136_496);
    expect(analysis.action).toBe("swap");
    expect(analysis.legs).toEqual([
      {
        direction: "in",
        token: WPOL,
        amountBaseUnits: "17280000000000000000",
      },
      { direction: "out", token: USDC, amountBaseUnits: "1000000" },
    ]);
    expect(analysis.swaps).toHaveLength(1);
    expect(analysis.swaps[0]).toMatchObject({
      protocol: "uniswap-v3",
      pool: POOL,
      token0: WPOL,
      token1: USDC,
      amount0: "-17280000000000000000",
      amount1: "1000000",
    });
    expect(analysis.exchangeRate).toEqual({
      inToken: WPOL,
      outToken: USDC,
      inAmountHuman: "17.28",
      outAmountHuman: "1",
      outPerIn: 1 / 17.28,
      usdPerIn: 1 / 17.28,
      usdPerOut: null,
    });
    const line = renderReceiptLogLine(analysis);
    expect(line).toContain("action=swap");
    expect(line).toContain("usdPerIn=0.05787");
  });

  test("decodes V2 swap directions and token assignment", () => {
    const analysis = analyzeReceipt({
      network: "eth",
      txHash: `0x${"b".repeat(64)}`,
      wallet: WALLET,
      receipt: receipt([
        transferLog(TOKEN_A, WALLET, POOL, 1_000n),
        transferLog(TOKEN_B, POOL, WALLET, 2_000n),
        v2SwapLog(1_000n, 0n, 0n, 2_000n),
      ]),
    });
    expect(analysis.action).toBe("swap");
    expect(analysis.legs).toEqual([
      { direction: "in", token: TOKEN_B, amountBaseUnits: "2000" },
      { direction: "out", token: TOKEN_A, amountBaseUnits: "1000" },
    ]);
    expect(analysis.swaps[0]).toMatchObject({
      protocol: "uniswap-v2",
      token0: TOKEN_A,
      token1: TOKEN_B,
      amount0: "1000",
      amount1: "-2000",
    });
    expect(analysis.exchangeRate).toBeNull();
  });

  test("net delta ignores same-token in/out churn and classifies transfers", () => {
    const analysis = analyzeReceipt({
      network: "eth",
      txHash: `0x${"c".repeat(64)}`,
      wallet: WALLET,
      receipt: receipt([
        transferLog(TOKEN_A, POOL, WALLET, 500n),
        transferLog(TOKEN_A, WALLET, POOL, 200n),
      ]),
    });
    expect(analysis.action).toBe("transfer_in");
    expect(analysis.legs).toEqual([
      { direction: "in", token: TOKEN_A, amountBaseUnits: "300" },
    ]);
  });

  test("reverted transactions yield no evidence", () => {
    const analysis = analyzeReceipt({
      network: "eth",
      txHash: `0x${"d".repeat(64)}`,
      wallet: WALLET,
      receipt: receipt([transferLog(TOKEN_A, WALLET, POOL, 500n)], "0x0"),
    });
    expect(analysis.status).toBe("reverted");
    expect(analysis.action).toBe("unknown");
    expect(analysis.legs).toEqual([]);
    expect(renderReceiptLogLine(analysis)).toContain("status=reverted");
  });

  test("unknown token amounts leave pool token null instead of guessing", () => {
    const analysis = analyzeReceipt({
      network: "eth",
      txHash: `0x${"e".repeat(64)}`,
      wallet: WALLET,
      receipt: receipt([
        transferLog(TOKEN_A, WALLET, POOL, 1_000n),
        transferLog(TOKEN_B, POOL, WALLET, 2_000n),
        v3SwapLog(-3_000n, 1_000n),
      ]),
    });
    expect(analysis.swaps[0]?.token0).toBeNull();
    expect(analysis.swaps[0]?.token1).toBe(TOKEN_A);
  });

  test("ignores unknown logs without guessing", () => {
    const analysis = analyzeReceipt({
      network: "eth",
      txHash: `0x${"1".repeat(64)}`,
      wallet: WALLET,
      receipt: receipt([
        {
          address: POOL,
          topics: [`0x${"9".repeat(64)}`],
          data: `0x${word(42n)}`,
        },
        transferLog(TOKEN_A, WALLET, POOL, 1_000n),
        transferLog(TOKEN_B, POOL, WALLET, 2_000n),
        v2SwapLog(1_000n, 0n, 0n, 2_000n),
      ]),
    });
    expect(analysis.action).toBe("swap");
    expect(analysis.transfers).toHaveLength(2);
    expect(analysis.swaps).toHaveLength(1);
    expect(analysis.legs).toHaveLength(2);
  });

  test("resolves wallet from transaction from when no explicit wallet is given", () => {
    const analysis = analyzeReceipt({
      network: "eth",
      txHash: `0x${"2".repeat(64)}`,
      receipt: receipt(
        [
          transferLog(TOKEN_A, WALLET, POOL, 1_000n),
          transferLog(TOKEN_B, POOL, WALLET, 2_000n),
        ],
        "0x1",
        WALLET.toUpperCase().replace("0X", "0x"),
      ),
    });
    expect(analysis.wallet).toBe(WALLET);
    expect(analysis.walletResolution).toBe("transaction_from");
    expect(analysis.action).toBe("swap");
    expect(analysis.legs).toEqual([
      { direction: "in", token: TOKEN_B, amountBaseUnits: "2000" },
      { direction: "out", token: TOKEN_A, amountBaseUnits: "1000" },
    ]);
  });

  test("marks ambiguous transfer participants instead of guessing a wallet", () => {
    const analysis = analyzeReceipt({
      network: "eth",
      txHash: `0x${"3".repeat(64)}`,
      receipt: receipt([
        transferLog(TOKEN_A, WALLET, POOL, 1_000n),
        transferLog(TOKEN_B, POOL, WALLET, 2_000n),
      ]),
    });
    expect(analysis.wallet).toBeNull();
    expect(analysis.walletResolution).toBe("ambiguous");
    expect(analysis.legs).toEqual([]);
    expect(analysis.action).toBe("unknown");
  });

  test("parses decimals flag and rejects malformed entries", () => {
    expect(parseDecimalsArg(`${USDC}=6, ${WPOL}=18`)).toEqual({
      [USDC]: 6,
      [WPOL]: 18,
    });
    expect(parseDecimalsArg(undefined)).toEqual({});
    expect(() => parseDecimalsArg("USDC=6")).toThrow("invalid --decimals entry");
    expect(() => parseDecimalsArg(`${USDC}=-1`)).toThrow("invalid --decimals entry");
  });
});

describe("fetchEvmReceipt", () => {
  test("returns parsed receipt and surfaces JSON-RPC errors", async () => {
    const fetchMock = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toContain("polygon");
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            transactionHash: `0x${"f".repeat(64)}`,
            blockNumber: "0x10",
            status: "0x1",
            from: WALLET,
            logs: [
              {
                address: TOKEN_A,
                topics: [TRANSFER_TOPIC, padAddress(WALLET), padAddress(POOL)],
                data: `0x${word(1n)}`,
                logIndex: "0x0",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const parsed = await fetchEvmReceipt("polygon_pos", `0x${"f".repeat(64)}`, {
      fetch: fetchMock,
    });
    expect(parsed.blockNumber).toBe("0x10");
    expect(parsed.from).toBe(WALLET);
    expect(parsed.logs).toHaveLength(1);

    const errorFetch = (async () =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom" } }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      fetchEvmReceipt("polygon_pos", `0x${"f".repeat(64)}`, { fetch: errorFetch }),
    ).rejects.toThrow("receipt RPC error");
  });

  test("rejects missing receipts and HTTP errors", async () => {
    const nullFetch = (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), {
        status: 200,
      })) as unknown as typeof fetch;
    await expect(
      fetchEvmReceipt("polygon_pos", `0x${"f".repeat(64)}`, { fetch: nullFetch }),
    ).rejects.toThrow("receipt not found");

    const httpFetch = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    await expect(
      fetchEvmReceipt("polygon_pos", `0x${"f".repeat(64)}`, { fetch: httpFetch }),
    ).rejects.toThrow("receipt RPC HTTP 503");
  });
});

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("receipt CLI command", () => {
  test("fetches a receipt, prints analysis and writes the log line", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async () => {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            transactionHash: `0x${"a".repeat(64)}`,
            blockNumber: "0x10",
            status: "0x1",
            logs: [
              {
                address: USDC,
                topics: [TRANSFER_TOPIC, padAddress(WALLET), padAddress(POOL)],
                data: `0x${word(1_000_000n)}`,
                logIndex: "0x0",
              },
              {
                address: WPOL,
                topics: [TRANSFER_TOPIC, padAddress(POOL), padAddress(WALLET)],
                data: `0x${word(17_280_000_000_000_000_000n)}`,
                logIndex: "0x1",
              },
              v3SwapLog(-17_280_000_000_000_000_000n, 1_000_000n),
            ],
          },
        });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "receipt-cli-"));
    tempDirs.push(dir);
    const outPath = join(dir, "nested", "receipt.log");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const originalOut = process.stdout.write;
    const originalErr = process.stderr.write;
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    }) as typeof process.stderr.write;
    let code = 1;
    try {
      code = await main([
        "--network",
        "polygon_pos",
        "--tx",
        `0x${"a".repeat(64)}`,
        "--wallet",
        WALLET,
        "--decimals",
        `${USDC}=6,${WPOL}=18`,
        "--rpc-url",
        `http://127.0.0.1:${server.port}`,
        "--out",
        outPath,
      ]);
    } finally {
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
      server.stop(true);
    }
    expect(stderr.join("")).toBe("");
    expect(code).toBe(0);
    const printed = JSON.parse(stdout.join("")) as Record<string, unknown>;
    expect(printed.command).toBe("receipt");
    expect(printed.action).toBe("swap");
    expect(printed.log).toContain("action=swap");
    expect(readFileSync(outPath, "utf8")).toContain("action=swap");
  });
});

describe("receipt evidence", () => {
  test("selects explicit wallet, transaction sender, participant, or ambiguity", () => {
    expect(
      selectReceiptWallet({
        wallet: WALLET.toUpperCase().replace("0X", "0x"),
        transactionFrom: TOKEN_A,
      }),
    ).toEqual({ wallet: WALLET, walletResolution: "explicit" });
    expect(selectReceiptWallet({ transactionFrom: TOKEN_A })).toEqual({
      wallet: TOKEN_A,
      walletResolution: "transaction_from",
    });
    expect(selectReceiptWallet({ transfers: [{ from: TOKEN_B, to: TOKEN_B }] })).toEqual({
      wallet: TOKEN_B,
      walletResolution: "transfer_participant",
    });
    expect(selectReceiptWallet({ transfers: [{ from: TOKEN_A, to: TOKEN_B }] })).toEqual({
      wallet: null,
      walletResolution: "ambiguous",
    });
    expect(selectReceiptWallet({})).toEqual({
      wallet: null,
      walletResolution: "none",
    });
  });

  test("converts analysis to deterministic evidence with a stable hash and key", () => {
    const txHash = `0x${"a".repeat(64)}`;
    const analysis = analyzeReceipt({
      network: "polygon_pos",
      txHash,
      wallet: WALLET,
      decimals: { [USDC]: 6, [WPOL]: 18 },
      receipt: receipt([
        transferLog(USDC, WALLET, POOL, 1_000_000n),
        transferLog(WPOL, POOL, WALLET, 17_280_000_000_000_000_000n),
        v3SwapLog(-17_280_000_000_000_000_000n, 1_000_000n),
      ]),
    });
    const first = buildReceiptEvidence(analysis);
    const second = buildReceiptEvidence(analysis);
    expect(first).toEqual(second);
    expect(first.source).toBe("receipt");
    expect(first.network).toBe("polygon_pos");
    expect(first.txHash).toBe(txHash);
    expect(first.blockNumber).toBe(99_136_496);
    expect(first.wallet).toBe(WALLET);
    expect(first.walletResolution).toBe("explicit");
    expect(first.action).toBe("swap");
    expect(first.status).toBe("success");
    expect(first.swaps).toEqual(analysis.swaps);
    expect(first.legs).toEqual(analysis.legs);
    expect(first.transfers).toEqual(analysis.transfers);
    expect(first.exchangeRate).toEqual(analysis.exchangeRate);
    expect(first.confidence).toBeGreaterThan(0);
    expect(first.confidence).toBeLessThanOrEqual(1);
    expect(first.evidenceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.evidenceHash).toBe(computeEvidenceHash(first));
    expect(serializeReceiptEvidence(first)).toBe(serializeReceiptEvidence(second));
    expect(receiptEvidenceKey(first)).toBe(`polygon_pos:${txHash}:${WALLET}`);
    expect(receiptEvidenceKey({ ...first, wallet: null })).toBe(`polygon_pos:${txHash}:`);
  });

  test("ambiguous wallet evidence carries null wallet and low confidence", () => {
    const analysis = analyzeReceipt({
      network: "eth",
      txHash: `0x${"4".repeat(64)}`,
      receipt: receipt([
        transferLog(TOKEN_A, WALLET, POOL, 1_000n),
        transferLog(TOKEN_B, POOL, WALLET, 2_000n),
      ]),
    });
    const evidence = buildReceiptEvidence(analysis);
    expect(evidence.wallet).toBeNull();
    expect(evidence.walletResolution).toBe("ambiguous");
    expect(evidence.confidence).toBe(0);
    expect(evidence.evidenceHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("receipt CLI --db persistence", () => {
  test("persists evidence once and re-running the same tx keeps one row", async () => {
    const txHash = `0x${"b".repeat(64)}`;
    const server = Bun.serve({
      port: 0,
      fetch: async () => {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            transactionHash: txHash,
            blockNumber: "0x10",
            status: "0x1",
            from: WALLET,
            logs: [
              {
                address: USDC,
                topics: [TRANSFER_TOPIC, padAddress(WALLET), padAddress(POOL)],
                data: `0x${word(1_000_000n)}`,
                logIndex: "0x0",
              },
              {
                address: WPOL,
                topics: [TRANSFER_TOPIC, padAddress(POOL), padAddress(WALLET)],
                data: `0x${word(17_280_000_000_000_000_000n)}`,
                logIndex: "0x1",
              },
              v3SwapLog(-17_280_000_000_000_000_000n, 1_000_000n),
            ],
          },
        });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "receipt-db-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "nested", "store.db");
    const run = async (): Promise<{ code: number; stdout: string; stderr: string }> => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const originalOut = process.stdout.write;
      const originalErr = process.stderr.write;
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      }) as typeof process.stderr.write;
      try {
        const code = await main([
          "--network",
          "polygon_pos",
          "--tx",
          txHash,
          "--decimals",
          `${USDC}=6,${WPOL}=18`,
          "--rpc-url",
          `http://127.0.0.1:${server.port}`,
          "--db",
          dbPath,
        ]);
        return { code, stdout: stdout.join(""), stderr: stderr.join("") };
      } finally {
        process.stdout.write = originalOut;
        process.stderr.write = originalErr;
      }
    };
    try {
      const first = await run();
      expect(first.stderr).toBe("");
      expect(first.code).toBe(0);
      const printed = JSON.parse(first.stdout) as {
        wallet: string;
        evidence: ReceiptEvidenceRecord;
      };
      expect(printed.wallet).toBe(WALLET);
      expect(printed.evidence.wallet).toBe(WALLET);
      expect(printed.evidence.walletResolution).toBe("transaction_from");
      const store = Store.open(dbPath);
      const stored = store.getSwapEvidence("polygon_pos", txHash, WALLET);
      expect(stored).toEqual(printed.evidence);
      expect(store.listSwapEvidence("polygon_pos", WALLET)).toHaveLength(1);
      store.close();

      const second = await run();
      expect(second.code).toBe(0);
      const reopened = Store.open(dbPath);
      const count = reopened.db
        .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM swap_evidence")
        .get();
      expect(count?.n).toBe(1);
      expect(reopened.listSwapEvidence("polygon_pos")).toHaveLength(1);
      reopened.close();
    } finally {
      server.stop(true);
    }
  });

  test("ambiguous wallet with --db fails clearly and leaves the DB usable", async () => {
    const txHash = `0x${"c".repeat(64)}`;
    const server = Bun.serve({
      port: 0,
      fetch: async () => {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            transactionHash: txHash,
            blockNumber: "0x10",
            status: "0x1",
            logs: [
              {
                address: USDC,
                topics: [TRANSFER_TOPIC, padAddress(WALLET), padAddress(POOL)],
                data: `0x${word(1_000_000n)}`,
                logIndex: "0x0",
              },
              {
                address: WPOL,
                topics: [TRANSFER_TOPIC, padAddress(POOL), padAddress(WALLET)],
                data: `0x${word(17_280_000_000_000_000_000n)}`,
                logIndex: "0x1",
              },
            ],
          },
        });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "receipt-db-ambig-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "store.db");
    const seeded = Store.open(dbPath);
    seeded.close();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const originalOut = process.stdout.write;
    const originalErr = process.stderr.write;
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    }) as typeof process.stderr.write;
    let code = 1;
    try {
      code = await main([
        "--network",
        "polygon_pos",
        "--tx",
        txHash,
        "--rpc-url",
        `http://127.0.0.1:${server.port}`,
        "--db",
        dbPath,
      ]);
    } finally {
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
      server.stop(true);
    }
    expect(code).toBe(1);
    expect(stdout.join("")).toBe("");
    expect(stderr.join("")).toContain("ambiguous");
    expect(stderr.join("")).toContain("--wallet");
    const reopened = Store.open(dbPath);
    expect(reopened.listSwapEvidence("polygon_pos")).toHaveLength(0);
    reopened.close();
  });
});
