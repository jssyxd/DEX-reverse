#!/usr/bin/env bun
/**
 * The command line. A thin shell over the three stages.
 *
 * Every command reads the same SQLite file, so one command leaves the next
 * one with what it needs.
 */
import { parseAddress } from "./domain/ids";
import { isNetwork, NETWORKS } from "./domain/types";
import type { Network } from "./domain/types";
import { CHAIN_NAMES } from "./chains";
import { ChainHistory } from "./sources/chain-history";
import { GeckoTerminal } from "./sources/adapters";
import { GeckoTerminalPrice } from "./sources/price";
import { Store } from "./store/store";
import { ClassifyStage } from "./stages/classify";
import { DiscoverStage } from "./stages/discover";
import { HistoryStage } from "./stages/history";
import { exportWalletCsv } from "./export/tx-csv";

interface Args {
  command: string;
  flags: Map<string, string>;
  positional: string[];
}

function parseArgs(argv: string[]): Args {
  const [command = "help", ...rest] = argv;
  const flags = new Map<string, string>();
  const positional: string[] = [];

  for (let index = 0; index < rest.length; index++) {
    const token = rest[index];
    if (token === undefined) continue;
    if (token.startsWith("--")) {
      const name = token.slice(2);
      const next = rest[index + 1];
      if (next === undefined || next.startsWith("--")) {
        flags.set(name, "true");
      } else {
        flags.set(name, next);
        index += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, flags, positional };
}

function flagInt(args: Args, name: string, fallback: number): number {
  const raw = args.flags.get(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`--${name} must be a number, got ${raw}`);
  }
  return value;
}

function flagNetworks(args: Args): Network[] {
  const raw = args.flags.get("networks") ?? args.flags.get("network") ?? "eth";
  const names = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  for (const name of names) {
    if (!isNetwork(name)) {
      throw new Error(`unknown network ${name}. Known: ${NETWORKS.join(", ")}`);
    }
  }
  return names as Network[];
}

function flagNetwork(args: Args): Network {
  return flagNetworks(args)[0] ?? "eth";
}

function requireAddress(args: Args, command: string): string {
  const address = args.positional[0];
  if (!address) throw new Error(`${command} needs a wallet address`);
  return address;
}

const USAGE = `dex-reverse, a keyless on-chain wallet screener for DEX activity.

  discover    Scan the busiest pools of a network and rank the wallets trading in them.
  history     Fetch every trade of one wallet and store it.
  classify    Judge one wallet as human or program trading, with the evidence.
  pipeline    Discover, then fetch and judge the top wallets.
  candidates  Print the ranked wallets found so far.

Options
  --db PATH            SQLite file. Default ./dex.db
  --networks LIST      Comma separated. Default eth
                       Known:   
                         eth bsc base arbitrum polygon_pos optimism avax zksync scroll linea celo
  --pool-pages N       Pool pages to read per network. Default 1
  --max-pools N        Pools to read per network. Default 10
  --top-n N            Wallets to keep per network. Default 20
  --max-pages N        Pages per wallet stream. Default 6
  --max-tx N           Transactions per wallet. Default 300

Examples
  bun run src/cli.ts discover --networks eth --pool-pages 2 --top-n 30
  bun run src/cli.ts history 0x5b43453fce04b92e190f391a83136bfbecedefd1
  bun run src/cli.ts classify 0x5b43453fce04b92e190f391a83136bfbecedefd1
  bun run src/cli.ts export 0x5b43453fce04b92e190f391a83136bfbecedefd1 --networks eth --out ./exports
`;

function formatUsd(value: number): string {
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = args.flags.get("db") ?? "./dex.db";
  const store = Store.open(dbPath);

  const prices = new GeckoTerminalPrice();
  const gecko = new GeckoTerminal(prices);
  const chainHistory = new ChainHistory(store);
  const discover = new DiscoverStage(store, gecko, gecko);
  const history = new HistoryStage(store, chainHistory, chainHistory, prices);
  const classify = new ClassifyStage(store);

  try {
    switch (args.command) {
      case "discover": {
        const summaries = await discover.run({
          networks: flagNetworks(args),
          poolPages: flagInt(args, "pool-pages", 1),
          topN: flagInt(args, "top-n", 20),
        });
        for (const summary of summaries) {
          console.log(
            `${summary.network}: ${summary.poolsScanned} pools read, ${summary.poolsFailed} skipped, ${summary.tradesSeen} trades, ${summary.candidatesFound} wallets, ${summary.multiPoolAddresses} in more than one pool`,
          );
          for (const reason of summary.failureReasons.slice(0, 3)) {
            console.log(`  skipped a pool: ${reason.slice(0, 120)}`);
          }
        }
        break;
      }

      case "history": {
        const network = flagNetwork(args);
        const summary = await history.run(network, parseAddress(requireAddress(args, "history"), network), {
          maxPages: flagInt(args, "max-pages", 6),
          maxTransactions: flagInt(args, "max-tx", 300),
        });
        console.log(
          `${summary.wallet}: ${summary.tradesStored} trades, ${summary.pairedTrades} paired, ${summary.partialTrades} partial, ${summary.unpricedTrades} without a USD value`,
        );
        break;
      }

      case "classify": {
        const network = flagNetwork(args);
        const verdict = classify.run(network, parseAddress(requireAddress(args, "classify"), network));
        console.log(
          `${verdict.address}  ${verdict.classification}  confidence ${verdict.confidence.toFixed(2)}`,
        );
        for (const item of verdict.evidence) console.log(`  - ${item.note}`);
        for (const hypothesis of verdict.ruleHypotheses) {
          console.log(`  rule: ${hypothesis.rule} (match ${(hypothesis.matchRate * 100).toFixed(0)}%)`);
        }
        break;
      }

      case "candidates": {
        const network = flagNetwork(args);
        for (const candidate of discover.top(network, flagInt(args, "top-n", 20))) {
          console.log(
            `${String(candidate.rank).padStart(3)}  ${candidate.address}  ${candidate.tradeCount} trades  ${formatUsd(candidate.totalVolumeUsd)}  ${candidate.distinctPools} pools`,
          );
        }
        break;
      }

      case "export": {
        const network = flagNetwork(args);
        const wallet = parseAddress(requireAddress(args, "export"), network);
        const outDir = args.flags.get("out") ?? "./exports";
        const result = await exportWalletCsv(store, network, wallet, outDir);
        console.log(`${result.path} (${result.rows} rows)`);
        break;
      }

      case "pipeline": {
        const networks = flagNetworks(args);
        const topN = flagInt(args, "top-n", 10);

        for (const network of networks) {
          const [summary] = await discover.run({
            networks: [network],
            poolPages: flagInt(args, "pool-pages", 1),
            maxPools: flagInt(args, "max-pools", 10),
            topN,
          });
          if (!summary) continue;
          console.log(
            `${network}: ${summary.poolsScanned} pools, ${summary.tradesSeen} trades, ${summary.candidatesFound} wallets`,
          );

          for (const candidate of discover.top(network, topN)) {
            await history.run(network, candidate.address, {
              maxPages: flagInt(args, "max-pages", 6),
              maxTransactions: flagInt(args, "max-tx", 300),
            });
            const verdict = classify.run(network, candidate.address);
            console.log(
              `  ${candidate.address}  ${verdict.classification.padEnd(12)}  confidence ${verdict.confidence.toFixed(2)}  ${verdict.evidence[0].note}`,
            );
          }
        }
        break;
      }

      default:
        console.log(USAGE);
    }
  } finally {
    store.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
