import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateId, parseAddress, parseTxHash } from "../src/domain/ids";
import type { TokenAddress, TxHash } from "../src/domain/types";
import {
  renderChainSummaryLog,
  renderWalletLog,
  writeWalletLog,
} from "../src/recon/log";
import { computeFeatures } from "../src/stages/features";
import { Store } from "../src/store/store";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const OTHER = parseAddress("0xd8da6bf26964af9d7eed9e03e53415d37aa96045", "eth");
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as TokenAddress;
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as TokenAddress;

function tx(seed: number): TxHash {
  return parseTxHash(`0x${seed.toString(16).padStart(64, "0")}`, "eth");
}

function seed(store: Store): void {
  // Paired trade with priced out leg and unpriced in leg.
  store.upsertTrade({
    network: "eth",
    wallet: WALLET,
    txHash: tx(1),
    blockNumber: 100,
    blockTimestamp: 1_700_000_000,
    source: "blockscout",
    method: "swapExactTokensForTokens",
    side: "sell",
    feeNative: 21_000_000_000_000n,
    feeUsd: 0.42,
  });
  store.upsertLeg({
    network: "eth",
    wallet: WALLET,
    txHash: tx(1),
    direction: "out",
    token: USDC,
    symbol: "USDC",
    decimals: 6,
    amountBaseUnits: 1_500_000n,
    usdValue: 1.5,
  });
  store.upsertLeg({
    network: "eth",
    wallet: WALLET,
    txHash: tx(1),
    direction: "in",
    token: WETH,
    symbol: null,
    decimals: 18,
    amountBaseUnits: 1_000_000_000_000_000n,
    usdValue: null,
  });

  // Partial trade, no symbol, native token, unpriced USD.
  store.upsertTrade({
    network: "eth",
    wallet: WALLET,
    txHash: tx(2),
    blockNumber: 101,
    blockTimestamp: 1_700_000_001,
    source: "blockscout",
    side: "buy",
  });
  store.upsertLeg({
    network: "eth",
    wallet: WALLET,
    txHash: tx(2),
    direction: "in",
    token: null,
    symbol: null,
    decimals: 18,
    amountBaseUnits: 2_000_000_000_000_000_000n,
    usdValue: null,
  });

  // Legless trade.
  store.upsertTrade({
    network: "eth",
    wallet: WALLET,
    txHash: tx(3),
    blockNumber: 102,
    blockTimestamp: 1_700_000_002,
    source: "geckoterminal",
    method: "transfer",
    volumeUsd: 12.5,
    side: "buy",
  });
}

function seedVerdict(store: Store): void {
  const features = computeFeatures(store.listTrades("eth", WALLET));
  store.upsertVerdict({
    candidateId: candidateId("eth", WALLET),
    network: "eth",
    address: WALLET,
    classification: "bot",
    confidence: 0.87,
    features,
    evidence: [
      {
        kind: "interval-regularity",
        observed: 0.01,
        threshold: 0.3,
        direction: "bot",
        unit: "cv",
        note: "间隔高度规律",
      },
      {
        kind: "method-repetition",
        observed: 1,
        threshold: 0.8,
        direction: "bot",
        unit: "share",
        note: "方法重复",
      },
    ],
    ruleHypotheses: [],
    computedAt: 1_700_000_100,
  });
}

const META = {
  sinceSec: 1_699_000_000,
  untilSec: 1_700_100_000,
  generatedAtSec: 1_700_000_500,
  source: "test-source",
};

describe("renderWalletLog", () => {
  test("renders header, stats, verdict evidence, and deterministic trade lines", () => {
    const store = Store.open(":memory:");
    seed(store);
    seedVerdict(store);

    const first = renderWalletLog(store, "eth", WALLET, META);
    const second = renderWalletLog(store, "eth", WALLET, META);
    expect(first).toBe(second);

    const lines = first.trimEnd().split("\n");
    expect(lines[0]).toBe("=".repeat(60));
    expect(lines[1]).toBe(
      `链上交易逆向日志 — Ethereum (eth) 钱包 ${WALLET}`,
    );
    expect(lines[2]).toBe("数据源: test-source");
    expect(lines[3]).toBe(
      "统计窗口目标: 2023-11-03T08:26:40.000Z 至 2023-11-16T02:00:00.000Z",
    );
    expect(lines[4]).toBe("数据抓取时刻(UTC): 2023-11-14T22:21:40.000Z");
    expect(lines[5]).toBe("=".repeat(60));

    expect(first).toContain("【口径说明】");
    expect(first).toContain("【交易统计】");
    expect(first).toContain("交易笔数: 3");
    expect(first).toContain("代币移动笔数: 3");
    expect(first).toContain("配对: 1 / 部分: 1 / 未知: 1");
    expect(first).toContain(
      "动作统计: 买入 0 / 卖出 1 / 兑换 0 / 转入 1 / 转出 0 / 包装 0 / 交易 1",
    );
    expect(first).toContain("有USD估值笔数: 2");
    expect(first).toContain("分类结论: bot confidence 0.87");
    expect(first).toContain("  - 间隔高度规律");
    expect(first).toContain("  - 方法重复");

    const streamIndex = lines.indexOf("【逐笔交易流水】");
    expect(streamIndex).toBeGreaterThan(0);
    expect(lines[streamIndex + 1]).toBe("----");
    const tradeLines = lines.slice(streamIndex + 2);
    expect(tradeLines).toHaveLength(3);

    expect(tradeLines[0]).toBe(
      `[2023-11-14 22:13:20.000 UTC] [卖出] eth 0x5b43...efd1 | tx=${tx(1)} | block=100 | method=swapExactTokensForTokens | side=sell | pairing=paired | in token=0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2 amount=0.001 usd=- ; out token=USDC amount=1.5 usd=1.50 | fee=21000000000000/0.42 | source=blockscout`,
    );
    expect(tradeLines[1]).toBe(
      `[2023-11-14 22:13:21.000 UTC] [转入] eth 0x5b43...efd1 | tx=${tx(2)} | block=101 | method=- | side=buy | pairing=partial | in token=native amount=2 usd=- | fee=-/- | source=blockscout | flags=passive_inbound`,
    );
    expect(tradeLines[2]).toBe(
      `[2023-11-14 22:13:22.000 UTC] [交易] eth 0x5b43...efd1 | tx=${tx(3)} | block=102 | method=transfer | side=buy | pairing=unknown | legs=- | fee=-/- | source=geckoterminal`,
    );
    expect(first).not.toContain("[成交]");
    store.close();
  });

  test("unclassified wallet and empty trade list", () => {
    const store = Store.open(":memory:");
    const text = renderWalletLog(store, "eth", OTHER, {
      sinceSec: 100,
      untilSec: 200,
      generatedAtSec: 300,
    });
    expect(text).toContain("分类结论: 未分类");
    expect(text).toContain("交易笔数: 0");
    expect(text).toContain("代币移动笔数: 0");
    expect(text).toContain("配对: 0 / 部分: 0 / 未知: 0");
    expect(text).toContain(
      "动作统计: 买入 0 / 卖出 0 / 兑换 0 / 转入 0 / 转出 0 / 包装 0 / 交易 0",
    );
    expect(text).toContain("时间范围: -");
    expect(text).toContain(
      "数据源: DEX-reverse recon store (etherscan/blockscout/routescan/solana/rpc)",
    );
    const lines = text.trimEnd().split("\n");
    const streamIndex = lines.indexOf("【逐笔交易流水】");
    expect(lines.slice(streamIndex + 2)).toHaveLength(0);
    store.close();
  });

  test("renders buy/wrap labels and dust/inbound spam flags deterministically", () => {
    const store = Store.open(":memory:");
    // Suspicious dust inbound airdrop.
    store.upsertTrade({
      network: "eth",
      wallet: WALLET,
      txHash: tx(10),
      blockNumber: 110,
      blockTimestamp: 1_700_000_010,
      source: "blockscout",
      method: null,
      feeNative: null,
      side: null,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: tx(10),
      direction: "in",
      token: "0x1111111111111111111111111111111111111111" as TokenAddress,
      symbol: "CLAIM https://free-aio.io",
      decimals: 18,
      amountBaseUnits: 1n,
      usdValue: null,
    });
    // Non-suspicious inbound: passive but not spam.
    store.upsertTrade({
      network: "eth",
      wallet: WALLET,
      txHash: tx(11),
      blockNumber: 111,
      blockTimestamp: 1_700_000_011,
      source: "blockscout",
      method: null,
      feeNative: null,
      side: null,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: tx(11),
      direction: "in",
      token: USDC,
      symbol: "USDC",
      decimals: 6,
      amountBaseUnits: 1_000_000n,
      usdValue: null,
    });
    // Buy: quote out, long-tail in.
    store.upsertTrade({
      network: "eth",
      wallet: WALLET,
      txHash: tx(12),
      blockNumber: 112,
      blockTimestamp: 1_700_000_012,
      source: "blockscout",
      method: "swap",
      feeNative: 21_000_000_000_000n,
      side: null,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: tx(12),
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
      txHash: tx(12),
      direction: "in",
      token: "0x2222222222222222222222222222222222222222" as TokenAddress,
      symbol: "LONG",
      decimals: 18,
      amountBaseUnits: 10n ** 18n,
      usdValue: null,
    });
    // Wrap: WETH to native ETH.
    store.upsertTrade({
      network: "eth",
      wallet: WALLET,
      txHash: tx(13),
      blockNumber: 113,
      blockTimestamp: 1_700_000_013,
      source: "blockscout",
      method: "withdraw",
      feeNative: 21_000_000_000_000n,
      side: null,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: tx(13),
      direction: "in",
      token: null,
      symbol: "ETH",
      decimals: 18,
      amountBaseUnits: 10n ** 18n,
      usdValue: null,
    });
    store.upsertLeg({
      network: "eth",
      wallet: WALLET,
      txHash: tx(13),
      direction: "out",
      token: WETH,
      symbol: "WETH",
      decimals: 18,
      amountBaseUnits: 10n ** 18n,
      usdValue: null,
    });

    const meta = {
      sinceSec: 1_699_000_000,
      untilSec: 1_700_100_000,
      generatedAtSec: 1_700_000_500,
      source: "test-source",
    };
    const first = renderWalletLog(store, "eth", WALLET, meta);
    expect(renderWalletLog(store, "eth", WALLET, meta)).toBe(first);

    const lines = first.trimEnd().split("\n");
    const lineFor = (hash: TxHash) => lines.find((line) => line.includes(`tx=${hash}`))!;
    expect(lineFor(tx(10))).toContain("[转入]");
    expect(lineFor(tx(10))).toContain("flags=dust,passive_inbound,spam_airdrop");
    expect(lineFor(tx(11))).toContain("[转入]");
    expect(lineFor(tx(11))).toContain("flags=passive_inbound");
    expect(lineFor(tx(11))).not.toContain("spam_airdrop");
    expect(lineFor(tx(12))).toContain("[买入]");
    expect(lineFor(tx(12))).not.toContain("flags=");
    expect(lineFor(tx(13))).toContain("[包装/解包]");
    expect(lineFor(tx(13))).toContain("token=ETH");
    expect(first).toContain(
      "动作统计: 买入 1 / 卖出 0 / 兑换 0 / 转入 2 / 转出 0 / 包装 1 / 交易 0",
    );
    store.close();
  });
});

describe("writeWalletLog", () => {
  test("creates parent directories, writes the log, and reports lines/events", () => {
    const store = Store.open(":memory:");
    seed(store);
    const dir = mkdtempSync(join(tmpdir(), "recon-log-"));
    try {
      const outPath = join(dir, "nested", "logs", "eth__wallet.log");
      const result = writeWalletLog(store, "eth", WALLET, META, outPath);
      expect(existsSync(outPath)).toBe(true);
      const written = readFileSync(outPath, "utf8");
      expect(written).toBe(renderWalletLog(store, "eth", WALLET, META));
      expect(result.path).toBe(outPath);
      expect(result.events).toBe(3);
      expect(result.lines).toBe(written.split("\n").filter((line) => line !== "").length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      store.close();
    }
  });
});

describe("renderChainSummaryLog", () => {
  test("renders summary header, totals, and manifest rows in input order", () => {
    const rows = [
      {
        wallet: OTHER,
        rank: 2,
        events: 0,
        oldestTs: null,
        newestTs: null,
      },
      {
        wallet: WALLET,
        rank: 1,
        events: 3,
        oldestTs: 1_700_000_000,
        newestTs: 1_700_000_002,
        classification: "bot",
        confidence: 0.87,
        logFile: "data/recon/eth/logs/eth__wallet.log",
      },
    ];
    const text = renderChainSummaryLog(rows, {
      network: "eth",
      target: 10,
      generatedAtSec: 1_700_000_500,
      sinceSec: 1_699_000_000,
      untilSec: 1_700_100_000,
    });
    const lines = text.trimEnd().split("\n");
    expect(lines[1]).toBe(
      "链上交易逆向日志汇总 — Ethereum (eth) | 目标 Tier 10",
    );
    expect(text).toContain("【统计】");
    expect(text).toContain("钱包数: 2");
    expect(text).toContain("交易事件总数: 3");
    expect(text).toContain("【钱包清单】");
    expect(text).toContain(
      `2 | ${OTHER} | 0 | - | - | - | - | -`,
    );
    expect(text).toContain(
      `1 | ${WALLET} | 3 | 2023-11-14 22:13:20.000 UTC | 2023-11-14 22:13:22.000 UTC | bot | 0.87 | data/recon/eth/logs/eth__wallet.log`,
    );
    expect(text.indexOf(OTHER)).toBeLessThan(text.indexOf(WALLET));
  });
});
