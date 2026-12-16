import { describe, expect, test } from "bun:test";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { TxHash } from "../src/domain/types";
import { NativeHistory } from "../src/sources/native-history";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const OTHER = "0x0000000000000000000000000000000000000002";

function txHash(seed: number): string {
  return `0x${seed.toString(16).padStart(64, "0")}`;
}

function flatRow(overrides: Record<string, unknown> = {}) {
  return {
    blockNumber: "100",
    timeStamp: "1700000000",
    hash: txHash(1),
    from: OTHER,
    to: WALLET,
    value: "1000000000000000000",
    contractAddress: "",
    input: "0x",
    type: "call",
    callType: "call",
    gas: "0",
    gasUsed: "0",
    isError: "0",
    errCode: "",
    ...overrides,
  };
}

function blockscoutRow(overrides: Record<string, unknown> = {}) {
  return {
    block_number: 100,
    timestamp: "2024-12-16T12:00:00.000Z",
    transaction_hash: txHash(10),
    value: "500000000000000000",
    success: true,
    error: null,
    from: { hash: OTHER },
    to: { hash: WALLET },
    type: "call",
    ...overrides,
  };
}

function mcpRawResponse(envelope: unknown) {
  return {
    result: {
      content: [{ type: "text", text: JSON.stringify(envelope) }],
    },
  };
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function rpcResult(
  hash: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    hash,
    from: `0x${OTHER.slice(2).toUpperCase()}`,
    to: `0x${WALLET.slice(2).toUpperCase()}`,
    value: "0xde0b6b3a7640000",
    blockNumber: "0x10",
    input: "0x",
    ...overrides,
  };
}

describe("NativeHistory provider ladder", () => {
  test("V2 typed free-plan refusal falls back to MCP and skips V2 on later wallets", async () => {
    const v2Urls: string[] = [];
    let mcpCalls = 0;
    const history = new NativeHistory({
      etherscanApiKey: "test-key",
      v2FetchEnvelope: async (url) => {
        v2Urls.push(url);
        return {
          status: "0",
          message: "NOTOK",
          result: "Free API access is not supported for this chain. Please upgrade your plan.",
        };
      },
      mcpCallTool: async (name, args) => {
        mcpCalls++;
        expect(name).toBe("get_internal_transactions");
        expect(args.address).toBe(WALLET);
        expect(args.chainid).toBe("56");
        expect(args.offset).toBe(1000);
        expect(args.sort).toBe("desc");
        return mcpRawResponse({
          ok: true,
          status: "1",
          message: "OK",
          result: [flatRow({ hash: txHash(2), value: "42", from: OTHER, to: WALLET })],
        });
      },
      mcpMinIntervalMs: 0,
    });

    const first = await history.walletNativeTransfers("bsc", WALLET, []);
    expect(first.sources).toEqual(["etherscan-mcp"]);
    expect(first.transfers).toHaveLength(1);
    expect(first.transfers[0]).toMatchObject({
      network: "bsc",
      wallet: WALLET,
      source: "etherscan-mcp",
      blockNumber: 100,
      blockTimestamp: 1700000000,
      from: OTHER.toLowerCase(),
      to: WALLET.toLowerCase(),
      valueBaseUnits: 42n,
      isError: false,
    });
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toContain("Free API access is not supported");
    expect(first.internalComplete).toBe(true);

    const v2Request = new URL(v2Urls[0]!);
    expect(v2Request.searchParams.get("chainid")).toBe("56");
    expect(v2Request.searchParams.get("module")).toBe("account");
    expect(v2Request.searchParams.get("action")).toBe("txlistinternal");
    expect(v2Request.searchParams.get("address")).toBe(WALLET);
    expect(v2Request.searchParams.get("startblock")).toBe("0");
    expect(v2Request.searchParams.get("endblock")).toBe("99999999");
    expect(v2Request.searchParams.get("page")).toBe("1");
    expect(v2Request.searchParams.get("offset")).toBe("1000");
    expect(v2Request.searchParams.get("sort")).toBe("desc");
    expect(v2Request.searchParams.get("apikey")).toBe("test-key");

    const second = await history.walletNativeTransfers("bsc", WALLET, []);
    expect(second.sources).toEqual(["etherscan-mcp"]);
    expect(v2Urls).toHaveLength(1);
    expect(mcpCalls).toBe(2);
  });

  test("V2 keyset-paginates after page 10 with endblock = minBlock - 1 and page = 1", async () => {
    const urls: string[] = [];
    const blockBase = (page: number) => 100_000 - page * 1000;
    const rowsForPage = (page: number) =>
      Array.from({ length: 1000 }, (_, i) =>
        flatRow({
          blockNumber: String(blockBase(page) + i),
          hash: txHash(page * 1000 + i + 1),
          from: OTHER,
          to: WALLET,
          value: "1",
        }),
      );

    const history = new NativeHistory({
      etherscanApiKey: "test-key",
      v2FetchEnvelope: async (url) => {
        urls.push(url);
        const parsed = new URL(url);
        const endblock = parsed.searchParams.get("endblock");
        if (endblock === "89999") {
          return { status: "1", message: "OK", result: [] };
        }
        const page = Number(parsed.searchParams.get("page"));
        return { status: "1", message: "OK", result: rowsForPage(page) };
      },
      mcpMinIntervalMs: 0,
    });

    const result = await history.walletNativeTransfers("eth", WALLET, []);
    expect(result.sources).toEqual(["etherscan-v2"]);
    expect(result.errors).toEqual([]);
    expect(result.transfers).toHaveLength(10_000);
    expect(result.transfers.every((t) => t.source === "etherscan-v2")).toBe(true);
    expect(urls).toHaveLength(11);

    const lastRequest = new URL(urls[10]!);
    expect(lastRequest.searchParams.get("page")).toBe("1");
    expect(lastRequest.searchParams.get("endblock")).toBe("89999");
    expect(lastRequest.searchParams.get("offset")).toBe("1000");
  });

  test("MCP hourly cap is non-retryable, falls through, and blocks later wallets", async () => {
    let mcpCalls = 0;
    const blockscoutUrls: string[] = [];
    const fetchMock = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const url = requestUrl(input);
      blockscoutUrls.push(url);
      const parsed = new URL(url);
      if (parsed.searchParams.get("filter") === "to") {
        return jsonResponse({
          items: [blockscoutRow({ transaction_hash: txHash(11) })],
          next_page_params: null,
        });
      }
      return jsonResponse({ items: [], next_page_params: null });
    };
    const history = new NativeHistory({
      mcpCallTool: async () => {
        mcpCalls++;
        return mcpRawResponse({
          ok: false,
          status: "0",
          message: "Etherscan API proxy rate limit exceeded: hourly cap reached",
          result: null,
        });
      },
      fetch: fetchMock,
      mcpMinIntervalMs: 0,
    });

    const first = await history.walletNativeTransfers("eth", WALLET, []);
    expect(first.sources).toEqual(["blockscout"]);
    expect(first.transfers).toHaveLength(1);
    expect(first.transfers[0]?.source).toBe("blockscout");
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toContain("hourly cap");
    expect(mcpCalls).toBe(1);

    const second = await history.walletNativeTransfers("eth", WALLET, []);
    expect(second.sources).toEqual(["blockscout"]);
    expect(mcpCalls).toBe(1);
    expect(second.errors.some((e) => e.includes("hourly cap active"))).toBe(true);
    expect(blockscoutUrls.length).toBe(4);
  });

  test("MCP HTTP 429 hourly cap is not retried and falls through", async () => {
    let mcpHttpCalls = 0;
    const fetchMock = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = requestUrl(input);
      if (url.includes("mcp-keyless.etherscan.io")) {
        mcpHttpCalls++;
        return new Response(
          "Etherscan API proxy rate limit exceeded (hourly cap)",
          { status: 429 },
        );
      }
      if (url.includes("eth.blockscout.com")) {
        const parsed = new URL(url);
        return jsonResponse({
          items:
            parsed.searchParams.get("filter") === "from"
              ? [blockscoutRow({ transaction_hash: txHash(12), success: false, error: "failed" })]
              : [],
          next_page_params: null,
        });
      }
      throw new Error(`unexpected url ${url} ${String(init?.method)}`);
    };
    const history = new NativeHistory({
      fetch: fetchMock,
      mcpMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, []);
    expect(mcpHttpCalls).toBe(1);
    expect(result.sources).toEqual(["blockscout"]);
    expect(result.transfers).toHaveLength(1);
    expect(result.transfers[0]?.isError).toBe(true);
    expect(result.errors[0]).toContain("hourly cap");
  });

  test("Blockscout pages both filters via next_page_params and parses ISO time + failure", async () => {
    const requests: URL[] = [];
    const fetchMock = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const url = new URL(requestUrl(input));
      requests.push(url);
      const filter = url.searchParams.get("filter");
      const blockNumber = url.searchParams.get("block_number");
      const index = url.searchParams.get("index");

      if (filter === "to" && blockNumber === null) {
        return jsonResponse({
          items: [blockscoutRow({ transaction_hash: txHash(13) })],
          next_page_params: { block_number: 200, index: 5 },
        });
      }
      if (filter === "to" && blockNumber === "200" && index === "5") {
        return jsonResponse({
          items: [],
          next_page_params: { block_number: 150, index: 9 },
        });
      }
      if (filter === "to" && blockNumber === "150" && index === "9") {
        return jsonResponse({
          items: [
            blockscoutRow({
              transaction_hash: txHash(14),
              timestamp: "2024-01-02T03:04:05.000Z",
              value: "1000000000",
              error: "",
            }),
          ],
          next_page_params: {},
        });
      }
      if (filter === "from" && blockNumber === null) {
        return jsonResponse({
          items: [
            blockscoutRow({
              transaction_hash: txHash(15),
              success: false,
              error: "out of gas",
              from: { hash: WALLET },
              to: { hash: OTHER },
              value: "250",
            }),
          ],
          next_page_params: null,
        });
      }
      throw new Error(`unexpected Blockscout url ${url.toString()}`);
    };

    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () => ({
        ok: false,
        status: "0",
        message: "MCP unavailable",
        result: null,
      }),
      mcpMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, []);

    expect(result.sources).toEqual(["blockscout"]);
    expect(result.transfers).toHaveLength(3);
    expect(requests).toHaveLength(4);
    expect(requests.map((u) => u.searchParams.get("filter"))).toEqual([
      "to",
      "to",
      "to",
      "from",
    ]);
    expect(requests[0]!.searchParams.get("p")).toBe("1");
    expect(requests[1]!.searchParams.get("block_number")).toBe("200");
    expect(requests[1]!.searchParams.get("index")).toBe("5");
    expect(requests[2]!.searchParams.get("block_number")).toBe("150");
    expect(requests[2]!.searchParams.get("index")).toBe("9");
    expect(
      requests.every(
        (u) => u.searchParams.get("include_zero_value") === "false",
      ),
    ).toBe(true);

    const second = result.transfers.find((t) => t.txHash === txHash(14))!;
    expect(second.blockTimestamp).toBe(
      Math.floor(Date.parse("2024-01-02T03:04:05.000Z") / 1000),
    );
    expect(second.valueBaseUnits).toBe(1_000_000_000n);
    expect(second.isError).toBe(false);

    const failed = result.transfers.find((t) => t.txHash === txHash(15))!;
    expect(failed.isError).toBe(true);
    expect(failed.from).toBe(WALLET.toLowerCase());
    expect(failed.to).toBe(OTHER.toLowerCase());
    expect(failed.valueBaseUnits).toBe(250n);
  });

  test("Routescan flat internal rows parse and flag errors", async () => {
    const urls: string[] = [];
    const fetchMock = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const url = requestUrl(input);
      urls.push(url);
      return jsonResponse({
        status: "1",
        message: "OK",
        result: [
          flatRow({
            hash: txHash(16),
            from: WALLET,
            to: OTHER,
            value: "123",
            isError: "1",
            errCode: "Reverted",
          }),
        ],
      });
    };
    const history = new NativeHistory({
      etherscanApiKey: "",
      mcpCallTool: async () => ({
        ok: false,
        status: "0",
        message: "MCP unavailable",
        result: null,
      }),
      fetch: fetchMock,
      mcpMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("avax", WALLET, []);

    expect(result.sources).toEqual(["routescan"]);
    expect(result.internalComplete).toBe(true);
    expect(result.transfers).toHaveLength(1);
    expect(result.transfers[0]).toMatchObject({
      txHash: parseTxHash(txHash(16), "avax"),
      source: "routescan",
      isError: true,
      valueBaseUnits: 123n,
    });
    expect(result.errors.some((e) => e.startsWith("etherscan-mcp:"))).toBe(true);

    const parsed = new URL(urls[0]!);
    expect(parsed.pathname).toBe("/v2/network/mainnet/evm/43114/etherscan/api");
    expect(parsed.searchParams.get("module")).toBe("account");
    expect(parsed.searchParams.get("action")).toBe("txlistinternal");
    expect(parsed.searchParams.get("address")).toBe(WALLET);
    expect(parsed.searchParams.get("page")).toBe("1");
    expect(parsed.searchParams.get("offset")).toBe("1000");
    expect(parsed.searchParams.get("sort")).toBe("desc");
  });

  test("all internal providers failing still returns RPC transfers and errors", async () => {
    const seenUrls: string[] = [];
    const fetchMock = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = requestUrl(input);
      seenUrls.push(url);
      if (url.includes("eth.blockscout.com")) {
        return new Response("forbidden", { status: 403 });
      }
      if (url.includes("api.routescan.io")) {
        return jsonResponse({
          status: "0",
          message: "chain not supported",
          result: null,
        });
      }
      if (url.includes("ethereum-rpc.publicnode.com")) {
        expect(init?.method).toBe("POST");
        const body = JSON.parse(String(init?.body)) as Array<{
          id: number;
          method: string;
        }>;
        return jsonResponse(
          body.map((req) => ({
            jsonrpc: "2.0",
            id: req.id,
            result:
              req.method === "eth_getTransactionReceipt"
                ? { status: "0x1" }
                : rpcResult(txHash(17), { value: "0x5" }),
          })),
        );
      }
      throw new Error(`unexpected url ${url}`);
    };
    const hint = {
      txHash: parseTxHash(txHash(17), "eth"),
      blockTimestamp: 1700000005,
    };
    const history = new NativeHistory({
      etherscanApiKey: "test-key",
      v2FetchEnvelope: async () => ({
        status: "0",
        message: "NOTOK",
        result: "Free API access is not supported for this chain.",
      }),
      mcpCallTool: async () => ({
        ok: false,
        status: "0",
        message: "MCP unavailable",
        result: null,
      }),
      fetch: fetchMock,
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, [hint]);

    expect(result.sources).toEqual(["rpc"]);
    expect(result.internalComplete).toBe(false);
    expect(result.transfers).toHaveLength(1);
    expect(result.transfers[0]).toMatchObject({
      source: "rpc",
      txHash: hint.txHash,
      valueBaseUnits: 5n,
      blockTimestamp: 1700000005,
    });
    expect(result.errors).toHaveLength(4);
    const joined = result.errors.join("\n");
    expect(joined).toContain("Free API access is not supported");
    expect(joined).toContain("etherscan-mcp:");
    expect(joined).toContain("blockscout:");
    expect(joined).toContain("routescan:");
    expect(seenUrls.some((u) => u.includes("eth.blockscout.com"))).toBe(true);
    expect(seenUrls.some((u) => u.includes("api.routescan.io"))).toBe(true);
  });

  test("a provider parse failure is an error, not an empty success", async () => {
    const fetchMock = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const url = requestUrl(input);
      if (url.includes("eth.blockscout.com")) {
        return jsonResponse({ unexpected: true });
      }
      if (url.includes("api.routescan.io")) {
        return jsonResponse({
          status: "0",
          message: "chain not supported",
          result: null,
        });
      }
      throw new Error(`unexpected url ${url}`);
    };
    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () => ({
        ok: false,
        status: "0",
        message: "MCP unavailable",
        result: null,
      }),
      mcpMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, []);
    expect(result.transfers).toEqual([]);
    expect(result.sources).toEqual([]);
    expect(result.internalComplete).toBe(false);
    expect(result.errors).toHaveLength(3);
    expect(result.errors.some((e) => e.includes("no items array"))).toBe(true);
  });

  test("MCP error envelope with empty-string result is not an empty success", async () => {
    const fetchMock = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const url = requestUrl(input);
      if (url.includes("api.routescan.io")) {
        return new Response("forbidden", { status: 403 });
      }
      throw new Error(`unexpected url ${url}`);
    };
    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () =>
        mcpRawResponse({
          ok: false,
          status: "0",
          message: "rate limit exceeded",
          result: "",
        }),
      mcpMinIntervalMs: 0,
      routescanMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("avax", WALLET, []);
    expect(result.sources).toEqual([]);
    expect(result.transfers).toEqual([]);
    expect(result.internalComplete).toBe(false);
    const joined = result.errors.join("\n");
    expect(joined).toContain("etherscan-mcp:");
    expect(joined).toContain("rate limit exceeded");
    expect(joined).toContain("routescan:");
  });

  test("Routescan error envelope with empty-string result is not an empty success", async () => {
    const fetchMock = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const url = requestUrl(input);
      if (url.includes("api.routescan.io")) {
        return jsonResponse({
          status: "0",
          message: "rate limit exceeded",
          result: "",
        });
      }
      throw new Error(`unexpected url ${url}`);
    };
    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () => ({
        ok: false,
        status: "0",
        message: "MCP unavailable",
        result: null,
      }),
      mcpMinIntervalMs: 0,
      routescanMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("avax", WALLET, []);
    expect(result.sources).toEqual([]);
    expect(result.transfers).toEqual([]);
    expect(result.internalComplete).toBe(false);
    const joined = result.errors.join("\n");
    expect(joined).toContain("routescan:");
    expect(joined).toContain("rate limit exceeded");
  });

  test("string errCode 0 is not treated as an error", async () => {
    const history = new NativeHistory({
      fetch: async () => {
        throw new Error("should not be called");
      },
      mcpCallTool: async () =>
        mcpRawResponse({
          ok: true,
          status: "1",
          message: "OK",
          result: [
            flatRow({
              hash: txHash(20),
              from: OTHER,
              to: WALLET,
              value: "7",
              errCode: "0",
            }),
          ],
        }),
      mcpMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, []);
    expect(result.transfers).toHaveLength(1);
    expect(result.transfers[0]?.isError).toBe(false);
    expect(result.internalComplete).toBe(true);
  });
});

describe("NativeHistory public RPC tx.value", () => {
  test("parses hex values out of order by id, uses hints timestamps, excludes zero values", async () => {
    const hashes = [txHash(0xa1), txHash(0xa2), txHash(0xa3)];
    const hints = hashes.map((hash, i) => ({
      txHash: parseTxHash(hash, "eth"),
      blockTimestamp: 1700000100 + i,
    }));
    const specs = new Map<string, Record<string, unknown> | null>([
      [
        hashes[0]!,
        rpcResult(hashes[0]!, {
          from: WALLET,
          to: OTHER,
          value: "0x0",
          blockNumber: "0x9",
        }),
      ],
      [hashes[1]!, rpcResult(hashes[1]!, { value: "0xde0b6b3a7640000", blockNumber: "0x10" })],
      [hashes[2]!, rpcResult(hashes[2]!, { value: "0x10", blockNumber: "0x11" })],
    ]);
    const txBatches: Array<Array<{ id: number; params: [string] }>> = [];
    const receiptBatches: Array<Array<{ id: number; params: [string] }>> = [];
    const fetchMock = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      expect(requestUrl(input)).toBe("https://ethereum-rpc.publicnode.com");
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body)) as Array<{
        jsonrpc: string;
        id: number;
        method: string;
        params: [string];
      }>;
      if (body.every((req) => req.method === "eth_getTransactionReceipt")) {
        receiptBatches.push(body.map(({ id, params }) => ({ id, params })));
        return jsonResponse(
          body.slice().reverse().map((req) => ({
            jsonrpc: "2.0",
            id: req.id,
            result: { status: "0x1" },
          })),
        );
      }
      expect(body.every((req) => req.method === "eth_getTransactionByHash")).toBe(
        true,
      );
      txBatches.push(body.map(({ id, params }) => ({ id, params })));
      const response = body
        .slice()
        .reverse()
        .map((req) => {
          expect(req.method).toBe("eth_getTransactionByHash");
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: specs.get(req.params[0]) ?? null,
          };
        });
      return jsonResponse(response);
    };

    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
      rpcBatchSize: 2,
    });

    const result = await history.walletNativeTransfers("eth", WALLET, hints);
    expect(txBatches).toHaveLength(2);
    expect(txBatches[0]).toHaveLength(2);
    expect(txBatches[1]).toHaveLength(1);
    expect(receiptBatches).toHaveLength(2);
    expect(receiptBatches[0]).toHaveLength(1);
    expect(receiptBatches[0]![0]!.params).toEqual([hashes[1]!]);
    expect(receiptBatches[1]).toHaveLength(1);
    expect(receiptBatches[1]![0]!.params).toEqual([hashes[2]!]);
    expect(result.sources).toEqual(["etherscan-mcp", "rpc"]);
    expect(result.internalComplete).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.transfers).toHaveLength(2);

    const second = result.transfers.find((t) => t.txHash === hashes[1])!;
    expect(second).toMatchObject({
      source: "rpc",
      blockNumber: 16,
      blockTimestamp: 1700000101,
      from: OTHER.toLowerCase(),
      to: WALLET.toLowerCase(),
      valueBaseUnits: 1_000_000_000_000_000_000n,
      isError: false,
    });
    const third = result.transfers.find((t) => t.txHash === hashes[2])!;
    expect(third.blockTimestamp).toBe(1700000102);
    expect(third.valueBaseUnits).toBe(16n);
    expect(result.transfers.some((t) => t.txHash === hashes[0])).toBe(false);
  });

  test("retries a transient batch failure with backoff", async () => {
    const hash = txHash(0xb1);
    let calls = 0;
    const fetchMock = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      expect(requestUrl(input)).toBe("https://ethereum-rpc.publicnode.com");
      calls++;
      if (calls === 1) {
        return new Response("busy", { status: 503 });
      }
      const body = JSON.parse(String(init?.body)) as Array<{ id: number }>;
      return jsonResponse(
        body.map((req) => ({
          jsonrpc: "2.0",
          id: req.id,
          result:
            (req as { method?: string }).method ===
            "eth_getTransactionReceipt"
              ? { status: "0x1" }
              : rpcResult(hash, { value: "0x2" }),
        })),
      );
    };
    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, [
      { txHash: parseTxHash(hash, "eth"), blockTimestamp: 1700000200 },
    ]);
    expect(calls).toBe(3);
    expect(result.sources).toEqual(["etherscan-mcp", "rpc"]);
    expect(result.errors).toEqual([]);
    expect(result.transfers).toHaveLength(1);
    expect(result.transfers[0]?.valueBaseUnits).toBe(2n);
  });

  test("records one aggregated error per batch for null/error results", async () => {
    const hashes = [txHash(0xc1), txHash(0xc2), txHash(0xc3)];
    const fetchMock = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      expect(requestUrl(input)).toBe("https://ethereum-rpc.publicnode.com");
      const body = JSON.parse(String(init?.body)) as Array<{
        id: number;
        method: string;
      }>;
      if (body[0]?.method === "eth_getTransactionReceipt") {
        return jsonResponse(
          body.map((req) => ({
            jsonrpc: "2.0",
            id: req.id,
            result: { status: "0x1" },
          })),
        );
      }
      return jsonResponse([
        { jsonrpc: "2.0", id: body[0]!.id, result: null },
        {
          jsonrpc: "2.0",
          id: body[1]!.id,
          error: { code: 3, message: "execution reverted" },
        },
        {
          jsonrpc: "2.0",
          id: body[2]!.id,
          result: rpcResult(hashes[2]!, { value: "0x1" }),
        },
      ]);
    };
    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers(
      "eth",
      WALLET,
      hashes.map((hash) => ({
        txHash: parseTxHash(hash, "eth"),
        blockTimestamp: 1700000300,
      })),
    );
    expect(result.errors).toEqual(["rpc tx not found: 2"]);
    expect(result.transfers).toHaveLength(1);
    expect(result.transfers[0]?.txHash).toBe(parseTxHash(hashes[2]!, "eth"));
    expect(result.sources).toEqual(["etherscan-mcp", "rpc"]);
  });

  test("dedupes exact duplicates but keeps internal and rpc entries for the same tx", async () => {
    const hash = txHash(0xd1);
    const row = flatRow({ hash, from: OTHER, to: WALLET, value: "100" });
    const fetchMock = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      expect(requestUrl(input)).toBe("https://ethereum-rpc.publicnode.com");
      const body = JSON.parse(String(init?.body)) as Array<{
        id: number;
        method: string;
      }>;
      return jsonResponse(
        body.map((req) => ({
          jsonrpc: "2.0",
          id: req.id,
          result:
            req.method === "eth_getTransactionReceipt"
              ? { status: "0x1" }
              : rpcResult(hash, { value: "0x7" }),
        })),
      );
    };
    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [row, { ...row }],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, [
      { txHash: parseTxHash(hash, "eth"), blockTimestamp: 1700000400 },
    ]);
    expect(result.transfers).toHaveLength(2);
    expect(result.transfers.map((t) => t.source).sort()).toEqual([
      "etherscan-mcp",
      "rpc",
    ]);
    expect(result.sources).toEqual(["etherscan-mcp", "rpc"]);
  });

  test("drops tx.value transfer when receipt status is 0x0 and records warning", async () => {
    const hash = txHash(0xe1);
    const fetchMock = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      expect(requestUrl(input)).toBe("https://ethereum-rpc.publicnode.com");
      const body = JSON.parse(String(init?.body)) as Array<{
        id: number;
        method: string;
      }>;
      return jsonResponse(
        body.map((req) => ({
          jsonrpc: "2.0",
          id: req.id,
          result:
            req.method === "eth_getTransactionReceipt"
              ? { status: "0x0" }
              : rpcResult(hash, { value: "0x5" }),
        })),
      );
    };
    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, [
      { txHash: parseTxHash(hash, "eth"), blockTimestamp: 1700000500 },
    ]);
    expect(result.transfers).toEqual([]);
    expect(result.sources).toEqual(["etherscan-mcp", "rpc"]);
    expect(result.errors).toEqual(["rpc reverted tx: 1"]);
    expect(result.internalComplete).toBe(true);
  });

  test("drops tx.value transfer and records warning when receipt batch fails", async () => {
    const hash = txHash(0xe2);
    const fetchMock = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      expect(requestUrl(input)).toBe("https://ethereum-rpc.publicnode.com");
      const body = JSON.parse(String(init?.body)) as Array<{
        id: number;
        method: string;
      }>;
      if (body[0]?.method === "eth_getTransactionReceipt") {
        return new Response("bad request", { status: 400 });
      }
      return jsonResponse(
        body.map((req) => ({
          jsonrpc: "2.0",
          id: req.id,
          result: rpcResult(hash, { value: "0x5" }),
        })),
      );
    };
    const history = new NativeHistory({
      fetch: fetchMock,
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, [
      { txHash: parseTxHash(hash, "eth"), blockTimestamp: 1700000600 },
    ]);
    expect(result.transfers).toEqual([]);
    expect(
      result.errors.some((e) => e.startsWith("rpc receipt unavailable: 1")),
    ).toBe(true);
  });

  test("Solana returns empty with no errors and no transport calls", async () => {
    let called = false;
    const solWallet = parseAddress(
      "A7dJAM7v54Vj4C78oAsmvvfQTz6BRsxtgZRqKpQYe5v9",
      "solana",
    );
    const history = new NativeHistory({
      fetch: async () => {
        called = true;
        throw new Error("should not be called");
      },
    });
    const result = await history.walletNativeTransfers(
      "solana",
      solWallet,
      [{ txHash: "5".repeat(88) as TxHash, blockTimestamp: 1 }],
    );
    expect(result).toEqual({
      transfers: [],
      sources: [],
      errors: [],
      internalComplete: true,
    });
    expect(called).toBe(false);
  });

  test("skips RPC when there are no tx hints", async () => {
    let called = false;
    const history = new NativeHistory({
      fetch: async () => {
        called = true;
        throw new Error("should not be called");
      },
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, []);
    expect(result).toEqual({
      transfers: [],
      sources: ["etherscan-mcp"],
      errors: [],
      internalComplete: true,
    });
    expect(called).toBe(false);
  });

  function makeHints(count: number) {
    return Array.from({ length: count }, (_, i) => ({
      txHash: parseTxHash(txHash(0x1000 + i), "eth"),
      blockTimestamp: 1700000000 + i,
    }));
  }

  test("default RPC batch size is 100", async () => {
    const hints = makeHints(150);
    const batches: number[] = [];
    const history = new NativeHistory({
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Array<{
          id: number;
          params: [string];
        }>;
        batches.push(body.length);
        return jsonResponse(
          body.map((req) => ({
            jsonrpc: "2.0",
            id: req.id,
            result: rpcResult(req.params[0], { value: "0x0" }),
          })),
        );
      },
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, hints);
    expect(batches).toEqual([100, 50]);
    expect(result.errors).toEqual([]);
    expect(result.sources).toEqual(["etherscan-mcp", "rpc"]);
  });

  test("NATIVE_RPC_BATCH_SIZE overrides default; constructor option wins", async () => {
    const original = process.env.NATIVE_RPC_BATCH_SIZE;
    process.env.NATIVE_RPC_BATCH_SIZE = "5";
    try {
      const hints = makeHints(12);
      const sizes = async (options: { rpcBatchSize?: number }): Promise<number[]> => {
        const batches: number[] = [];
        const history = new NativeHistory({
          ...options,
          fetch: async (_input, init) => {
            const body = JSON.parse(String(init?.body)) as Array<{
              id: number;
              params: [string];
            }>;
            batches.push(body.length);
            return jsonResponse(
              body.map((req) => ({
                jsonrpc: "2.0",
                id: req.id,
                result: rpcResult(req.params[0], { value: "0x0" }),
              })),
            );
          },
          mcpCallTool: async () => ({
            ok: true,
            status: "1",
            message: "OK",
            result: [],
          }),
          mcpMinIntervalMs: 0,
          rpcMinIntervalMs: 0,
        });
        await history.walletNativeTransfers("eth", WALLET, hints);
        return batches;
      };
      expect(await sizes({})).toEqual([5, 5, 2]);
      expect(await sizes({ rpcBatchSize: 3 })).toEqual([3, 3, 3, 3]);

      process.env.NATIVE_RPC_BATCH_SIZE = "999";
      const hints150 = makeHints(150);
      const defaultSizes: number[] = [];
      const fallback = new NativeHistory({
        fetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as Array<{
            id: number;
            params: [string];
          }>;
          defaultSizes.push(body.length);
          return jsonResponse(
            body.map((req) => ({
              jsonrpc: "2.0",
              id: req.id,
              result: rpcResult(req.params[0], { value: "0x0" }),
            })),
          );
        },
        mcpCallTool: async () => ({
          ok: true,
          status: "1",
          message: "OK",
          result: [],
        }),
        mcpMinIntervalMs: 0,
        rpcMinIntervalMs: 0,
      });
      await fallback.walletNativeTransfers("eth", WALLET, hints150);
      expect(defaultSizes).toEqual([100, 50]);
    } finally {
      if (original === undefined) delete process.env.NATIVE_RPC_BATCH_SIZE;
      else process.env.NATIVE_RPC_BATCH_SIZE = original;
    }
  });

  test("aborts RPC batches after a >=20-tx batch produces zero usable results", async () => {
    const hints = makeHints(45);
    let batchCalls = 0;
    const history = new NativeHistory({
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Array<{
          id: number;
          method: string;
        }>;
        expect(body.every((req) => req.method === "eth_getTransactionByHash")).toBe(
          true,
        );
        batchCalls++;
        return jsonResponse(
          body.map((req, i) =>
            i % 2 === 0
              ? { jsonrpc: "2.0", id: req.id, result: null }
              : {
                  jsonrpc: "2.0",
                  id: req.id,
                  error: { code: -32000, message: "missing trie node" },
                },
          ),
        );
      },
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
      rpcBatchSize: 20,
    });
    const result = await history.walletNativeTransfers("eth", WALLET, hints);
    expect(batchCalls).toBe(1);
    expect(result.errors).toEqual(["rpc unavailable: aborted after 20 txs"]);
    expect(result.sources).toEqual(["etherscan-mcp", "rpc"]);
    expect(result.internalComplete).toBe(true);
    expect(result.transfers).toEqual([]);
  });

  test("does not abort batches smaller than 20 or batches with any usable result", async () => {
    const smallBatches: number[] = [];
    const small = new NativeHistory({
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Array<{
          id: number;
          method: string;
        }>;
        smallBatches.push(body.length);
        return jsonResponse(
          body.map((req) => ({ jsonrpc: "2.0", id: req.id, result: null })),
        );
      },
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
      rpcBatchSize: 10,
    });
    const smallResult = await small.walletNativeTransfers(
      "eth",
      WALLET,
      makeHints(25),
    );
    expect(smallBatches).toEqual([10, 10, 5]);
    expect(smallResult.errors).toEqual([
      "rpc tx not found: 10",
      "rpc tx not found: 10",
      "rpc tx not found: 5",
    ]);

    const mixedBatches: number[] = [];
    const hints = makeHints(25);
    const mixed = new NativeHistory({
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Array<{
          id: number;
          method: string;
          params: [string];
        }>;
        if (body[0]?.method === "eth_getTransactionReceipt") {
          return jsonResponse(
            body.map((req) => ({
              jsonrpc: "2.0",
              id: req.id,
              result: { status: "0x1" },
            })),
          );
        }
        mixedBatches.push(body.length);
        return jsonResponse(
          body.map((req, i) => ({
            jsonrpc: "2.0",
            id: req.id,
            result:
              mixedBatches.length === 1 && i === 0
                ? rpcResult(req.params[0], { value: "0x1" })
                : null,
          })),
        );
      },
      mcpCallTool: async () => ({
        ok: true,
        status: "1",
        message: "OK",
        result: [],
      }),
      mcpMinIntervalMs: 0,
      rpcMinIntervalMs: 0,
      rpcBatchSize: 20,
    });
    const mixedResult = await mixed.walletNativeTransfers("eth", WALLET, hints);
    expect(mixedBatches).toEqual([20, 5]);
    expect(mixedResult.errors).toEqual(["rpc tx not found: 19", "rpc tx not found: 5"]);
    expect(mixedResult.transfers).toHaveLength(1);
  });
});
