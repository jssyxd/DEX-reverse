/**
 * Recon orchestrator CLI for the deep on-chain wallet recon pipeline.
 *
 * Commands: discover, history, classify, log. Data lands under the caller's
 * output directory; one summary JSON line goes to stdout on success.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BLOCKSCOUT_HOSTS, isNetwork, NETWORKS, type Network } from "../src/chains";
import { candidateId, parseAddress } from "../src/domain/ids";
import type { Address } from "../src/domain/types";
import { discoverTiers, persistDiscoveredTrades } from "../src/recon/discover";
import { discoverHolderTiers } from "../src/recon/holders";
import {
  fetchWalletWindow,
  type DeepHistoryOptions,
  type WalletCoverage,
} from "../src/recon/history";
import {
  renderChainSummaryLog,
  writeWalletLog,
  type ChainSummaryRow,
} from "../src/recon/log";
import { ChainHistory } from "../src/sources/chain-history";
import { GeckoTerminalPrice } from "../src/sources/price";
import { ClassifyStage } from "../src/stages/classify";
import { Store } from "../src/store/store";

class CliError extends Error {}

const DEFAULT_HOLDER_TOKENS = [
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", // WETH
  "0x514910771af9ca656af840dff83e8264ecf986ca", // LINK
  "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984", // UNI
];

const USAGE = `Usage: bun run tools/recon.ts <command> [flags]

Commands:
  discover --network <net> --out <dir> [--source pools|holders]
           [--max-pools <n>] [--db <path>]
           [--targets 10,100,1000,2000] [--min-interval-ms <n>]
           [--holder-tokens <csv>] [--holder-pages 4]
  history  --network <net> --addresses-file <path> --db <path> --out <dir>
           [--since-days 730] [--max-flow-pages 20] [--max-tx-pages 20]
           [--max-records <n>] [--limit <n>] [--offset <n>]
           [--max-seconds <n>] [--concurrency <n>] [--price-budget 12]
           [--force]
  classify --network <net> --addresses-file <path> --db <path> [--limit <n>]
  log      --network <net> --addresses-file <path> --db <path> --out <dir>
           [--since-days 730] [--tier <n>] [--limit <n>] [--offset <n>]

Common:
  --help   Print this usage and exit 0.
`;

interface ParsedArgs {
  command: string | null;
  flags: Record<string, string>;
  help: boolean;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  let command: string | null = null;
  const flags: Record<string, string> = {};
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      let name: string;
      let value: string;
      if (eq !== -1) {
        name = token.slice(2, eq);
        value = token.slice(eq + 1);
      } else {
        name = token.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          if (name === "force") {
            flags[name] = "true";
            continue;
          }
          throw new CliError(`missing value for --${name}`);
        }
        value = next;
        i += 1;
      }
      if (name === "") throw new CliError("empty flag name");
      flags[name] = value;
      continue;
    }
    if (command === null) {
      command = token;
      continue;
    }
    throw new CliError(`unexpected argument: ${token}`);
  }

  return { command, flags, help };
}

/**
 * Read wallet addresses: one per line, trimmed, blank and `#` lines skipped,
 * optional limit takes the first N valid lines; order preserved.
 */
export function readAddressesFile(
  path: string,
  limit?: number,
  offset = 0,
): string[] {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new CliError("limit must be a non-negative integer");
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new CliError("offset must be a non-negative integer");
  }
  const content = readFileSync(path, "utf8");
  const all: string[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    all.push(line);
  }
  return all.slice(offset, limit === undefined ? undefined : offset + limit);
}

function assertKnownFlags(flags: Record<string, string>, allowed: string[]): void {
  for (const name of Object.keys(flags)) {
    if (!allowed.includes(name)) throw new CliError(`unknown flag --${name}`);
  }
}

function requiredFlag(flags: Record<string, string>, name: string): string {
  const value = flags[name];
  if (value === undefined || value === "") {
    throw new CliError(`missing required flag --${name}`);
  }
  return value;
}

function parseIntegerValue(raw: string, label: string): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new CliError(`${label} must be an integer`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) {
    throw new CliError(`${label} is out of range`);
  }
  return value;
}

function intFlag(
  flags: Record<string, string>,
  name: string,
  options: { fallback?: number; min?: number } = {},
): number {
  const raw = flags[name];
  if (raw === undefined) {
    if (options.fallback !== undefined) return options.fallback;
    return parseIntegerValue(requiredFlag(flags, name), `--${name}`);
  }
  const value = parseIntegerValue(raw, `--${name}`);
  const min = options.min;
  if (min !== undefined && value < min) {
    throw new CliError(`--${name} must be >= ${min}`);
  }
  return value;
}

function optionalIntFlag(flags: Record<string, string>, name: string, min = 0): number | undefined {
  if (flags[name] === undefined) return undefined;
  return intFlag(flags, name, { min });
}

function numberFlag(
  flags: Record<string, string>,
  name: string,
  options: { min?: number } = {},
): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new CliError(`--${name} must be a number`);
  if (options.min !== undefined && value < options.min) {
    throw new CliError(`--${name} must be >= ${options.min}`);
  }
  return value;
}

function requireNetwork(flags: Record<string, string>): Network {
  const raw = requiredFlag(flags, "network");
  if (!isNetwork(raw)) {
    throw new CliError(`unknown network: ${raw} (known: ${NETWORKS.join(", ")})`);
  }
  return raw;
}

function printSummary(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failureCoverage(
  network: Network,
  wallet: string,
  sinceSec: number,
  untilSec: number,
  error: unknown,
): WalletCoverage {
  return {
    network,
    wallet,
    sinceSec,
    untilSec,
    flowPages: 0,
    txPages: 0,
    flowsStored: 0,
    txsStored: 0,
    legsStored: 0,
    oldestTs: null,
    visibleTrades: 0,
    newestTs: null,
    reachedSince: false,
    truncated: false,
    errors: [errorMessage(error)],
  };
}

async function runDiscover(network: Network, flags: Record<string, string>): Promise<void> {
  const sourceRaw = flags.source ?? "pools";
  if (sourceRaw !== "pools" && sourceRaw !== "holders") {
    throw new CliError(`--source must be pools or holders (got: ${sourceRaw})`);
  }
  const source = sourceRaw;
  const out = requiredFlag(flags, "out");
  let targets: number[] | undefined;
  if (flags.targets !== undefined) {
    targets = flags.targets
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .map((part) => {
        const value = parseIntegerValue(part, "--targets");
        if (value <= 0) throw new CliError("--targets values must be positive integers");
        return value;
      });
    if (targets.length === 0) {
      throw new CliError("--targets must list at least one target");
    }
  }
  const minIntervalMs = numberFlag(flags, "min-interval-ms", { min: 0 });

  let report;
  if (source === "pools") {
    const maxPools = intFlag(flags, "max-pools", { min: 0 });
    const dbPath = flags.db;
    const store = dbPath ? Store.open(dbPath) : null;
    try {
      report = await discoverTiers({
        network,
        targets,
        maxPools,
        minIntervalMs,
        onTrades: store
          ? (trades, context) => {
              persistDiscoveredTrades(store, context.network, context.pool, trades);
            }
          : undefined,
      });
    } finally {
      store?.close();
    }
  } else {
    if (BLOCKSCOUT_HOSTS[network] === undefined) {
      throw new CliError(
        `network ${network} has no Blockscout host; holder discovery requires one`,
      );
    }
    let tokens: string[];
    if (flags["holder-tokens"] !== undefined) {
      tokens = flags["holder-tokens"]
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
      if (tokens.length === 0) {
        throw new CliError("--holder-tokens must list at least one token");
      }
    } else {
      tokens = [...DEFAULT_HOLDER_TOKENS];
    }
    const pages = intFlag(flags, "holder-pages", { fallback: 4, min: 1 });
    report = await discoverHolderTiers({
      network,
      tokens,
      pages,
      targets,
      minIntervalMs,
    });
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "discovery.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");

  const addressesDir = join(out, "addresses");
  mkdirSync(addressesDir, { recursive: true });
  const tierReached: Record<string, boolean> = {};
  for (const tier of report.tiers) {
    tierReached[String(tier.target)] = tier.reached;
    const wallets = tier.addresses.map((entry) => entry.address);
    const body = wallets.length > 0 ? `${wallets.join("\n")}\n` : "";
    writeFileSync(join(addressesDir, `tier-${tier.target}.txt`), body, "utf8");
  }

  printSummary({
    command: "discover",
    network,
    source: report.source,
    uniqueWallets: report.uniqueWallets,
    tierReached,
    out,
  });
}

function loadCoverageMap(path: string): Map<string, WalletCoverage> {
  const map = new Map<string, WalletCoverage>();
  let content = "";
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return map;
  }
  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      const coverage = JSON.parse(line) as WalletCoverage;
      if (coverage && typeof coverage.wallet === "string") {
        map.set(`${coverage.network}:${coverage.wallet}`, coverage);
      }
    } catch {
      // Ignore a corrupt line; the next run rewrites canonical coverage.
    }
  }
  return map;
}

function writeCoverageMap(path: string, map: Map<string, WalletCoverage>): void {
  const lines = [...map.values()].map((coverage) => JSON.stringify(coverage));
  writeFileSync(path, lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8");
}

async function runHistory(network: Network, flags: Record<string, string>): Promise<void> {
  const addressesFile = requiredFlag(flags, "addresses-file");
  const dbPath = requiredFlag(flags, "db");
  const out = requiredFlag(flags, "out");
  const sinceDays = intFlag(flags, "since-days", { fallback: 730, min: 0 });
  const maxFlowPages = intFlag(flags, "max-flow-pages", { fallback: 20, min: 0 });
  const maxTxPages = intFlag(flags, "max-tx-pages", { fallback: 20, min: 0 });
  const maxRecords = optionalIntFlag(flags, "max-records", 0);
  const limit = optionalIntFlag(flags, "limit", 0);
  const offset = optionalIntFlag(flags, "offset", 0) ?? 0;
  const maxSeconds = optionalIntFlag(flags, "max-seconds", 1);
  const concurrency = Math.max(1, optionalIntFlag(flags, "concurrency", 1) ?? 1);
  const priceBudget = optionalIntFlag(flags, "price-budget", 0) ?? 12;
  const force = flags.force === "true" || flags.force === "1";
  const rawAddresses = readAddressesFile(addressesFile, limit, offset);
  const addresses: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawAddresses) {
    if (seen.has(raw)) continue;
    seen.add(raw);
    addresses.push(raw);
  }

  const untilSec = Math.floor(Date.now() / 1000);
  const sinceSec = untilSec - sinceDays * 86400;

  const coverageDir = join(out, "history");
  const coveragePath = join(coverageDir, "coverage.jsonl");
  const attemptsPath = join(coverageDir, "coverage.attempts.jsonl");
  mkdirSync(coverageDir, { recursive: true });
  const coverageByWallet = loadCoverageMap(coveragePath);
  appendFileSync(attemptsPath, "", "utf8");

  let storedFlows = 0;
  let storedTxs = 0;
  let errors = 0;
  let nextIndex = 0;

  const store = Store.open(dbPath);
  try {
    const history = new ChainHistory(store, { sinceSec });
    const prices = new GeckoTerminalPrice({ budget: priceBudget });
    const worker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        if (index >= addresses.length) return;
        const rawAddress = addresses[index]!;
        let wallet: Address;
        try {
          wallet = parseAddress(rawAddress, network);
        } catch (error) {
          const coverage = failureCoverage(network, rawAddress, sinceSec, untilSec, error);
          coverageByWallet.set(`${network}:${rawAddress}`, coverage);
          appendFileSync(attemptsPath, `${JSON.stringify(coverage)}\n`, "utf8");
          errors += coverage.errors.length;
          continue;
        }
        const key = `${network}:${wallet}`;
        const prior = coverageByWallet.get(key);
        // Old coverage rows have no source marker (some were false
        // positives), so only skip rows produced by the fixed pipeline.
        if (
          !force &&
          prior &&
          prior.source !== undefined &&
          prior.reachedSince &&
          !prior.truncated &&
          prior.errors.length === 0
        ) {
          continue;
        }
        let coverage: WalletCoverage;
        try {
          const options: DeepHistoryOptions = {
            sinceSec,
            untilSec,
            maxFlowPages,
            maxTxPages,
            prices,
          };
          if (maxRecords !== undefined) options.maxRecords = maxRecords;
          if (maxSeconds !== undefined) options.maxSeconds = maxSeconds;
          coverage = await fetchWalletWindow(store, history, network, wallet, options);
        } catch (error) {
          coverage = failureCoverage(network, wallet, sinceSec, untilSec, error);
        }
        coverageByWallet.set(key, coverage);
        appendFileSync(attemptsPath, `${JSON.stringify(coverage)}\n`, "utf8");
        storedFlows += coverage.flowsStored;
        storedTxs += coverage.txsStored;
        errors += coverage.errors.length;
      }
    };
    const width = Math.max(1, Math.min(concurrency, addresses.length));
    await Promise.all(Array.from({ length: width }, () => worker()));
    writeCoverageMap(coveragePath, coverageByWallet);
  } finally {
    store.close();
  }

  printSummary({
    command: "history",
    network,
    wallets: addresses.length,
    storedFlows,
    storedTxs,
    errors,
    out,
  });
}

function runClassify(network: Network, flags: Record<string, string>): void {
  const addressesFile = requiredFlag(flags, "addresses-file");
  const dbPath = requiredFlag(flags, "db");
  const limit = optionalIntFlag(flags, "limit", 0);
  const addresses = readAddressesFile(addressesFile, limit);

  const classifications: Record<string, number> = { human: 0, bot: 0, insufficient: 0 };
  let wallets = 0;
  let errors = 0;

  const store = Store.open(dbPath);
  try {
    const stage = new ClassifyStage(store);
    for (const rawAddress of addresses) {
      wallets += 1;
      try {
        const wallet = parseAddress(rawAddress, network);
        const verdict = stage.run(network, wallet);
        classifications[verdict.classification] =
          (classifications[verdict.classification] ?? 0) + 1;
      } catch {
        errors += 1;
      }
    }
  } finally {
    store.close();
  }

  printSummary({
    command: "classify",
    network,
    wallets,
    classifications,
    errors,
  });
}

function runLog(network: Network, flags: Record<string, string>): void {
  const addressesFile = requiredFlag(flags, "addresses-file");
  const dbPath = requiredFlag(flags, "db");
  const out = requiredFlag(flags, "out");
  const sinceDays = intFlag(flags, "since-days", { fallback: 730, min: 0 });
  const tier = optionalIntFlag(flags, "tier", 0);
  const limit = optionalIntFlag(flags, "limit", 0);
  const offset = optionalIntFlag(flags, "offset", 0) ?? 0;
  const addresses = readAddressesFile(addressesFile, limit, offset);

  const nowSec = Math.floor(Date.now() / 1000);
  const untilSec = nowSec;
  const sinceSec = nowSec - sinceDays * 86400;

  const rows: ChainSummaryRow[] = [];
  let totalEvents = 0;

  const store = Store.open(dbPath);
  try {
    const stage = new ClassifyStage(store);
    addresses.forEach((rawAddress, index) => {
      let wallet: Address;
      try {
        wallet = parseAddress(rawAddress, network);
      } catch {
        return;
      }

      try {
        stage.run(network, wallet);
      } catch {
        // Classification is best effort for log rendering; keep going.
      }

      const trades = store.listTradesInWindow(network, wallet, sinceSec, untilSec);
      const events = trades.length;
      const oldestTs = events > 0 ? trades[0]!.blockTimestamp : null;
      const newestTs = events > 0 ? trades[events - 1]!.blockTimestamp : null;
      const verdict = store.getVerdict(candidateId(network, wallet));
      const logFile = `logs/${network}__${wallet}.log`;

      if (events > 0) {
        writeWalletLog(
          store,
          network,
          wallet,
          { sinceSec, untilSec, generatedAtSec: nowSec },
          join(out, logFile),
        );
      }

      rows.push({
        wallet,
        rank: offset + index + 1,
        events,
        oldestTs,
        newestTs,
        classification: verdict?.classification,
        confidence: verdict?.confidence,
        logFile: events > 0 ? logFile : undefined,
      });
      totalEvents += events;
    });
  } finally {
    store.close();
  }

  const logsDir = join(out, "logs");
  mkdirSync(logsDir, { recursive: true });
  const summaryText = renderChainSummaryLog(rows, {
    network,
    target: tier ?? rows.length,
    generatedAtSec: nowSec,
    sinceSec,
    untilSec,
  });
  writeFileSync(join(logsDir, `${network}__summary.log`), summaryText, "utf8");

  printSummary({
    command: "log",
    network,
    wallets: rows.length,
    events: totalEvents,
    out,
  });
}

export async function main(argv: string[]): Promise<number> {
  try {
    const { command, flags, help } = parseCliArgs(argv);
    if (help) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (command === null) {
      process.stderr.write(`recon: missing command\n${USAGE}`);
      return 1;
    }

    switch (command) {
      case "discover": {
        assertKnownFlags(flags, [
          "network",
          "max-pools",
          "out",
          "db",
          "targets",
          "min-interval-ms",
          "source",
          "holder-tokens",
          "holder-pages",
        ]);
        const network = requireNetwork(flags);
        await runDiscover(network, flags);
        return 0;
      }
      case "history": {
        assertKnownFlags(flags, [
          "network",
          "addresses-file",
          "db",
          "out",
          "since-days",
          "max-flow-pages",
          "max-tx-pages",
          "max-records",
          "limit",
          "offset",
          "max-seconds",
          "concurrency",
          "price-budget",
          "force",
        ]);
        const network = requireNetwork(flags);
        await runHistory(network, flags);
        return 0;
      }
      case "classify": {
        assertKnownFlags(flags, ["network", "addresses-file", "db", "limit"]);
        const network = requireNetwork(flags);
        runClassify(network, flags);
        return 0;
      }
      case "log": {
        assertKnownFlags(flags, [
          "network",
          "addresses-file",
          "db",
          "out",
          "since-days",
          "tier",
          "limit",
          "offset",
        ]);
        const network = requireNetwork(flags);
        runLog(network, flags);
        return 0;
      }
      default:
        process.stderr.write(`recon: unknown command: ${command}\n${USAGE}`);
        return 1;
    }
  } catch (error) {
    process.stderr.write(`recon: ${errorMessage(error)}\n`);
    return 1;
  }
}

if (import.meta.main) {
  void main(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
