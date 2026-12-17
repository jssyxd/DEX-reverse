/**
 * Recon orchestrator CLI for the deep on-chain wallet recon pipeline.
 *
 * Commands: discover, history, classify, log, ledger. Data lands under the
 * caller's output directory; one summary JSON line goes to stdout on success.
 */
import { Database, constants as sqliteConstants } from "bun:sqlite";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { BLOCKSCOUT_HOSTS, isNetwork, NETWORKS, type Network } from "../src/chains";
import { candidateId, parseAddress } from "../src/domain/ids";
import type { Address, LegRow, TradeRecord, TxHash } from "../src/domain/types";
import { discoverTiers, persistDiscoveredTrades } from "../src/recon/discover";
import { discoverHolderTiers } from "../src/recon/holders";
import {
  fetchWalletWindow,
  type DeepHistoryOptions,
  type WalletCoverage,
} from "../src/recon/history";
import {
  enrichWallet,
  openPriceDb,
  renderTradeRecordLine,
  type EnrichedTradeRecord,
  type NativeTransfer,
  type SqlitePriceLookup,
} from "../src/recon/enrich";
import {
  renderChainSummaryLog,
  writeWalletLog,
  type ChainSummaryRow,
} from "../src/recon/log";
import {
  analyzeDataRequirements,
  renderRequirementsMarkdown,
} from "../src/recon/requirements";
import {
  buildLedger,
  renderLedgerJsonl,
  summarizeLedger,
  type LedgerReport,
} from "../src/recon/ledger";
import { ChainHistory } from "../src/sources/chain-history";
import { NativeHistory, type TxHint } from "../src/sources/native-history";
import { GeckoTerminalPrice } from "../src/sources/price";
import {
  fetchSolanaTokenMetadata,
  isLikelySpamToken,
  loadSolanaTokenMetadataFile,
  type SolanaTokenMetadataMap,
} from "../src/sources/solana-token-metadata";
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
           [--solana-metadata <path>] [--force]
           (--solana-metadata is loaded only when --network solana)
  solana-metadata --out <cache.json> [--mints <csv>] [--mints-file <path>]
           (fetch token metadata into a cache; a mint source is required)
  classify --network <net> --addresses-file <path> --db <path> [--limit <n>]
           [--exclude-non-trading]
  log      --network <net> --addresses-file <path> --db <path> --out <dir>
           [--since-days 730] [--tier <n>] [--limit <n>] [--offset <n>]
  enrich   --network <net> --addresses-file <path> --db <path> --out <dir>
           [--price-db <path>] [--since-days 730] [--limit <n>] [--offset <n>]
           [--force] [--no-native] [--decode-methods] [--method-cache <path>]
           [--receipt-evidence]
  requirements --network <net> --addresses-file <path> --db <path>
           [--since-days 730] [--limit <n>] [--offset <n>]
           [--price-db <path>] [--out <dir>]
  ledger   --network <net> --addresses-file <path> --db <path>
           [--out <dir>] [--since-days 730] [--limit <n>] [--offset <n>]
           [--as-of <unixSec>]

Common:
  --help   Print this usage and exit 0.
`;

const VALUELESS_FLAGS = new Set([
  "force",
  "no-native",
  "decode-methods",
  "exclude-non-trading",
  "receipt-evidence",
]);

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
          if (VALUELESS_FLAGS.has(name)) {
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

function boolFlag(flags: Record<string, string>, name: string): boolean {
  const raw = flags[name];
  return raw === "true" || raw === "1";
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

function readMintsFile(path: string): string[] {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    throw new CliError(`cannot read --mints-file ${path}: ${errorMessage(error)}`);
  }
  const mints: string[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    mints.push(line);
  }
  return mints;
}

async function runSolanaMetadata(flags: Record<string, string>): Promise<void> {
  const out = requiredFlag(flags, "out");
  const mints: string[] = [];
  if (flags.mints !== undefined) {
    for (const part of flags.mints.split(",")) {
      const mint = part.trim();
      if (mint !== "") mints.push(mint);
    }
  }
  if (flags["mints-file"] !== undefined) {
    mints.push(...readMintsFile(flags["mints-file"]));
  }
  const unique = [...new Set(mints)];
  if (unique.length === 0) {
    throw new CliError(
      "solana-metadata requires at least one mint via --mints or --mints-file",
    );
  }
  const result = await fetchSolanaTokenMetadata(unique, { cachePath: out });
  const spamCandidates = unique.filter((mint) =>
    isLikelySpamToken(result.tokens[mint])
  ).length;
  printSummary({
    command: "solana-metadata",
    mints: unique.length,
    fetched: result.fetched,
    cached: result.cached,
    missing: result.missing,
    spamCandidates,
    errors: result.errors.length,
    out,
  });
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
  let solanaTokenMetadata: SolanaTokenMetadataMap | undefined;
  const solanaMetadataPath = flags["solana-metadata"];
  if (network === "solana" && solanaMetadataPath !== undefined) {
    if (solanaMetadataPath === "") {
      throw new CliError("missing value for --solana-metadata");
    }
    try {
      solanaTokenMetadata = loadSolanaTokenMetadataFile(solanaMetadataPath);
    } catch (error) {
      throw new CliError(`--solana-metadata: ${errorMessage(error)}`);
    }
  }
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
    const history = new ChainHistory(store, {
      sinceSec,
      ...(solanaTokenMetadata ? { solanaTokenMetadata } : {}),
    });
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
  const excludeNonTrading = flags["exclude-non-trading"] === "true";
  const addresses = readAddressesFile(addressesFile, limit);

  const classifications: Record<string, number> = { human: 0, bot: 0, insufficient: 0 };
  let wallets = 0;
  let errors = 0;
  let excludedTrades = 0;

  const store = Store.open(dbPath);
  try {
    const stage = new ClassifyStage(store);
    for (const rawAddress of addresses) {
      wallets += 1;
      try {
        const wallet = parseAddress(rawAddress, network);
        const verdict = stage.run(network, wallet, { excludeNonTrading });
        excludedTrades += verdict.excludedTrades ?? 0;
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
    excludedTrades,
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

const METHOD_SELECTOR = /^0x[0-9a-fA-F]{8}$/;
const OPENCHAIN_LOOKUP_URL =
  "https://api.openchain.xyz/signature-database/v1/lookup";
const OPENCHAIN_TIMEOUT_MS = 20_000;

interface EnrichRibRow {
  network: Network;
  wallet: string;
  records: number;
  updatedTrades: number;
  updatedLegs: number;
  sources: string[];
  errors: string[];
  complete: boolean;
  at: number;
  skipped: boolean;
}

function readMethodCache(path: string): Record<string, string> {
  const cache: Record<string, string> = {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return cache;
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value !== "") {
        cache[key.toLowerCase()] = value;
      }
    }
  } catch {
    // Missing or corrupt cache is treated as empty.
  }
  return cache;
}

function writeMethodCache(path: string, cache: Record<string, string>): void {
  try {
    const parent = dirname(path);
    if (parent !== "." && parent !== "") mkdirSync(parent, { recursive: true });
    writeFileSync(path, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  } catch {
    // Cache write failures never fail the run.
  }
}

async function resolveMethodLabels(
  wallets: Address[],
  loadTrades: (wallet: Address) => TradeRecord[],
  cachePath: string,
): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  const selectors = new Set<string>();
  for (const wallet of wallets) {
    for (const trade of loadTrades(wallet)) {
      const method = trade.method;
      if (method !== null && METHOD_SELECTOR.test(method)) {
        selectors.add(method.toLowerCase());
      }
    }
  }
  if (selectors.size === 0) return labels;

  const cache = readMethodCache(cachePath);
  const uncached: string[] = [];
  for (const selector of selectors) {
    const cached = cache[selector];
    if (cached !== undefined && cached !== "") labels.set(selector, cached);
    else uncached.push(selector);
  }

  let changed = false;
  for (let start = 0; start < uncached.length; start += 50) {
    const chunk = uncached.slice(start, start + 50);
    try {
      const query = chunk.map((selector) => encodeURIComponent(selector)).join(",");
      const response = await fetch(`${OPENCHAIN_LOOKUP_URL}?function=${query}&filter=true`, {
        signal: AbortSignal.timeout(OPENCHAIN_TIMEOUT_MS),
      });
      if (!response.ok) continue;
      const body = (await response.json()) as unknown;
      if (body === null || typeof body !== "object") continue;
      const envelope = body as { ok?: unknown; result?: unknown };
      if (envelope.ok !== true) continue;
      const result = envelope.result as { function?: unknown } | undefined;
      const functions = result?.function;
      if (functions === null || typeof functions !== "object") continue;
      const table = functions as Record<string, unknown>;
      for (const selector of chunk) {
        const entries = table[selector] ?? table[selector.slice(2)];
        if (!Array.isArray(entries) || entries.length === 0) continue;
        const list = entries.filter(
          (entry): entry is Record<string, unknown> =>
            entry !== null && typeof entry === "object",
        );
        if (list.length === 0) continue;
        const picked = list.find((entry) => entry.filtered === false) ?? list[0]!;
        const name = picked.name;
        if (typeof name !== "string" || name === "") continue;
        cache[selector] = name;
        labels.set(selector, name);
        changed = true;
      }
    } catch {
      // Decode failures keep the selector and never fail the run.
    }
  }

  if (changed) writeMethodCache(cachePath, cache);
  return labels;
}

function hashKey(network: Network, txHash: string): string {
  return network === "solana" ? txHash : txHash.toLowerCase();
}
/**
 * Select trades whose direct tx.value may move native coin for the wallet:
 * leg-bearing trades with explorer tx metadata (txlist-backed). Flow-only
 * rows with no tx metadata are contract-initiated and the wallet is neither
 * tx.from nor tx.to, so RPC tx lookups cannot attribute value to it.
 */
export function selectNativeTxHints(
  trades: TradeRecord[],
): Array<{ txHash: TxHash; blockTimestamp: number }> {
  const hints: Array<{ txHash: TxHash; blockTimestamp: number }> = [];
  const seen = new Set<string>();
  for (const trade of trades) {
    if (trade.legs.length === 0) continue;
    if (
      trade.nonce === null &&
      trade.gasUsed === null &&
      trade.gasLimit === null &&
      trade.gasPrice === null &&
      trade.feeNative === null
    ) {
      continue;
    }
    const key = hashKey(trade.network, trade.txHash);
    if (seen.has(key)) continue;
    seen.add(key);
    hints.push({
      txHash: trade.txHash,
      blockTimestamp: trade.blockTimestamp,
    });
  }
  return hints;
}


function runRequirements(network: Network, flags: Record<string, string>): void {
  const addressesFile = requiredFlag(flags, "addresses-file");
  const dbPath = requiredFlag(flags, "db");
  const sinceDays = intFlag(flags, "since-days", { fallback: 730, min: 0 });
  const limit = optionalIntFlag(flags, "limit", 0);
  const offset = optionalIntFlag(flags, "offset", 0) ?? 0;
  const rawAddresses = readAddressesFile(addressesFile, limit, offset);

  // Requirements screening covers valid wallets only; malformed lines are
  // skipped (unlike enrich, which records a row error per wallet).
  const wallets: Address[] = [];
  for (const raw of rawAddresses) {
    try {
      wallets.push(parseAddress(raw, network));
    } catch {
      // Skip invalid address lines.
    }
  }

  const explicitPriceDb = flags["price-db"];
  const envPriceDb = process.env.RECON_PRICE_DB;
  const priceDbPath =
    explicitPriceDb !== undefined && explicitPriceDb !== ""
      ? explicitPriceDb
      : envPriceDb !== undefined && envPriceDb !== ""
        ? envPriceDb
        : undefined;
  const out =
    flags.out !== undefined && flags.out !== "" ? flags.out : undefined;

  const nowSec = Math.floor(Date.now() / 1000);
  const untilSec = nowSec;
  const sinceSec = nowSec - sinceDays * 86400;

  const store = Store.open(dbPath);
  let prices: SqlitePriceLookup | null = null;
  try {
    if (priceDbPath !== undefined) {
      try {
        prices = openPriceDb(priceDbPath, { maxAgeSec: 1800 });
      } catch (error) {
        throw new CliError(errorMessage(error));
      }
    }
    const report = analyzeDataRequirements(
      store,
      network,
      wallets,
      sinceSec,
      untilSec,
      {
        prices,
        priceDbPath: priceDbPath ?? null,
        nowSec,
      },
    );

    if (out !== undefined) {
      mkdirSync(out, { recursive: true });
      writeFileSync(
        join(out, "data-requirements.json"),
        `${JSON.stringify(report, null, 2)}\n`,
        "utf8",
      );
      writeFileSync(
        join(out, "data-requirements.md"),
        renderRequirementsMarkdown(report),
        "utf8",
      );
    }

    const payload: Record<string, unknown> = {
      command: "requirements",
      network,
      wallets: report.summary.wallets,
      traderCandidates: report.summary.traderCandidates,
      airdropNoise: report.summary.airdropNoise,
      requiredAssets: report.summary.requiredAssets.length,
      coveredAssets: report.summary.coveredAssets,
      missingAssets: report.summary.missingAssets.length,
      swapImpliedLegs: report.summary.swapImpliedLegs,
      unpricedLegs: report.summary.unpricedLegs,
    };
    if (out !== undefined) payload.out = out;
    printSummary(payload);
  } finally {
    try {
      prices?.close();
    } finally {
      store.close();
    }
  }
}

interface LedgerTradeRow {
  network: string;
  wallet: string;
  tx_hash: string;
  block_number: number;
  block_timestamp: number;
  method: string | null;
  nonce: number | null;
  gas_used: string | null;
  gas_limit: string | null;
  gas_price: string | null;
  fee_usd: number | null;
  fee_native: string | null;
  volume_usd: number | null;
  side: string | null;
  source: string;
}

interface LedgerLegRaw {
  tx_hash: string;
  direction: string;
  token: string;
  symbol: string | null;
  decimals: number;
  amount_base_units: string;
  usd_value: number | null;
}

function loadLedgerTradesReadOnly(
  db: Database,
  network: Network,
  wallet: Address,
  sinceSec: number,
  untilSec: number,
): TradeRecord[] {
  const rows = db
    .query<LedgerTradeRow, [string, string, number, number]>(
      `SELECT network, wallet, tx_hash, block_number, block_timestamp, method,
              nonce, gas_used, gas_limit, gas_price, fee_usd, fee_native,
              volume_usd, side, source
       FROM trades
       WHERE network = ? AND wallet = ? AND block_timestamp >= ? AND block_timestamp <= ?
       ORDER BY block_timestamp ASC, tx_hash ASC`,
    )
    .all(network, wallet, sinceSec, untilSec);
  const legRows = db
    .query<LedgerLegRaw, [string, string]>(
      `SELECT tx_hash, direction, token, symbol, decimals, amount_base_units, usd_value
       FROM trade_legs
       WHERE network = ? AND wallet = ?
       ORDER BY tx_hash ASC, direction ASC, token ASC`,
    )
    .all(network, wallet);
  const legsByTx = new Map<string, LegRow[]>();
  for (const row of legRows) {
    const leg: LegRow = {
      network,
      wallet,
      txHash: row.tx_hash as TxHash,
      blockNumber: 0,
      blockTimestamp: 0,
      token: row.token === "" ? null : (row.token as LegRow["token"]),
      symbol: row.symbol,
      decimals: row.decimals,
      direction: row.direction as "in" | "out",
      amountBaseUnits: BigInt(row.amount_base_units),
      usdValue: row.usd_value,
    };
    const list = legsByTx.get(row.tx_hash) ?? [];
    list.push(leg);
    legsByTx.set(row.tx_hash, list);
  }
  const trades: TradeRecord[] = [];
  for (const row of rows) {
    const legs = legsByTx.get(row.tx_hash) ?? [];
    const hasOut = legs.some((leg) => leg.direction === "out");
    const hasIn = legs.some((leg) => leg.direction === "in");
    const pairing = hasOut && hasIn ? "paired" : hasOut || hasIn ? "partial" : "unknown";
    if (legs.length === 0 && row.volume_usd === null && row.side === null) continue;
    trades.push({
      network: row.network as Network,
      wallet: row.wallet as Address,
      txHash: row.tx_hash as TxHash,
      blockNumber: row.block_number,
      blockTimestamp: row.block_timestamp,
      source: row.source as TradeRecord["source"],
      side: (row.side as "buy" | "sell" | null) ?? null,
      method: row.method,
      nonce: row.nonce,
      gasUsed: row.gas_used === null ? null : BigInt(row.gas_used),
      gasLimit: row.gas_limit === null ? null : BigInt(row.gas_limit),
      gasPrice: row.gas_price === null ? null : BigInt(row.gas_price),
      feeUsd: row.fee_usd,
      feeNative: row.fee_native === null ? null : BigInt(row.fee_native),
      pairing,
      volumeUsd: row.volume_usd,
      legs,
    });
  }
  return trades;
}

function runLedger(network: Network, flags: Record<string, string>): void {
  const addressesFile = requiredFlag(flags, "addresses-file");
  const dbPath = requiredFlag(flags, "db");
  const sinceDays = intFlag(flags, "since-days", { fallback: 730, min: 0 });
  const limit = optionalIntFlag(flags, "limit", 0);
  const offset = optionalIntFlag(flags, "offset", 0) ?? 0;
  const asOf = optionalIntFlag(flags, "as-of", 0);
  const out =
    flags.out !== undefined && flags.out !== "" ? flags.out : undefined;
  const rawAddresses = readAddressesFile(addressesFile, limit, offset);
  const wallets: Address[] = [];
  for (const raw of rawAddresses) {
    try {
      wallets.push(parseAddress(raw, network));
    } catch {
      // Malformed address lines are skipped; ledger facts stay per wallet.
    }
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const untilSec = nowSec;
  const sinceSec = nowSec - sinceDays * 86400;

  let db: Database;
  try {
    const walPath = `${dbPath}-wal`;
    const hasWal = existsSync(walPath) && statSync(walPath).size > 0;
    if (hasWal) {
      // A live WAL holds the newest facts; readonly mode reads it without
      // writing and lets SQLite reuse the existing sidecars.
      db = new Database(dbPath, { readonly: true });
    } else {
      const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
      db = new Database(
        uri,
        sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
      );
    }
  } catch (error) {
    throw new CliError(`db not found or unreadable: ${dbPath}: ${errorMessage(error)}`);
  }
  const reports: LedgerReport[] = [];
  try {
    for (const wallet of wallets) {
      const trades = loadLedgerTradesReadOnly(
        db,
        network,
        wallet,
        sinceSec,
        untilSec,
      );
      reports.push(
        buildLedger(trades, {
          network,
          wallet,
          asOf: asOf ?? null,
        }),
      );
    }
  } finally {
    db.close();
  }

  const summary = summarizeLedger(reports);
  if (out !== undefined) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "ledger.jsonl"), renderLedgerJsonl(reports), "utf8");
    writeFileSync(
      join(out, "ledger-summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    );
  }

  const payload: Record<string, unknown> = {
    command: "ledger",
    network,
    wallets: summary.wallets,
    trades: summary.trades,
    positions: summary.positions,
    closedPositions: summary.closedPositions,
    openPositions: summary.openPositions,
    realizedPnlUsd: summary.realizedPnlUsd,
    unpricedOutflows: summary.unpricedOutflows,
    unmatchedOutflows: summary.unmatchedOutflows,
    skippedLegs: summary.skippedLegs,
  };
  if (asOf !== undefined) payload.asOf = asOf;
  if (out !== undefined) payload.out = out;
  printSummary(payload);
}

async function runEnrich(network: Network, flags: Record<string, string>): Promise<void> {
  const addressesFile = requiredFlag(flags, "addresses-file");
  const dbPath = requiredFlag(flags, "db");
  const out = requiredFlag(flags, "out");
  const sinceDays = intFlag(flags, "since-days", { fallback: 730, min: 0 });
  const limit = optionalIntFlag(flags, "limit", 0);
  const offset = optionalIntFlag(flags, "offset", 0) ?? 0;
  const force = boolFlag(flags, "force");
  const noNative = boolFlag(flags, "no-native");
  const decodeMethods = boolFlag(flags, "decode-methods");
  const receiptEvidence = boolFlag(flags, "receipt-evidence");
  const methodCachePath = flags["method-cache"] ?? ".cache/4byte.json";
  const explicitPriceDb = flags["price-db"];
  const envPriceDb = process.env.RECON_PRICE_DB;
  const priceDbPath =
    explicitPriceDb !== undefined && explicitPriceDb !== ""
      ? explicitPriceDb
      : envPriceDb !== undefined && envPriceDb !== ""
        ? envPriceDb
        : undefined;
  if (priceDbPath === undefined) {
    throw new CliError("missing --price-db (or RECON_PRICE_DB)");
  }
  const addresses = readAddressesFile(addressesFile, limit, offset);

  const nowSec = Math.floor(Date.now() / 1000);
  const untilSec = nowSec;
  const sinceSec = nowSec - sinceDays * 86400;

  mkdirSync(out, { recursive: true });

  const store = Store.open(dbPath);
  let prices: SqlitePriceLookup | undefined;
  try {
    prices = openPriceDb(priceDbPath, { maxAgeSec: 1800 });
    const history = noNative ? null : new NativeHistory();

    const parsed = addresses.map((raw) => {
      try {
        return { raw, wallet: parseAddress(raw, network), error: null };
      } catch (error) {
        return { raw, wallet: null, error: errorMessage(error) };
      }
    });

    const tradesCache = new Map<Address, TradeRecord[]>();
    const loadTrades = (wallet: Address): TradeRecord[] => {
      const cached = tradesCache.get(wallet);
      if (cached !== undefined) return cached;
      const trades = store.listTradesInWindow(
        network,
        wallet,
        sinceSec,
        untilSec,
      );
      tradesCache.set(wallet, trades);
      return trades;
    };

    let methodLabels: Map<string, string> | undefined;
    if (decodeMethods) {
      const wallets = parsed
        .map((entry) => entry.wallet)
        .filter((wallet): wallet is Address => wallet !== null);
      methodLabels = await resolveMethodLabels(
        wallets,
        loadTrades,
        methodCachePath,
      );
    }

    const rows: EnrichRibRow[] = [];
    const allRecords: EnrichedTradeRecord[] = [];

    for (const entry of parsed) {
      if (entry.wallet === null) {
        rows.push({
          network,
          wallet: entry.raw,
          records: 0,
          updatedTrades: 0,
          updatedLegs: 0,
          sources: [],
          errors: [entry.error ?? "invalid address"],
          complete: false,
          at: nowSec,
          skipped: false,
        });
        continue;
      }
      const wallet = entry.wallet;
      const scope = `recon-enrich:${network}:${wallet}`;
      const priorText = store.getCursor(scope);
      let priorComplete = false;
      let priorNoNative = false;
      let priorReceiptEvidence = false;
      let priorSources: string[] = [];
      let priorErrors: string[] = [];
      if (priorText !== null) {
        try {
          const prior = JSON.parse(priorText) as Record<string, unknown> | null;
          if (prior !== null && typeof prior === "object") {
            priorComplete = prior.complete === true;
            priorNoNative = prior.noNative === true;
            priorReceiptEvidence = prior.receiptEvidence === true;
            if (Array.isArray(prior.sources)) {
              priorSources = prior.sources.filter(
                (value): value is string => typeof value === "string",
              );
            }
            if (Array.isArray(prior.errors)) {
              priorErrors = prior.errors.filter(
                (value): value is string => typeof value === "string",
              );
            }
          }
        } catch {
          priorComplete = false;
        }
      }

      if (
        !force &&
        priorComplete &&
        priorNoNative === noNative &&
        (!receiptEvidence || priorReceiptEvidence)
      ) {
        const result = enrichWallet(store, {
          network,
          wallet,
          sinceSec,
          untilSec,
          prices,
          methodLabels,
          persist: false,
          nativeTransfers: [],
          receiptEvidence,
        });
        allRecords.push(...result.records);
        rows.push({
          network,
          wallet,
          records: result.records.length,
          updatedTrades: 0,
          updatedLegs: 0,
          sources: priorSources,
          errors: priorErrors,
          complete: true,
          at: nowSec,
          skipped: true,
        });
        continue;
      }

      let sources: string[] = [];
      let errors: string[] = [];
      let complete = true;
      try {
        const trades = loadTrades(wallet);
        const txHints: TxHint[] = selectNativeTxHints(trades);
        const hintTs = new Map<string, number>();
        for (const trade of trades) {
          if (trade.legs.length === 0) continue;
          const key = hashKey(network, trade.txHash);
          if (hintTs.has(key)) continue;
          hintTs.set(key, trade.blockTimestamp);
        }

        const nativeTransfers: NativeTransfer[] = [];
        if (history !== null) {
          const native = await history.walletNativeTransfers(network, wallet, txHints);
          sources = native.sources;
          errors = [...native.errors];
          complete = native.internalComplete;
          for (const tick of native.transfers) {
            let blockTimestamp = tick.blockTimestamp;
            if (blockTimestamp === null) {
              const hint = hintTs.get(hashKey(network, tick.txHash));
              if (hint === undefined) continue;
              blockTimestamp = hint;
            }
            nativeTransfers.push({
              network: tick.network,
              wallet: tick.wallet,
              txHash: tick.txHash,
              blockNumber: tick.blockNumber,
              blockTimestamp,
              from: tick.from,
              to: tick.to,
              valueBaseUnits: tick.valueBaseUnits,
              isError: tick.isError,
            });
          }
        }

        const result = enrichWallet(store, {
          network,
          wallet,
          sinceSec,
          untilSec,
          prices,
          methodLabels,
          nativeTransfers,
          receiptEvidence,
        });
        allRecords.push(...result.records);
        rows.push({
          network,
          wallet,
          records: result.records.length,
          updatedTrades: result.updatedTrades,
          updatedLegs: result.updatedLegs,
          sources,
          errors,
          complete,
          at: nowSec,
          skipped: false,
        });
        if (!(priorComplete && priorNoNative === noNative && !complete)) {
          store.setCursor(
            scope,
            JSON.stringify({
              complete,
              noNative,
              receiptEvidence,
              at: nowSec,
              records: result.records.length,
              updatedTrades: result.updatedTrades,
              updatedLegs: result.updatedLegs,
              sources,
              errors,
            }),
          );
        }
      } catch (error) {
        errors = [...errors, errorMessage(error)];
        rows.push({
          network,
          wallet,
          records: 0,
          updatedTrades: 0,
          updatedLegs: 0,
          sources,
          errors,
          complete: false,
          at: nowSec,
          skipped: false,
        });
        if (!(priorComplete && priorNoNative === noNative)) {
          store.setCursor(
            scope,
            JSON.stringify({
              complete: false,
              noNative,
              receiptEvidence,
              at: nowSec,
              records: 0,
              updatedTrades: 0,
              updatedLegs: 0,
              sources,
              errors,
            }),
          );
        }
      }
    }

    const recordLines = allRecords.map(renderTradeRecordLine);
    writeFileSync(
      join(out, "trade-records.jsonl"),
      recordLines.length > 0 ? `${recordLines.join("\n")}\n` : "",
      "utf8",
    );

    const stage = new ClassifyStage(store);
    const logRows: ChainSummaryRow[] = [];
    parsed.forEach((entry, index) => {
      if (entry.wallet === null) return;
      const wallet = entry.wallet;
      try {
        stage.run(network, wallet);
      } catch {
        // Classification is best effort for log rendering; keep going.
      }
      const trades = loadTrades(wallet);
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
      logRows.push({
        wallet,
        rank: offset + index + 1,
        events,
        oldestTs,
        newestTs,
        classification: verdict?.classification,
        confidence: verdict?.confidence,
        logFile: events > 0 ? logFile : undefined,
      });
    });

    const logsDir = join(out, "logs");
    mkdirSync(logsDir, { recursive: true });
    const summaryText = renderChainSummaryLog(logRows, {
      network,
      target: logRows.length,
      generatedAtSec: nowSec,
      sinceSec,
      untilSec,
    });
    writeFileSync(join(logsDir, `${network}__summary.log`), summaryText, "utf8");

    const enrichmentLines = rows.map((row) => JSON.stringify(row));
    writeFileSync(
      join(out, "enrichment.jsonl"),
      enrichmentLines.length > 0 ? `${enrichmentLines.join("\n")}\n` : "",
      "utf8",
    );

    let updatedTrades = 0;
    let updatedLegs = 0;
    let errors = 0;
    for (const row of rows) {
      updatedTrades += row.updatedTrades;
      updatedLegs += row.updatedLegs;
      errors += row.errors.length;
    }
    let pricedRecords = 0;
    let swapRecords = 0;
    for (const record of allRecords) {
      if (record.volumeUsd !== null) pricedRecords += 1;
      if (record.action === "swap") swapRecords += 1;
    }

    printSummary({
      command: "enrich",
      network,
      wallets: addresses.length,
      records: allRecords.length,
      updatedTrades,
      updatedLegs,
      pricedRecords,
      swapRecords,
      errors,
      out,
    });
  } finally {
    try {
      prices?.close();
    } finally {
      store.close();
    }
  }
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
          "solana-metadata",
          "force",
        ]);
        const network = requireNetwork(flags);
        await runHistory(network, flags);
        return 0;
      }
      case "solana-metadata": {
        assertKnownFlags(flags, ["out", "mints", "mints-file"]);
        await runSolanaMetadata(flags);
        return 0;
      }
      case "classify": {
        assertKnownFlags(flags, [
          "network",
          "addresses-file",
          "db",
          "limit",
          "exclude-non-trading",
        ]);
        const network = requireNetwork(flags);
        runClassify(network, flags);
        return 0;
      }
      case "enrich": {
        assertKnownFlags(flags, [
          "network",
          "addresses-file",
          "db",
          "out",
          "price-db",
          "since-days",
          "limit",
          "offset",
          "force",
          "no-native",
          "decode-methods",
          "method-cache",
          "receipt-evidence",
        ]);
        const network = requireNetwork(flags);
        await runEnrich(network, flags);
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
      case "requirements": {
        assertKnownFlags(flags, [
          "network",
          "addresses-file",
          "db",
          "since-days",
          "limit",
          "offset",
          "price-db",
          "out",
        ]);
        const network = requireNetwork(flags);
        runRequirements(network, flags);
        return 0;
      }
      case "ledger": {
        assertKnownFlags(flags, [
          "network",
          "addresses-file",
          "db",
          "out",
          "since-days",
          "limit",
          "offset",
          "as-of",
        ]);
        const network = requireNetwork(flags);
        runLedger(network, flags);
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
