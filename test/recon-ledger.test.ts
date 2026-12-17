import { describe, expect, test } from "bun:test";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import type { Address, LegRow, TokenAddress, TradeRecord, TxHash } from "../src/domain/types";
import {
  buildLedger,
  renderLedgerJsonl,
  summarizeLedger,
} from "../src/recon/ledger";

const WALLET = parseAddress("0x5b43453fce04b92e190f391a83136bfbecedefd1", "eth");
const WALLET2 = parseAddress("0x6c43453fce04b92e190f391a83136bfbecedefd2", "eth");
const TOKEN_A = "0x1111111111111111111111111111111111111111" as TokenAddress;
const TOKEN_B = "0x2222222222222222222222222222222222222222" as TokenAddress;
const TOKEN_C = "0x3333333333333333333333333333333333333333" as TokenAddress;
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as TokenAddress;

let txCounter = 0;

function nextHash(): TxHash {
  txCounter += 1;
  return parseTxHash(`0x${txCounter.toString(16).padStart(64, "0")}`, "eth");
}

function baseUnits(human: string, decimals = 18): bigint {
  const [whole, frac = ""] = human.split(".");
  const padded = (frac + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(padded || "0");
}

interface LegSpec {
  direction: "in" | "out";
  token: TokenAddress | null;
  symbol?: string | null;
  decimals?: number;
  amount: string;
  usdValue?: number | null;
}

interface TradeSpec {
  block?: number;
  hash?: TxHash;
  wallet?: Address;
  volumeUsd?: number | null;
  method?: string | null;
  side?: "buy" | "sell" | null;
  rawAmounts?: {
    direction: "in" | "out";
    token: TokenAddress | null;
    symbol?: string | null;
    decimals: number;
    amountBaseUnits: bigint;
    usdValue?: number | null;
  }[];
}

function makeTrade(
  ts: number,
  legs: LegSpec[],
  spec: TradeSpec = {},
): TradeRecord {
  const txHash = spec.hash ?? nextHash();
  const wallet = spec.wallet ?? WALLET;
  const blockNumber = spec.block ?? ts;
  const rows: LegRow[] = legs.map((leg) => {
    const decimals = leg.decimals ?? 18;
    return {
      network: "eth",
      wallet,
      txHash,
      blockNumber,
      blockTimestamp: ts,
      token: leg.token,
      symbol: leg.symbol ?? null,
      decimals,
      direction: leg.direction,
      amountBaseUnits: baseUnits(leg.amount, decimals),
      usdValue: leg.usdValue ?? null,
    };
  });
  if (spec.rawAmounts !== undefined) {
    for (const leg of spec.rawAmounts) {
      rows.push({
        network: "eth",
        wallet,
        txHash,
        blockNumber,
        blockTimestamp: ts,
        token: leg.token,
        symbol: leg.symbol ?? null,
        decimals: leg.decimals,
        direction: leg.direction,
        amountBaseUnits: leg.amountBaseUnits,
        usdValue: leg.usdValue ?? null,
      });
    }
  }
  const hasIn = rows.some((leg) => leg.direction === "in");
  const hasOut = rows.some((leg) => leg.direction === "out");
  return {
    network: "eth",
    wallet,
    txHash,
    blockNumber,
    blockTimestamp: ts,
    source: "blockscout",
    side: spec.side ?? null,
    method: spec.method ?? null,
    nonce: null,
    gasUsed: null,
    gasLimit: null,
    gasPrice: null,
    feeUsd: null,
    feeNative: null,
    pairing: hasIn && hasOut ? "paired" : hasIn || hasOut ? "partial" : "unknown",
    volumeUsd: spec.volumeUsd ?? null,
    legs: rows,
  };
}

describe("ledger FIFO and PnL", () => {
  test("consumes FIFO partial lots and leaves remaining cost basis", () => {
    const report = buildLedger([
      makeTrade(100, [{ direction: "in", token: TOKEN_A, amount: "10", usdValue: 100 }]),
      makeTrade(200, [{ direction: "in", token: TOKEN_A, amount: "5", usdValue: 100 }]),
      makeTrade(300, [{ direction: "out", token: TOKEN_A, amount: "12", usdValue: 180 }]),
    ]);

    expect(report.realizedPnl.total).toMatchObject({
      costBasisUsd: 140,
      proceedsUsd: 180,
      pnlUsd: 40,
      complete: true,
      disposals: 1,
    });
    expect(report.lots).toHaveLength(1);
    expect(report.lots[0]).toMatchObject({
      token: TOKEN_A,
      quantity: 3,
      costBasisUsd: 60,
      avgCostUsd: 20,
      openedTs: 200,
      costSource: "provided",
    });
    expect(report.openInventory[0]).toMatchObject({
      token: TOKEN_A,
      quantity: 3,
      costBasisUsd: 60,
      avgCostUsd: 20,
      openedTs: 200,
    });
    expect(report.positions).toHaveLength(1);
    expect(report.positions[0]).toMatchObject({
      token: TOKEN_A,
      status: "open",
      quantity: 3,
      costUsd: 60,
      pnlUsd: null,
      pnlUnavailableReason: "open_position",
    });
  });

  test("closes a buy to sell round trip with holding time and pnl percent", () => {
    const report = buildLedger([
      makeTrade(1_000, [{ direction: "in", token: TOKEN_A, amount: "10", usdValue: 100 }]),
      makeTrade(1_360, [{ direction: "out", token: TOKEN_A, amount: "10", usdValue: 150 }]),
    ]);

    expect(report.positions).toHaveLength(1);
    expect(report.positions[0]).toMatchObject({
      token: TOKEN_A,
      openTs: 1_000,
      closeTs: 1_360,
      holdingSeconds: 360,
      quantity: 10,
      costUsd: 100,
      proceedsUsd: 150,
      pnlUsd: 50,
      pnlPct: 50,
      matchedLegs: 2,
      status: "closed",
      pnlUnavailableReason: null,
    });
    expect(report.positions[0]!.matchedTxs).toHaveLength(2);
    expect(report.openInventory).toHaveLength(0);
    expect(report.lots).toHaveLength(0);
    expect(report.realizedPnl.byToken[TOKEN_A]).toMatchObject({
      pnlUsd: 50,
      pnlPct: 50,
      unpricedOutflows: 0,
      unmatchedOutflows: 0,
    });
  });

  test("tracks multiple token inventories independently", () => {
    const ledger = buildLedger([
      makeTrade(50, [{ direction: "in", token: TOKEN_A, amount: "10", usdValue: 100 }]),
      makeTrade(100, [
        { direction: "out", token: TOKEN_A, amount: "5", usdValue: 70 },
        { direction: "in", token: TOKEN_B, amount: "5", usdValue: 999 },
      ]),
    ]);

    expect(ledger.openInventory).toHaveLength(2);
    expect(ledger.openInventory.map((item) => item.token)).toEqual([TOKEN_A, TOKEN_B]);
    expect(ledger.openInventory[0]).toMatchObject({ token: TOKEN_A, quantity: 5, costBasisUsd: 50 });
    expect(ledger.openInventory[1]).toMatchObject({
      token: TOKEN_B,
      quantity: 5,
      costBasisUsd: 70,
      avgCostUsd: 14,
    });
    expect(ledger.lots.find((lot) => lot.token === TOKEN_B)?.costSource).toBe("swap_out_usd");
    expect(ledger.realizedPnl.byToken[TOKEN_A]).toMatchObject({
      pnlUsd: 20,
      costBasisUsd: 50,
      proceedsUsd: 70,
    });
    expect(ledger.realizedPnl.total.pnlUsd).toBe(20);
    expect(ledger.realizedPnl.total.complete).toBe(true);
  });

  test("paired swap assigns out USD as incoming cost and implied proceeds when out is unpriced", () => {
    const report = buildLedger([
      makeTrade(100, [{ direction: "in", token: TOKEN_A, amount: "10", usdValue: 100 }]),
      makeTrade(200, [
        { direction: "out", token: TOKEN_A, amount: "10", usdValue: null },
        { direction: "in", token: TOKEN_B, amount: "2", usdValue: 150 },
      ]),
    ]);

    expect(report.realizedPnl.byToken[TOKEN_A]?.pnlUsd).toBe(50);
    expect(report.lots).toHaveLength(1);
    expect(report.lots[0]).toMatchObject({
      token: TOKEN_B,
      quantity: 2,
      costBasisUsd: 150,
      avgCostUsd: 75,
      costSource: "provided",
    });
    expect(report.realizedPnl.total.pnlUsd).toBe(50);
  });
});

describe("ledger conservative USD rules", () => {
  test("missing cost basis leaves PnL null with an explicit unpriced outflow", () => {
    const report = buildLedger([
      makeTrade(100, [{ direction: "in", token: TOKEN_A, amount: "10", usdValue: null }]),
      makeTrade(200, [{ direction: "out", token: TOKEN_A, amount: "5", usdValue: 50 }]),
    ]);

    expect(report.realizedPnl.byToken[TOKEN_A]?.pnlUsd).toBeNull();
    expect(report.realizedPnl.byToken[TOKEN_A]?.pnlUnavailableReasons).toContain(
      "unknown_cost_basis",
    );
    expect(report.realizedPnl.total.pnlUsd).toBeNull();
    expect(report.realizedPnl.total.complete).toBe(false);
    expect(report.realizedPnl.total.pnlUnavailableReasons).toContain("unknown_cost_basis");
    expect(report.unpricedOutflows).toHaveLength(1);
    expect(report.unpricedOutflows[0]).toMatchObject({
      token: TOKEN_A,
      quantity: 5,
      costBasisUsd: null,
      proceedsUsd: 50,
      reasons: ["unknown_cost_basis"],
    });
    expect(report.positions[0]!.pnlUnavailableReason).toContain("unknown_cost_basis");
    expect(report.lots[0]).toMatchObject({
      costBasisUsd: null,
      avgCostUsd: null,
      costSource: "unknown",
    });
  });

  test("missing proceeds keeps PnL null and records the reason", () => {
    const report = buildLedger([
      makeTrade(100, [{ direction: "in", token: TOKEN_A, amount: "2", usdValue: 20 }]),
      makeTrade(150, [{ direction: "out", token: TOKEN_A, amount: "2", usdValue: null }]),
    ]);

    expect(report.positions[0]).toMatchObject({
      status: "closed",
      costUsd: 20,
      proceedsUsd: null,
      pnlUsd: null,
      pnlPct: null,
    });
    expect(report.positions[0]!.pnlUnavailableReason).toContain("missing_proceeds_usd");
    expect(report.unpricedOutflows[0]?.reasons).toEqual(["missing_proceeds_usd"]);
    expect(report.realizedPnl.total.pnlUsd).toBeNull();
    expect(report.realizedPnl.total.complete).toBe(false);
  });

  test("transfer_in never fabricates cost, but explicit usdValue including zero is honored", () => {
    const report = buildLedger([
      makeTrade(100, [{ direction: "in", token: TOKEN_A, amount: "5", usdValue: null }]),
      makeTrade(110, [{ direction: "in", token: TOKEN_B, amount: "5", usdValue: 0 }]),
      makeTrade(120, [{ direction: "in", token: TOKEN_C, amount: "4", usdValue: 24 }]),
    ]);

    const a = report.lots.find((lot) => lot.token === TOKEN_A)!;
    const b = report.lots.find((lot) => lot.token === TOKEN_B)!;
    const c = report.lots.find((lot) => lot.token === TOKEN_C)!;
    expect(a).toMatchObject({ costBasisUsd: null, avgCostUsd: null, costSource: "unknown" });
    expect(b).toMatchObject({ costBasisUsd: 0, avgCostUsd: 0, costSource: "provided" });
    expect(c).toMatchObject({ costBasisUsd: 24, avgCostUsd: 6, costSource: "provided" });
    const openA = report.openInventory.find((item) => item.token === TOKEN_A)!;
    expect(openA.costBasisUsd).toBeNull();
    const posA = report.positions.find((position) => position.token === TOKEN_A)!;
    expect(posA.pnlUnavailableReason).toContain("open_position");
    expect(posA.pnlUnavailableReason).toContain("unknown_cost_basis");
  });

  test("unmatched outflow is reported instead of dropping inventory below zero", () => {
    const report = buildLedger([
      makeTrade(100, [{ direction: "out", token: TOKEN_A, amount: "4", usdValue: 40 }]),
    ]);

    expect(report.unmatchedOutflows).toHaveLength(1);
    expect(report.unmatchedOutflows[0]).toMatchObject({
      token: TOKEN_A,
      quantity: 4,
      quantityBaseUnits: baseUnits("4").toString(),
      usdValue: 40,
      reason: "no_acquired_inventory",
    });
    expect(report.lots).toHaveLength(0);
    expect(report.openInventory).toHaveLength(0);
    expect(report.positions).toHaveLength(0);
    expect(report.realizedPnl.total).toMatchObject({
      pnlUsd: null,
      complete: false,
    });
    expect(report.realizedPnl.total.pnlUnavailableReasons).toContain("unmatched_outflows");
    expect(report.realizedPnl.unmatchedOutflows).toHaveLength(1);
    expect(report.realizedPnl.byToken[TOKEN_A]).toMatchObject({
      pnlUsd: null,
      unmatchedOutflows: 1,
    });
  });

  test("partial match splits a sale into realized disposal plus unmatched outflow", () => {
    const report = buildLedger([
      makeTrade(100, [{ direction: "in", token: TOKEN_A, amount: "2", usdValue: 20 }]),
      makeTrade(200, [{ direction: "out", token: TOKEN_A, amount: "3", usdValue: 30 }]),
    ]);

    expect(report.unmatchedOutflows).toHaveLength(1);
    expect(report.unmatchedOutflows[0]).toMatchObject({
      quantity: 1,
      token: TOKEN_A,
      usdValue: 10,
    });
    expect(report.positions).toHaveLength(1);
    expect(report.positions[0]).toMatchObject({
      status: "closed",
      quantity: 2,
      costUsd: 20,
      proceedsUsd: 20,
      pnlUsd: 0,
    });
    expect(report.lots).toHaveLength(0);
  });

  test("rejects mixed wallet/network scopes instead of cross-matching inventory", () => {
    const walletA = makeTrade(
      100,
      [{ direction: "in", token: TOKEN_A, amount: "2", usdValue: 20 }],
      { wallet: WALLET },
    );
    const walletB = makeTrade(
      200,
      [{ direction: "out", token: TOKEN_A, amount: "2", usdValue: 40 }],
      { wallet: WALLET2 },
    );
    expect(() => buildLedger([walletA, walletB])).toThrow(/one \(network, wallet\) scope/);
    expect(() => buildLedger([walletA], { wallet: WALLET2 })).toThrow(/wallet option/);
    const baseTrade: TradeRecord = { ...walletA, txHash: nextHash(), network: "base" };
    expect(() => buildLedger([walletA, baseTrade])).toThrow(/one \(network, wallet\) scope/);
    expect(() => buildLedger([walletA], { network: "base" })).toThrow(/network option/);
    expect(buildLedger([]).tradeCount).toBe(0);
  });
});

describe("ledger wrap/unwrap, invalid legs, sessions, period balances", () => {
  test("wrap/unwrap is marked non-trade and creates no position or PnL", () => {
    const report = buildLedger([
      makeTrade(100, [
        { direction: "out", token: null, symbol: "ETH", amount: "1", usdValue: 100 },
        { direction: "in", token: WETH, symbol: "WETH", amount: "1", usdValue: 100 },
      ]),
    ]);

    expect(report.nonTradeTrades).toHaveLength(1);
    expect(report.nonTradeTrades[0]).toMatchObject({
      action: "wrap_unwrap",
      reason: "wrap_unwrap_non_trade",
    });
    expect(report.positions).toHaveLength(0);
    expect(report.lots).toHaveLength(0);
    expect(report.realizedPnl.total.pnlUsd).toBe(0);
    expect(report.realizedPnl.total.complete).toBe(true);
    const session = report.sessionSummaries[0]!;
    expect(session.netTokenChanges["native:ETH"]?.quantity).toBe(-1);
    expect(session.netTokenChanges[WETH]?.quantity).toBe(1);
  });

  test("unknown decimals and zero amount legs are skipped with reasons; dust stays factual", () => {
    const report = buildLedger([
      makeTrade(
        100,
        [],
        {
          rawAmounts: [
            { direction: "in", token: TOKEN_A, decimals: 0, amountBaseUnits: 5n },
            { direction: "in", token: TOKEN_B, decimals: 18, amountBaseUnits: 0n },
            {
              direction: "in",
              token: TOKEN_C,
              decimals: 18,
              amountBaseUnits: 1n,
              usdValue: 0,
            },
          ],
        },
      ),
    ]);

    expect(report.skippedLegs).toHaveLength(2);
    expect(report.skippedLegs[0]).toMatchObject({
      token: TOKEN_A,
      reason: "unknown_decimals",
    });
    expect(report.skippedLegs[1]).toMatchObject({
      token: TOKEN_B,
      reason: "amount_unknown",
    });
    expect(report.lots).toHaveLength(1);
    expect(report.lots[0]).toMatchObject({
      token: TOKEN_C,
      quantityBaseUnits: "1",
      costBasisUsd: 0,
    });
    const session = report.sessionSummaries[0]!;
    expect(session.netTokenChanges[TOKEN_A]).toBeUndefined();
    expect(session.netTokenChanges[TOKEN_C]?.quantity).toBe(1e-18);
  });

  test("same-block sessions group transactions and net token changes", () => {
    const report = buildLedger([
      makeTrade(
        500,
        [{ direction: "in", token: TOKEN_A, amount: "2", usdValue: 20 }],
        { block: 500, volumeUsd: 20, wallet: WALLET },
      ),
      makeTrade(
        510,
        [{ direction: "out", token: TOKEN_A, amount: "1", usdValue: 10 }],
        { block: 500, volumeUsd: 30, wallet: WALLET },
      ),
      makeTrade(
        520,
        [{ direction: "in", token: TOKEN_B, amount: "1", usdValue: null }],
        { block: 501, volumeUsd: null, wallet: WALLET },
      ),
    ]);

    expect(report.sessionSummaries).toHaveLength(2);
    const first = report.sessionSummaries.find(
      (session) => session.wallet === WALLET && session.blockNumber === 500,
    )!;
    expect(first).toMatchObject({
      txCount: 2,
      firstTs: 500,
      lastTs: 510,
      volumeUsd: 50,
    });
    expect(first.txHashes).toHaveLength(2);
    expect(first.netTokenChanges[TOKEN_A]).toMatchObject({
      token: TOKEN_A,
      quantity: 1,
      quantityBaseUnits: baseUnits("1").toString(),
    });
    const second = report.sessionSummaries.find(
      (session) => session.wallet === WALLET && session.blockNumber === 501,
    )!;
    expect(second.volumeUsd).toBeNull();
    const otherReport = buildLedger([
      makeTrade(
        530,
        [{ direction: "in", token: TOKEN_A, amount: "1", usdValue: 10 }],
        { block: 500, volumeUsd: 10, wallet: WALLET2 },
      ),
    ]);
    expect(otherReport.sessionSummaries).toHaveLength(1);
    expect(otherReport.sessionSummaries[0]).toMatchObject({
      wallet: WALLET2,
      blockNumber: 500,
      txCount: 1,
    });
  });

  test("period balances replay as-of timestamp with mark value only when USD is known", () => {
    const trades = [
      makeTrade(100, [{ direction: "in", token: TOKEN_A, amount: "10", usdValue: 100 }]),
      makeTrade(150, [{ direction: "in", token: TOKEN_B, amount: "2", usdValue: null }]),
      makeTrade(200, [{ direction: "out", token: TOKEN_A, amount: "4", usdValue: 60 }]),
      makeTrade(250, [{ direction: "in", token: TOKEN_A, amount: "5", usdValue: 100 }]),
    ];

    expect(buildLedger(trades).periodBalances).toEqual([]);
    expect(buildLedger(trades).asOf).toBeNull();

    const early = buildLedger(trades, { asOf: 175 });
    expect(early.asOf).toBe(175);
    expect(early.periodBalances).toHaveLength(2);
    const earlyA = early.periodBalances.find((row) => row.token === TOKEN_A)!;
    const earlyB = early.periodBalances.find((row) => row.token === TOKEN_B)!;
    expect(earlyA).toMatchObject({
      quantity: 10,
      markValueUsd: 100,
      markSource: "last_leg_usd",
    });
    expect(earlyB).toMatchObject({
      quantity: 2,
      markValueUsd: null,
      markSource: null,
    });
    expect(early.openInventory.find((row) => row.token === TOKEN_A)?.quantity).toBe(11);

    const middle = buildLedger(trades, { asOf: 225 });
    const middleA = middle.periodBalances.find((row) => row.token === TOKEN_A)!;
    expect(middleA.quantity).toBe(6);
    expect(middleA.markValueUsd).toBe(90);
  });
});

describe("ledger determinism, identity, and summary", () => {
  test("sorted input and token identity by address produce identical deterministic output", () => {
    const t1 = makeTrade(
      200,
      [{ direction: "in", token: TOKEN_A, symbol: "FAKE_USDC", amount: "2", usdValue: null }],
      { hash: parseTxHash(`0x${"b".repeat(64)}`, "eth") },
    );
    const t2 = makeTrade(
      100,
      [{ direction: "in", token: TOKEN_A, symbol: "OTHER", amount: "3", usdValue: 30 }],
      { hash: parseTxHash(`0x${"a".repeat(64)}`, "eth") },
    );
    const forward = buildLedger([t2, t1]);
    const reversed = buildLedger([t1, t2]);
    expect(JSON.stringify(forward)).toBe(JSON.stringify(reversed));
    expect(renderLedgerJsonl([forward, reversed]).trimEnd().split("\n")).toHaveLength(2);
    expect(forward.lots).toHaveLength(2);
    expect(forward.lots[0]).toMatchObject({
      token: TOKEN_A,
      quantity: 3,
      costBasisUsd: 30,
      openedTs: 100,
    });
    expect(forward.lots[0]!.symbol).toBe("OTHER");
    expect(forward.lots[1]).toMatchObject({
      token: TOKEN_A,
      quantity: 2,
      costBasisUsd: null,
      openedTs: 200,
    });
    expect(forward.openInventory).toHaveLength(1);
    expect(forward.openInventory[0]).toMatchObject({
      token: TOKEN_A,
      quantity: 5,
      costBasisUsd: null,
      openedTs: 100,
    });
    expect(forward.unpricedOutflows).toHaveLength(0);
  });

  test("summarizeLedger aggregates complete and incomplete reports", () => {
    const complete = buildLedger([
      makeTrade(100, [{ direction: "in", token: TOKEN_A, amount: "10", usdValue: 100 }]),
      makeTrade(200, [{ direction: "out", token: TOKEN_A, amount: "10", usdValue: 130 }]),
    ], { wallet: WALLET });
    const incomplete = buildLedger(
      [
        makeTrade(
          100,
          [{ direction: "out", token: TOKEN_B, amount: "1", usdValue: 10 }],
          { wallet: WALLET2 },
        ),
      ],
      { wallet: WALLET2 },
    );

    const single = summarizeLedger(complete);
    expect(single).toMatchObject({
      network: "eth",
      wallets: 1,
      trades: 2,
      closedPositions: 1,
      openPositions: 0,
      realizedPnlUsd: 30,
      realizedPnlComplete: true,
      unmatchedOutflows: 0,
    });
    expect(single.perWallet[0]).toMatchObject({
      wallet: WALLET,
      realizedPnlUsd: 30,
      closedPositions: 1,
    });

    const combined = summarizeLedger([complete, incomplete]);
    expect(combined).toMatchObject({
      wallets: 2,
      trades: 3,
      closedPositions: 1,
      realizedPnlUsd: null,
      realizedPnlComplete: false,
      unmatchedOutflows: 1,
    });
    expect(combined.perWallet).toHaveLength(2);
    expect(combined.perWallet[1]).toMatchObject({
      wallet: WALLET2,
      realizedPnlComplete: false,
    });
  });
});
