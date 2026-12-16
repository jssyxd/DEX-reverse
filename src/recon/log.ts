/**
 * Per-wallet and per-chain transaction logs, modeled on the OKX simulation
 * log template. Output is deterministic for a given store, meta, and clock.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CHAIN_NAMES } from "../chains";
import { candidateId } from "../domain/ids";
import type { Address, LegRow, Network, TradeRecord } from "../domain/types";
import { formatHumanAmount } from "../export/tx-csv";
import type { Store } from "../store/store";

export interface WalletLogMeta {
  sinceSec: number;
  untilSec: number;
  generatedAtSec?: number;
  source?: string;
}

export interface WalletLogResult {
  path: string;
  lines: number;
  events: number;
}

export interface ChainSummaryRow {
  wallet: string;
  rank: number;
  events: number;
  oldestTs: number | null;
  newestTs: number | null;
  classification?: string;
  confidence?: number;
  logFile?: string;
}

export interface ChainSummaryMeta {
  network: Network;
  target: number;
  generatedAtSec: number;
  sinceSec: number;
  untilSec: number;
}

const DEFAULT_SOURCE = "DEX-reverse (GeckoTerminal + Blockscout/public RPC)";
const RULE = "=".repeat(60);

function isoUtc(sec: number): string {
  return new Date(sec * 1000).toISOString();
}

function formatTimestamp(sec: number): string {
  const iso = isoUtc(sec);
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)} UTC`;
}

function formatUsd(value: number | null): string {
  return value === null ? "-" : value.toFixed(2);
}

function formatLeg(leg: LegRow): string {
  const token = leg.symbol || (leg.token ?? "native");
  const amount = formatHumanAmount(leg.amountBaseUnits, leg.decimals);
  return `${leg.direction} token=${token} amount=${amount} usd=${formatUsd(leg.usdValue)}`;
}

function formatTradeLine(trade: TradeRecord, wallet: Address): string {
  const hasLegs = trade.legs.length > 0;
  const kind = hasLegs ? "[成交]" : "[交易]";
  const legs = hasLegs ? trade.legs.map(formatLeg).join(" ; ") : "legs=-";
  const feeNative = trade.feeNative === null ? "-" : trade.feeNative.toString();
  const feeUsd = formatUsd(trade.feeUsd);
  const walletLabel =
    wallet.length > 10 ? `${wallet.slice(0, 6)}...${wallet.slice(-4)}` : wallet;
  const parts = [
    `[${formatTimestamp(trade.blockTimestamp)}] ${kind} ${trade.network} ${walletLabel}`,
    `tx=${trade.txHash}`,
    `block=${trade.blockNumber}`,
    `method=${trade.method ?? "-"}`,
    `side=${trade.side ?? "-"}`,
    `pairing=${trade.pairing}`,
    legs,
    `fee=${feeNative}/${feeUsd}`,
    `source=${trade.source}`,
  ];
  return `${parts[0]} | ${parts.slice(1).join(" | ")}`;
}

function headerLines(
  title: string,
  source: string,
  sinceSec: number,
  untilSec: number,
  generatedAtSec: number,
): string[] {
  return [
    RULE,
    title,
    `数据源: ${source}`,
    `统计窗口目标: ${isoUtc(sinceSec)} 至 ${isoUtc(untilSec)}`,
    `数据抓取时刻(UTC): ${isoUtc(generatedAtSec)}`,
    RULE,
  ];
}

/** Render one wallet's full transaction log. */
export function renderWalletLog(
  store: Store,
  network: Network,
  wallet: Address,
  meta: WalletLogMeta,
): string {
  const generatedAtSec = meta.generatedAtSec ?? Math.floor(Date.now() / 1000);
  const source = meta.source ?? DEFAULT_SOURCE;
  const trades = store.listTradesInWindow(
    network,
    wallet,
    meta.sinceSec,
    meta.untilSec,
  );
  const verdict = store.getVerdict(candidateId(network, wallet));

  const legCount = trades.reduce((sum, trade) => sum + trade.legs.length, 0);
  const paired = trades.filter((trade) => trade.pairing === "paired").length;
  const partial = trades.filter((trade) => trade.pairing === "partial").length;
  const unknown = trades.filter((trade) => trade.pairing === "unknown").length;
  const priced = trades.filter(
    (trade) =>
      trade.volumeUsd !== null || trade.legs.some((leg) => leg.usdValue !== null),
  ).length;

  const oldest = trades[0]?.blockTimestamp ?? null;
  const newest = trades[trades.length - 1]?.blockTimestamp ?? null;
  const range =
    oldest === null || newest === null
      ? "-"
      : `${formatTimestamp(oldest)} 至 ${formatTimestamp(newest)}`;

  const lines: string[] = [
    ...headerLines(
      `链上交易逆向日志 — ${CHAIN_NAMES[network]} (${network}) 钱包 ${wallet}`,
      source,
      meta.sinceSec,
      meta.untilSec,
      generatedAtSec,
    ),
    "",
    "【口径说明】",
    "- 时间均为 UTC。",
    "- [成交] = 含代币移动的交易；[交易] = 无代币移动的交易。",
    "- 数量为可读格式；USD 可为空，显示为 -。",
    "",
    "【交易统计】",
    `交易笔数: ${trades.length}`,
    `代币移动笔数: ${legCount}`,
    `配对: ${paired} / 部分: ${partial} / 未知: ${unknown}`,
    `有USD估值笔数: ${priced}`,
    `时间范围: ${range}`,
  ];

  if (verdict) {
    lines.push(`分类结论: ${verdict.classification} confidence ${verdict.confidence.toFixed(2)}`);
    for (const item of verdict.evidence) {
      lines.push(`  - ${item.note}`);
    }
  } else {
    lines.push("分类结论: 未分类");
  }

  lines.push("", "【逐笔交易流水】", "----");
  for (const trade of trades) {
    lines.push(formatTradeLine(trade, wallet));
  }

  return lines.join("\n") + "\n";
}

/** Render one wallet's log and write it to `outPath`. */
export function writeWalletLog(
  store: Store,
  network: Network,
  wallet: Address,
  meta: WalletLogMeta,
  outPath: string,
): WalletLogResult {
  const content = renderWalletLog(store, network, wallet, meta);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, content, "utf8");
  const lines = content.split("\n").filter((line) => line !== "").length;
  const events = store.listTradesInWindow(
    network,
    wallet,
    meta.sinceSec,
    meta.untilSec,
  ).length;
  return { path: outPath, lines, events };
}

/** Render the per-chain summary log listing every wallet's manifest row. */
export function renderChainSummaryLog(
  rows: ChainSummaryRow[],
  meta: ChainSummaryMeta,
): string {
  const totalEvents = rows.reduce((sum, row) => sum + row.events, 0);
  const lines: string[] = [
    ...headerLines(
      `链上交易逆向日志汇总 — ${CHAIN_NAMES[meta.network]} (${meta.network}) | 目标 Tier ${meta.target}`,
      DEFAULT_SOURCE,
      meta.sinceSec,
      meta.untilSec,
      meta.generatedAtSec,
    ),
    "",
    "【统计】",
    `钱包数: ${rows.length}`,
    `交易事件总数: ${totalEvents}`,
    "",
    "【钱包清单】",
    "rank | wallet | events | oldest | newest | classification | confidence | logFile",
  ];

  for (const row of rows) {
    const oldest = row.oldestTs === null ? "-" : formatTimestamp(row.oldestTs);
    const newest = row.newestTs === null ? "-" : formatTimestamp(row.newestTs);
    const classification = row.classification ?? "-";
    const confidence = row.confidence === undefined ? "-" : row.confidence.toFixed(2);
    const logFile = row.logFile ?? "-";
    lines.push(
      [
        row.rank,
        row.wallet,
        row.events,
        oldest,
        newest,
        classification,
        confidence,
        logFile,
      ].join(" | "),
    );
  }

  return lines.join("\n") + "\n";
}
