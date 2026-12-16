import { describe, expect, test } from "bun:test";
import { parseAddress } from "../src/domain/ids";
import { ChainHistory, historyProviderOrder } from "../src/sources/chain-history";
import { SourceError } from "../src/sources/ports";
import type { Address, Network } from "../src/domain/types";
import type { FlowTick, Page, TxTick } from "../src/sources/ports";
import { Store } from "../src/store/store";

const WALLET = parseAddress("0xe5e3847cc0549b61c900b2b10b411456763b5d86", "base");

const EMPTY = { items: [], next: null };

function fakeEtherscan(
  onFlow: (network: Network, wallet: Address, cursor: string | null) => Promise<Page<FlowTick>>,
  onTx: (network: Network, wallet: Address, cursor: string | null) => Promise<Page<TxTick>>,
) {
  return { walletFlows: onFlow, walletTransactions: onTx };
}

describe("historyProviderOrder", () => {
  test("lists only sources that can answer the requested stream", () => {
    expect(historyProviderOrder("bsc", "flows", { hasRpc: true })).toEqual([
      "etherscan",
      "rpc",
    ]);
    expect(historyProviderOrder("bsc", "txs", { hasRpc: true })).toEqual(["etherscan"]);
    expect(historyProviderOrder("optimism", "flows", { hasRpc: true })).toEqual([
      "etherscan",
      "blockscout",
      "rpc",
    ]);
    expect(historyProviderOrder("avax", "txs", { hasRpc: true })).toEqual([
      "etherscan",
      "routescan",
    ]);
    expect(historyProviderOrder("zksync", "flows", { hasRpc: true })).toEqual([
      "etherscan",
      "blockscout",
    ]);
    expect(historyProviderOrder("eth", "flows", { hasRpc: false })).toEqual([
      "etherscan",
      "blockscout",
      "routescan",
    ]);
  });
});

describe("ChainHistory Etherscan fallback", () => {
  test("falls back to keyless MCP when V2 refuses the chain, and remembers the refusal", async () => {
    const store = Store.open(":memory:");
    let v2Calls = 0;
    let mcpCalls = 0;
    const v2 = fakeEtherscan(
      async () => {
        v2Calls += 1;
        throw new SourceError(
          "etherscan",
          "Free API access is not supported for this chain. Please upgrade your api plan",
          false,
        );
      },
      async () => {
        v2Calls += 1;
        throw new SourceError("etherscan", "Free API access is not supported for this chain", false);
      },
    );
    const mcp = fakeEtherscan(
      async () => {
        mcpCalls += 1;
        return { items: [], next: null, provider: "etherscan" };
      },
      async () => {
        mcpCalls += 1;
        return { items: [], next: null, provider: "etherscan" };
      },
    );
    const history = new ChainHistory(store, { etherscanV2: v2, etherscanMcp: mcp });

    const first = await history.walletFlows("base", WALLET, null);
    expect(first.provider).toBe("etherscan");
    expect(v2Calls).toBe(1);
    expect(mcpCalls).toBe(1);

    const second = await history.walletFlows("base", WALLET, null);
    expect(second.provider).toBe("etherscan");
    expect(v2Calls).toBe(1);
    expect(mcpCalls).toBe(2);
    store.close();
  });

  test("keeps the shared cursor when failing over from V2 to MCP", async () => {
    const store = Store.open(":memory:");
    const seen: Array<string | null> = [];
    const v2 = fakeEtherscan(
      async () => {
        throw new SourceError("etherscan", "Free API access is not supported for this chain", false);
      },
      async () => {
        throw new SourceError("etherscan", "Free API access is not supported for this chain", false);
      },
    );
    const mcp = fakeEtherscan(
      async (_network, _wallet, cursor) => {
        seen.push(cursor);
        return { items: [], next: cursor === null ? "page2" : null, provider: "etherscan" };
      },
      async () => ({ items: [], next: null, provider: "etherscan" }),
    );
    const history = new ChainHistory(store, { etherscanV2: v2, etherscanMcp: mcp });

    const first = await history.walletFlows("base", WALLET, null);
    expect(first.next).not.toBeNull();
    const second = await history.walletFlows("base", WALLET, first.next);
    expect(second.next).toBeNull();
    expect(seen).toEqual([null, "page2"]);
    store.close();
  });

  test("tries V2 again after a transient failure", async () => {
    const store = Store.open(":memory:");
    let v2Calls = 0;
    const v2 = fakeEtherscan(
      async () => {
        v2Calls += 1;
        throw new SourceError("etherscan", "HTTP 503", true, 503);
      },
      async () => ({ items: [], next: null, provider: "etherscan" }),
    );
    const mcp = fakeEtherscan(
      async () => ({ items: [], next: null, provider: "etherscan" }),
      async () => ({ items: [], next: null, provider: "etherscan" }),
    );
    const history = new ChainHistory(store, { etherscanV2: v2, etherscanMcp: mcp });
    await history.walletFlows("eth", WALLET, null);
    await history.walletFlows("eth", WALLET, null);
    expect(v2Calls).toBe(2);
    store.close();
  });

  test("throws a combined error when every source fails", async () => {
    const store = Store.open(":memory:");
    const v2 = fakeEtherscan(
      async () => {
        throw new SourceError("etherscan", "Free API access is not supported for this chain", false);
      },
      async () => {
        throw new SourceError("etherscan", "Free API access is not supported for this chain", false);
      },
    );
    const mcp = fakeEtherscan(
      async () => {
        throw new SourceError("etherscan", "MCP overloaded", true);
      },
      async () => {
        throw new SourceError("etherscan", "MCP overloaded", true);
      },
    );
    const history = new ChainHistory(store, { etherscanV2: v2, etherscanMcp: mcp });
    await expect(history.walletTransactions("base", WALLET, null)).rejects.toThrow(
      /etherscan-v2: Free API access is not supported.*etherscan-mcp: MCP overloaded/,
    );
    store.close();
  });
});
