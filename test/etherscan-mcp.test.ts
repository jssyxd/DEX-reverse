import { describe, expect, test } from "bun:test";
import { parseAddress } from "../src/domain/ids";
import type { Address, Network } from "../src/domain/types";
import {
  EtherscanMcp,
  decodeEtherscanCursor,
  parseEtherscanTransaction,
  parseEtherscanTransfer,
} from "../src/sources/etherscan-mcp";
import { SourceError } from "../src/sources/ports";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const NETWORK: Network = "base";

function transferWire(overrides: Record<string, unknown> = {}) {
  return {
    blockNumber: "23781123",
    timeStamp: "1734351593",
    hash: `0x${"a".repeat(64)}`,
    from: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    to: WALLET,
    contractAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    value: "1500000",
    tokenSymbol: "USDC",
    tokenDecimal: "6",
    ...overrides,
  };
}

function txWire(overrides: Record<string, unknown> = {}) {
  return {
    blockNumber: "23781123",
    timeStamp: "1734351593",
    hash: `0x${"b".repeat(64)}`,
    nonce: "7",
    from: WALLET,
    to: "0x0000000000000000000000000000000000000001",
    gas: "210000",
    gasPrice: "1000000000",
    gasUsed: "150000",
    functionName: "swapExactTokensForTokens",
    methodId: "0x38ed1739",
    ...overrides,
  };
}

function rows(count: number, blockNumber: number) {
  return Array.from({ length: count }, (_, i) =>
    transferWire({ blockNumber: String(blockNumber + i), hash: `0x${i.toString(16).padStart(64, "0")}` }),
  );
}

describe("Etherscan flat parsers", () => {
  test("maps an incoming token transfer", () => {
    const tick = parseEtherscanTransfer(transferWire(), NETWORK, WALLET);
    expect(tick).not.toBeNull();
    expect(tick?.direction).toBe("in");
    expect(tick?.amountBaseUnits).toBe(1_500_000n);
    expect(tick?.decimals).toBe(6);
    expect(tick?.symbol).toBe("USDC");
    expect(String(tick?.token)).toBe("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
    expect(tick?.blockTimestamp).toBe(1734351593);
    expect(tick?.usdValue).toBeNull();
  });

  test("maps an outgoing transfer and ignores unrelated wallets", () => {
    const out = parseEtherscanTransfer(
      transferWire({ from: WALLET, to: "0x0000000000000000000000000000000000000002" }),
      NETWORK,
      WALLET,
    );
    expect(out?.direction).toBe("out");
    const other = parseEtherscanTransfer(
      transferWire({ from: "0x0000000000000000000000000000000000000003", to: "0x0000000000000000000000000000000000000004" }),
      NETWORK,
      WALLET,
    );
    expect(other).toBeNull();
  });

  test("maps a transaction with gas fee and method fallback", () => {
    const tick = parseEtherscanTransaction(txWire(), NETWORK, WALLET);
    expect(tick?.method).toBe("swapExactTokensForTokens");
    expect(tick?.nonce).toBe(7);
    expect(tick?.gasUsed).toBe(150_000n);
    expect(tick?.gasLimit).toBe(210_000n);
    expect(tick?.gasPrice).toBe(1_000_000_000n);
    expect(tick?.feeNative).toBe(150_000n * 1_000_000_000n);
    const fallback = parseEtherscanTransaction(
      txWire({ functionName: "" }),
      NETWORK,
      WALLET,
    );
    expect(fallback?.method).toBe("0x38ed1739");
  });

  test("rejects a malformed hash or amount instead of coercing to zero", () => {
    expect(parseEtherscanTransaction(txWire({ hash: "0x1234" }), NETWORK, WALLET)).toBeNull();
    expect(parseEtherscanTransfer(transferWire({ value: "abc" }), NETWORK, WALLET)).toBeNull();
  });
});

describe("Etherscan MCP pagination and errors", () => {
  test("pages within a block window then keyset-slices at the 10k cap", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let firstBlock = 2_378_112_000;
    const client = new EtherscanMcp({
      callTool: async (name, args) => {
        calls.push({ name, args });
        const page = Number(args.page);
        if (page <= 10) {
          const min = firstBlock - (page - 1) * 1000;
          return { ok: true, status: "1", result: rows(1000, min).reverse() };
        }
        return { ok: true, status: "1", result: [] };
      },
    });

    // First page -> cursor for page 2.
    const first = await client.walletFlows(NETWORK, WALLET, null);
    expect(first.provider).toBe("etherscan");
    expect(first.items).toHaveLength(1000);
    expect(decodeEtherscanCursor(first.next, "flows")).toMatchObject({ page: 2 });

    // Jump to page 10, then next cursor slices endblock to minBlock-1 with page 1.
    const pageTenCursor = JSON.stringify({
      v: 1,
      stream: "flows",
      page: 10,
      endblock: null,
    });
    const tenth = await client.walletFlows(NETWORK, WALLET, pageTenCursor);
    expect(tenth.items).toHaveLength(1000);
    const next = JSON.parse(tenth.next!) as {
      v: number;
      page: number;
      endblock: number;
    };
    expect(next.page).toBe(1);
    const minBlock = Number(
      (calls[calls.length - 1]!.args as Record<string, unknown>).page === 10
        ? tenth.items[tenth.items.length - 1]!.blockNumber
        : 0,
    );
    expect(next.endblock).toBe(minBlock - 1);
  });

  test("short page is exhaustion and an empty-result string is an empty page", async () => {
    const shortClient = new EtherscanMcp({
      callTool: async () => ({ ok: true, status: "1", result: rows(5, 100) }),
    });
    const short = await shortClient.walletTransactions(NETWORK, WALLET, null);
    expect(short.next).toBeNull();

    const emptyClient = new EtherscanMcp({
      callTool: async () => ({
        ok: true,
        status: "0",
        message: "No transactions found",
        result: "No transactions found",
      }),
    });
    const empty = await emptyClient.walletFlows(NETWORK, WALLET, null);
    expect(empty.items).toEqual([]);
    expect(empty.next).toBeNull();
  });

  test("surfaces an error envelope as SourceError and ignores legacy cursors", async () => {
    const failing = new EtherscanMcp({
      callTool: async () => ({
        ok: false,
        error: "Max calls per sec rate limit reached (20/sec)",
      }),
    });
    await expect(failing.walletFlows(NETWORK, WALLET, null)).rejects.toBeInstanceOf(
      SourceError,
    );

    const seen: Array<Record<string, unknown>> = [];
    const client = new EtherscanMcp({
      callTool: async (_name, args) => {
        seen.push(args);
        return { ok: true, status: "1", result: [] };
      },
    });
    // A Blockscout JSON cursor must not be parsed as an Etherscan cursor.
    await client.walletFlows(NETWORK, WALLET, '{"index":7,"block_number":100}');
    expect(seen[0]?.page).toBe(1);
    expect(seen[0]?.endblock).toBeUndefined();

    const address: Address = WALLET;
    const unsupported = new EtherscanMcp({
      callTool: async () => ({ ok: true, status: "1", result: [] }),
    });
    await expect(
      unsupported.walletFlows("solana", "A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9" as Address, null),
    ).rejects.toBeInstanceOf(SourceError);
    expect(address).toBe(WALLET);
  });
});
