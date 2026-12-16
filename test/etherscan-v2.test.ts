import { describe, expect, test } from "bun:test";
import { parseAddress } from "../src/domain/ids";
import type { Network } from "../src/domain/types";
import { EtherscanV2 } from "../src/sources/etherscan-v2";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "base");
const NETWORK: Network = "base";

function transfer(overrides: Record<string, unknown> = {}) {
  return {
    blockNumber: "23781123",
    timeStamp: "1734351593",
    hash: `0x${"a".repeat(64)}`,
    from: WALLET,
    to: "0x0000000000000000000000000000000000000002",
    contractAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    value: "1500000",
    tokenSymbol: "USDC",
    tokenDecimal: "6",
    ...overrides,
  };
}

describe("EtherscanV2", () => {
  test("uses chainid and apikey, maps rows, and encodes cursor", async () => {
    const urls: string[] = [];
    const client = new EtherscanV2({
      apiKey: "test-key",
      minIntervalMs: 0,
      fetchEnvelope: async (url) => {
        urls.push(url);
        return { status: "1", message: "OK", result: [transfer()] };
      },
    });
    const page = await client.walletFlows(NETWORK, WALLET, null);
    expect(page.items).toHaveLength(1);
    expect(page.provider).toBe("etherscan");
    expect(page.items[0]?.direction).toBe("out");
    expect(page.items[0]?.decimals).toBe(6);
    expect(page.next).toBeNull();
    const u = new URL(urls[0]!);
    expect(u.searchParams.get("chainid")).toBe("8453");
    expect(u.searchParams.get("action")).toBe("tokentx");
    expect(u.searchParams.get("apikey")).toBe("test-key");
  });

  test("maps Etherscan status 0 no-transactions to an empty page", async () => {
    const client = new EtherscanV2({
      apiKey: "k",
      minIntervalMs: 0,
      fetchEnvelope: async () => ({
        status: "0",
        message: "No transactions found",
        result: [],
      }),
    });
    const page = await client.walletTransactions(NETWORK, WALLET, null);
    expect(page.items).toEqual([]);
    expect(page.next).toBeNull();
  });

  test("throws on rate limit or invalid key instead of returning empty", async () => {
    const limited = new EtherscanV2({
      apiKey: "k",
      minIntervalMs: 0,
      fetchEnvelope: async () => ({
        status: "0",
        message: "NOTOK",
        result: "Max rate limit reached",
      }),
    });
    await expect(limited.walletFlows(NETWORK, WALLET, null)).rejects.toThrow(/rate limit/i);

    const badKey = new EtherscanV2({
      apiKey: "k",
      minIntervalMs: 0,
      fetchEnvelope: async () => ({
        status: "0",
        message: "NOTOK",
        result: "Invalid API Key",
      }),
    });
    await expect(badKey.walletTransactions(NETWORK, WALLET, null)).rejects.toThrow(/Invalid API Key/i);
  });

  test("pages 10 windows then keyset-slices by endblock", async () => {
    let calls = 0;
    const client = new EtherscanV2({
      apiKey: "k",
      minIntervalMs: 0,
      fetchEnvelope: async (url) => {
        calls += 1;
        const u = new URL(url);
        const pageNo = Number(u.searchParams.get("page"));
        const block = 2_000_000 - (pageNo - 1) * 1000;
        return {
          status: "1",
          message: "OK",
          result: Array.from({ length: 1000 }, (_, i) =>
            transfer({
              blockNumber: String(block - i),
              hash: `0x${(pageNo * 10000 + i).toString(16).padStart(64, "0")}`,
            }),
          ),
        };
      },
    });
    const first = await client.walletFlows(NETWORK, WALLET, null);
    const firstCursor = JSON.parse(first.next!) as { page: number; endblock: number | null };
    expect(firstCursor.page).toBe(2);
    expect(firstCursor.endblock).toBeNull();
    let cursor = first.next;
    for (let page = 2; page <= 10; page++) {
      const current = await client.walletFlows(NETWORK, WALLET, cursor);
      if (page < 10) expect(current.next).not.toBeNull();
      else {
        const nextCursor = JSON.parse(current.next!) as { page: number; endblock: number };
        expect(nextCursor.page).toBe(1);
        expect(nextCursor.endblock).toBeLessThan(2_000_000);
      }
      cursor = current.next;
    }
    expect(calls).toBeGreaterThan(1);
  });
});
