/**
 * Check that the engine can screen each chain, end to end.
 *
 * For every chain the registry names, this runs the real stages against the
 * real sources and reports what came back. A chain that cannot be screened
 * is reported as such, with the reason, rather than skipped.
 */
import { Store } from "../src/store/store";
import { GeckoTerminal } from "../src/sources/adapters";
import { ChainHistory } from "../src/sources/chain-history";
import { GeckoTerminalPrice } from "../src/sources/price";
import { DiscoverStage } from "../src/stages/discover";
import { HistoryStage } from "../src/stages/history";
import { ClassifyStage } from "../src/stages/classify";
import { parseAddress } from "../src/domain/ids";
import { CHAIN_NAMES, NETWORKS, RPC_HISTORY_NETWORKS } from "../src/chains";
import type { Network } from "../src/domain/types";

const POOLS_PER_CHAIN = 2;
const TOP_N = 3;
const MAX_PAGES = 2;

async function main(): Promise<void> {
  const only = process.argv[2];
  const chains = only ? [only as Network] : [...NETWORKS];

  for (const network of chains) {
    const store = Store.open(":memory:");
    const prices = new GeckoTerminalPrice();
    const gecko = new GeckoTerminal(prices);
    const chainHistory = new ChainHistory(store);
    const discover = new DiscoverStage(store, gecko, gecko);
    const history = new HistoryStage(store, chainHistory, chainHistory, prices);
    const classify = new ClassifyStage(store);

    const name = CHAIN_NAMES[network] ?? network;
    try {
      const summary = await discover.run({
        networks: [network],
        poolPages: 1,
        maxPools: POOLS_PER_CHAIN,
        topN: TOP_N,
      });
      const found = summary[0];
      console.log(
        `\n${name} (${network}): ${found?.poolsScanned ?? 0} pools, ${found?.tradesSeen ?? 0} trades, ${found?.candidatesFound ?? 0} wallets`,
      );

      const top = discover.top(network, TOP_N);
      if (top.length === 0) {
        console.log("  no candidates found");
        store.close();
        continue;
      }

      for (const candidate of top) {
        let historyNote = "";
        try {
          const h = await history.run(network, candidate.address, {
            maxPages: MAX_PAGES,
            maxTransactions: 200,
          });
          const verdict = classify.run(network, candidate.address);
          historyNote = `${h.tradesStored} trades, ${h.pairedTrades} paired, ${h.unpricedTrades} unpriced -> ${verdict.classification}`;
        } catch (error) {
          historyNote = `history failed: ${(error as Error).message.slice(0, 90)}`;
        }
        console.log(`  ${candidate.address} ${historyNote}`);
      }
    } catch (error) {
      console.log(`\n${name} (${network}): FAILED ${(error as Error).message.slice(0, 120)}`);
    }
    store.close();
  }

  console.log(
    `\nchains with a public RPC history path: ${RPC_HISTORY_NETWORKS.join(", ")}`,
  );
}

await main();
