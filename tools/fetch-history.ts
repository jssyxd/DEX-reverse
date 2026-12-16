/**
 * Fetch the history of many wallets at once.
 *
 * The engine fetches one wallet at a time. A fit over a labelled set needs
 * many wallets, so this runs several wallets side by side and reports the
 * features of each.
 */
import { writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { Blockscout } from "../src/sources/blockscout";
import { walletTransactions } from "./harvest";
import { labelFromStructure, structureOf } from "./relabel";
import { HistoryStage } from "../src/stages/history";
import { Store } from "../src/store/store";
import { computeFeatures } from "../src/stages/features";
import { recordPoolTrade } from "../src/stages/discover";
import { poolKey } from "../src/domain/ids";
import type { Network } from "../src/domain/types";

const NETWORK = "eth" as Network;
const CONCURRENCY = 6;
const HISTORY_PAGES = 5;

interface ScanCache {
  tradesByWallet: Record<
    string,
    Array<{
      txHash: string;
      timestamp: number;
      kind: "buy" | "sell";
      fromToken: string;
      toToken: string;
      fromAmount: string;
      toAmount: string;
      volumeUsd: number;
      blockNumber: number;
      fromPriceUsd: number;
      toPriceUsd: number;
    }>
  >;
}

const scan = JSON.parse(readFileSync("tools/scan-cache.json", "utf8")) as ScanCache;
// The labels come from the collection run. The structure is read again
// here, so the label can be re-derived from it without trusting a second
// run of the rule.
const labels = JSON.parse(readFileSync("tools/labels-only.json", "utf8")) as any[];
const labelled = { wallets: labels };

const store = Store.open(":memory:");
const blockscout = new Blockscout();
const history = new HistoryStage(store, blockscout, blockscout, blockscout);

// The pool trades are seeded first, the same way the discovery stage seeds
// them, so a wallet whose trades route through a helper contract still has
// paired trades.
for (const wallet of labelled.wallets) {
  const trades = scan.tradesByWallet[wallet.address] ?? [];
  for (const trade of trades) {
    if (trade.fromPriceUsd > 0) {
      store.setTokenPrice(NETWORK, trade.fromToken as `0x${string}`, trade.fromPriceUsd);
    }
    if (trade.toPriceUsd > 0) {
      store.setTokenPrice(NETWORK, trade.toToken as `0x${string}`, trade.toPriceUsd);
    }
    recordPoolTrade(store, NETWORK, {
      network: NETWORK,
      pool: poolKey("0x0"),
      wallet: wallet.address as `0x${string}`,
      txHash: trade.txHash as `0x${string}`,
      blockNumber: trade.blockNumber,
      blockTimestamp: trade.timestamp,
      kind: trade.kind,
      fromToken: trade.fromToken as `0x${string}`,
      toToken: trade.toToken as `0x${string}`,
      fromAmountBaseUnits: BigInt(trade.fromAmount.split(".")[0] ?? "0"),
            fromPriceUsd: trade.fromPriceUsd ?? 0,
      toPriceUsd: trade.toPriceUsd ?? 0,
            fromDecimals: 0,
      toDecimals: 0,
      volumeUsd: trade.volumeUsd,
    });
  }
}

const results: any[] = [];
const queue = [...labelled.wallets];

async function worker(): Promise<void> {
  for (;;) {
    const wallet = queue.shift();
    if (!wallet) return;
    let structure = wallet.structure;
    try {
      const transactions = await walletTransactions(wallet.address, 50);
      structure = structureOf(transactions);
    } catch {
      // The label stays as it was collected when the structure cannot be
      // read again.
    }
    try {
      await history.run(NETWORK, wallet.address, {
        maxPages: HISTORY_PAGES,
        maxTransactions: 400,
      });
    } catch (error) {
      console.error(`${wallet.address}: history failed (${(error as Error).message.slice(0, 70)})`);
      continue;
    }
    const trades = store.listTrades(NETWORK, wallet.address);
    const computed = computeFeatures(trades);
    const judgement = labelFromStructure(structure);
    results.push({
      address: wallet.address,
      label: judgement?.label ?? wallet.label,
      reason: judgement?.reason ?? wallet.reason,
      structure,
      features: {
        tradeCount: computed.tradeCount,
        intervalCv: computed.intervalCv,
        sizeCv: computed.sizeCv,
        sizeConcentration: computed.sizeConcentration,
        hourEntropy: computed.hourOfDayEntropy,
        maxIdleHours: computed.maxIdleHours,
        tradesPerDay: computed.tradesPerDay,
        medianIntervalMs: computed.medianIntervalMs,
        medianTradeUsd: computed.medianTradeUsd,
        sampleSpanSeconds: computed.sampleSpanSeconds,
        pairedTradeCount: computed.pairedTradeCount,
        gasPriceCv: computed.gasPriceCv,
        methodDiversity: computed.methodDiversity,
      },
    });
    console.error(
      `${wallet.address} ${wallet.label}: ${computed.tradeCount} trades, ${computed.pairedTradeCount} paired`,
    );
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

await writeFile(
  "tools/labelled-wallets.json",
  JSON.stringify({ ...labelled, wallets: results }, null, 2),
);
console.error(`wrote tools/labelled-wallets.json with ${results.length} wallets`);
