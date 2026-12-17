/**
 * Post-history eligibility screening and external data requirements.
 *
 * Reads stored trades in a time window (never writes to the store) and
 * derives:
 * - per-wallet screening counts/classification (D29),
 * - canonical price assets needed by the legs and whether a price lookup
 *   covers every leg timestamp,
 * - swap-implied legs (unpriced legs opposite a stable or covered canonical
 *   side) versus genuinely unpriced token legs.
 */
import type { Address, Network, TradeRecord } from "../domain/types";
import type { Store } from "../store/store";
import {
  NATIVE_ASSETS,
  canonicalAsset,
  deriveTradeSemantics,
  isStableToken,
  type PriceLookup,
} from "./enrich";

export interface WalletScreening {
  wallet: string;
  records: number;
  pairedSwaps: number;
  inOnly: number;
  outOnly: number;
  activeTxCount: number;
  pairedRatio: number;
  activeRatio: number;
  suspiciousAirdropCount: number;
  classification: "trader_candidate" | "airdrop_noise" | "low_activity";
}

export interface PriceRequirement {
  asset: string;
  legs: number;
  trades: number;
  minTs: number;
  maxTs: number;
  coveredLegs: number;
  missingLegs: number;
  covered: boolean | null;
}

export interface UnpricedToken {
  token: string | null;
  symbol: string | null;
  legs: number;
  sampleTxHash: string;
}

export interface RequirementsSummary {
  wallets: number;
  traderCandidates: number;
  airdropNoise: number;
  lowActivity: number;
  requiredAssets: string[];
  coveredAssets: number;
  missingAssets: string[];
  swapImpliedLegs: number;
  unpricedLegs: number;
  stables: string[];
  allRequiredPricesCovered: boolean | null;
}

export interface DataRequirementsReport {
  network: Network;
  generatedAtSec: number;
  wallets: WalletScreening[];
  summary: RequirementsSummary;
  priceRequirements: PriceRequirement[];
  stables: string[];
  swapImpliedLegs: number;
  unpricedLegs: number;
  unpricedTokens: UnpricedToken[];
  priceDb: string | null;
}

export interface DataRequirementsOptions {
  prices?: PriceLookup | null;
  priceDbPath?: string | null;
  nowSec?: number;
}

const SUSPICIOUS_SYMBOL =
  /https?:\/\/|www\.|\.com|\.io|\.in|verify|claim|eligible|airdrop|t\.me\//i;

const BACKFILL_SCRIPT =
  "/home/da/桌面/iflow/database/scripts/fetch_recon_market_history.py";

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Whether a transaction carries evidence that it was an actively composed
 * transaction (D28/D29): a named method, a nonce, or (outside Solana) a paid
 * native fee. Solana ignores feeNative because every transaction pays a fee
 * and pre-D28 records have no method metadata.
 */
export function hasActiveTransactionEvidence(
  network: Network,
  trade: Pick<TradeRecord, "method" | "nonce" | "feeNative">,
): boolean {
  return (
    trade.method !== null ||
    trade.nonce !== null ||
    (network !== "solana" && trade.feeNative !== null)
  );
}

/**
 * Whether a record is clearly non-trading activity rather than a trade.
 *
 * The rule is intentionally conservative and shared by screening and feature
 * computation:
 * - dust: every leg has a known decimals value and a human amount <= 1e-6
 *   (same `deriveTradeSemantics` rule used by enrichment);
 * - passive inbound: a one-sided inbound transfer with no active-transaction
 *   evidence (no method, no nonce, and no paid fee on EVM; on Solana a fee
 *   alone is not active evidence).
 *
 * A paired swap is never passive inbound, even on Solana when method metadata
 * is missing, so the fallback cannot discard real trading history.
 */
export function isClearlyNonTradingTrade(
  network: Network,
  trade: TradeRecord,
): boolean {
  const { flags } = deriveTradeSemantics(network, trade.legs, {
    method: trade.method,
    feeNative: trade.feeNative,
  });
  if (flags.includes("dust")) return true;
  return (
    flags.includes("passive_inbound") &&
    !hasActiveTransactionEvidence(network, trade)
  );
}

function screenWallet(
  network: Network,
  wallet: Address,
  trades: TradeRecord[],
): WalletScreening {
  let pairedSwaps = 0;
  let inOnly = 0;
  let outOnly = 0;
  let activeTxCount = 0;
  let suspiciousAirdropCount = 0;

  for (const trade of trades) {
    const hasIn = trade.legs.some((leg) => leg.direction === "in");
    const hasOut = trade.legs.some((leg) => leg.direction === "out");
    if (hasIn && hasOut) {
      pairedSwaps += 1;
    } else if (hasIn) {
      inOnly += 1;
      if (
        trade.legs.some(
          (leg) => leg.symbol !== null && SUSPICIOUS_SYMBOL.test(leg.symbol),
        )
      ) {
        suspiciousAirdropCount += 1;
      }
    } else if (hasOut) {
      outOnly += 1;
    }
    // Solana activeTxCount requires D28 method metadata: feeNative is ignored
    // and only method/nonce mark a transaction active. Trades stored before D28
    // have method null, so classification falls back to paired swaps below.
    if (hasActiveTransactionEvidence(network, trade)) activeTxCount += 1;
  }

  const records = trades.length;
  const pairedRatio = records > 0 ? pairedSwaps / records : 0;
  const activeRatio = records > 0 ? activeTxCount / records : 0;
  // When Solana method metadata is absent (activeTxCount 0), paired swaps are
  // the fallback evidence for an active trader (>=3 paired swaps + >=20% ratio).
  const activeGate =
    activeTxCount >= 10 ||
    (network === "solana" && activeTxCount === 0 && pairedSwaps >= 3);
  const classification: WalletScreening["classification"] =
    activeGate && pairedRatio >= 0.2
      ? "trader_candidate"
      : pairedSwaps === 0 && inOnly > 0
        ? "airdrop_noise"
        : "low_activity";

  return {
    wallet,
    records,
    pairedSwaps,
    inOnly,
    outOnly,
    activeTxCount,
    pairedRatio,
    activeRatio,
    suspiciousAirdropCount,
    classification,
  };
}

export function screenWallets(
  store: Store,
  network: Network,
  wallets: Address[],
  sinceSec: number,
  untilSec: number,
): WalletScreening[] {
  return wallets.map((wallet) =>
    screenWallet(
      network,
      wallet,
      store.listTradesInWindow(network, wallet, sinceSec, untilSec),
    ),
  );
}

interface AssetAccumulator {
  legs: number;
  tradeKeys: Set<string>;
  minTs: number;
  maxTs: number;
  coveredLegs: number;
  missingLegs: number;
}

interface UnpricedAccumulator {
  token: string | null;
  symbol: string | null;
  legs: number;
  sampleTxHash: string;
}

type LegKind = "stable" | "asset" | "unknown";

interface ClassifiedLeg {
  leg: TradeRecord["legs"][number];
  kind: LegKind;
  known: boolean;
}

function queryPrice(
  prices: PriceLookup | null,
  asset: string,
  tsSec: number,
): boolean {
  if (prices === null) return false;
  try {
    const value = prices.priceAt(asset, tsSec);
    return typeof value === "number" && Number.isFinite(value) && value > 0;
  } catch {
    return false;
  }
}

export function analyzeDataRequirements(
  store: Store,
  network: Network,
  wallets: Address[],
  sinceSec: number,
  untilSec: number,
  options: DataRequirementsOptions = {},
): DataRequirementsReport {
  const prices = options.prices ?? null;
  const priceDbPath = options.priceDbPath ?? null;
  const generatedAtSec = options.nowSec ?? Math.floor(Date.now() / 1000);

  const screenings: WalletScreening[] = [];
  const stables = new Set<string>();
  const assetStats = new Map<string, AssetAccumulator>();
  const unpricedMap = new Map<string, UnpricedAccumulator>();
  let swapImpliedLegs = 0;
  let unpricedLegs = 0;

  for (const wallet of wallets) {
    const trades = store.listTradesInWindow(network, wallet, sinceSec, untilSec);
    screenings.push(screenWallet(network, wallet, trades));

    for (const trade of trades) {
      const classified: ClassifiedLeg[] = [];
      for (const leg of trade.legs) {
        const providedUsd =
          typeof leg.usdValue === "number" && Number.isFinite(leg.usdValue);
        let kind: LegKind;
        let known = providedUsd;

        if (isStableToken(network, leg.token)) {
          kind = "stable";
          known = true;
          stables.add(leg.symbol ?? leg.token ?? "native-stable");
        } else {
          // Native legs (token === null) map explicitly to the chain's
          // canonical price asset; canonicalAsset resolves the same value,
          // but keep the explicit branch so native handling is obvious.
          const asset =
            leg.token === null
              ? NATIVE_ASSETS[network].asset
              : canonicalAsset(network, {
                  token: leg.token,
                  symbol: leg.symbol,
                });
          if (asset === null) {
            kind = "unknown";
          } else {
            kind = "asset";
            let stats = assetStats.get(asset);
            if (stats === undefined) {
              stats = {
                legs: 0,
                tradeKeys: new Set<string>(),
                minTs: trade.blockTimestamp,
                maxTs: trade.blockTimestamp,
                coveredLegs: 0,
                missingLegs: 0,
              };
              assetStats.set(asset, stats);
            }
            stats.legs += 1;
            stats.tradeKeys.add(`${trade.wallet}:${trade.txHash}`);
            if (trade.blockTimestamp < stats.minTs) {
              stats.minTs = trade.blockTimestamp;
            }
            if (trade.blockTimestamp > stats.maxTs) {
              stats.maxTs = trade.blockTimestamp;
            }
            if (prices !== null) {
              const covered = queryPrice(prices, asset, trade.blockTimestamp);
              if (covered) {
                stats.coveredLegs += 1;
                known = true;
              } else {
                stats.missingLegs += 1;
              }
            } else {
              // Without a price db a canonical asset leg is structurally
              // priceable; coverage is reported as unverified (null).
              known = true;
            }
          }
        }

        classified.push({ leg, kind, known });
      }

      const unknown = classified.filter(
        (entry) => entry.kind === "unknown" && !entry.known,
      );
      if (unknown.length === 0) continue;

      const inLegs = classified.filter((entry) => entry.leg.direction === "in");
      const outLegs = classified.filter((entry) => entry.leg.direction === "out");
      const paired = inLegs.length > 0 && outLegs.length > 0;
      const inAllKnown =
        inLegs.length > 0 && inLegs.every((entry) => entry.known);
      const outAllKnown =
        outLegs.length > 0 && outLegs.every((entry) => entry.known);

      if (paired && inAllKnown !== outAllKnown) {
        // Exactly one direction is fully known (stable, provided USD, or a
        // covered canonical asset without price db: structurally priceable),
        // so unknown legs on the other direction are swap-implied.
        swapImpliedLegs += unknown.length;
        continue;
      }

      // Unknown legs on both directions, no known side, or a non-paired
      // transfer: these remain unpriced.
      for (const entry of unknown) {
        const leg = entry.leg;
        unpricedLegs += 1;
        const key =
          leg.token !== null
            ? `token:${leg.token}`
            : `symbol:${leg.symbol ?? ""}`;
        const existing = unpricedMap.get(key);
        if (existing === undefined) {
          unpricedMap.set(key, {
            token: leg.token,
            symbol: leg.symbol,
            legs: 1,
            sampleTxHash: trade.txHash,
          });
        } else {
          existing.legs += 1;
          if (existing.symbol === null && leg.symbol !== null) {
            existing.symbol = leg.symbol;
          }
        }
      }
    }
  }

  const priceRequirements: PriceRequirement[] = [...assetStats.entries()]
    .map(([asset, stats]) => ({
      asset,
      legs: stats.legs,
      trades: stats.tradeKeys.size,
      minTs: stats.minTs,
      maxTs: stats.maxTs,
      coveredLegs: stats.coveredLegs,
      missingLegs: stats.missingLegs,
      covered: prices === null ? null : stats.missingLegs === 0,
    }))
    .sort((a, b) => compareText(a.asset, b.asset));

  const stablesList = [...stables].sort(compareText);
  const requiredAssets = priceRequirements.map((requirement) => requirement.asset);
  const coveredAssets = priceRequirements.filter(
    (requirement) => requirement.covered === true,
  ).length;
  const missingAssets = priceRequirements
    .filter((requirement) => requirement.covered === false)
    .map((requirement) => requirement.asset);
  const allRequiredPricesCovered =
    prices === null ? null : missingAssets.length === 0;

  const unpricedTokens: UnpricedToken[] = [...unpricedMap.values()]
    .sort((a, b) => {
      if (b.legs !== a.legs) return b.legs - a.legs;
      const byToken = compareText(a.token ?? "", b.token ?? "");
      if (byToken !== 0) return byToken;
      return compareText(a.symbol ?? "", b.symbol ?? "");
    })
    .slice(0, 20);

  const traderCandidates = screenings.filter(
    (entry) => entry.classification === "trader_candidate",
  ).length;
  const airdropNoise = screenings.filter(
    (entry) => entry.classification === "airdrop_noise",
  ).length;
  const lowActivity = screenings.filter(
    (entry) => entry.classification === "low_activity",
  ).length;

  return {
    network,
    generatedAtSec,
    wallets: screenings,
    summary: {
      wallets: screenings.length,
      traderCandidates,
      airdropNoise,
      lowActivity,
      requiredAssets,
      coveredAssets,
      missingAssets,
      swapImpliedLegs,
      unpricedLegs,
      stables: stablesList,
      allRequiredPricesCovered,
    },
    priceRequirements,
    stables: stablesList,
    swapImpliedLegs,
    unpricedLegs,
    unpricedTokens,
    priceDb: priceDbPath,
  };
}

function formatTs(tsSec: number): string {
  return new Date(tsSec * 1000).toISOString();
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderRequirementsMarkdown(report: DataRequirementsReport): string {
  const { summary } = report;
  const lines: string[] = [];

  lines.push(`# Data Requirements — ${report.network}`, "");
  lines.push(
    `- Generated: ${formatTs(report.generatedAtSec)} (unix ${report.generatedAtSec})`,
  );
  lines.push(
    `- Price DB: ${report.priceDb === null ? "none" : `\`${report.priceDb}\``}`,
  );
  lines.push(
    `- Required price coverage: ${
      summary.allRequiredPricesCovered === null
        ? "unverified (no price db)"
        : summary.allRequiredPricesCovered
          ? "all covered"
          : "missing prices"
    }`,
  );
  lines.push("");

  lines.push("## Summary", "");
  lines.push(
    `- Wallets: ${summary.wallets} (trader_candidate ${summary.traderCandidates}, airdrop_noise ${summary.airdropNoise}, low_activity ${summary.lowActivity})`,
  );
  lines.push(
    `- Required assets: ${summary.requiredAssets.length} (covered ${summary.coveredAssets}, missing ${summary.missingAssets.length})`,
  );
  lines.push(`- Swap-implied legs: ${summary.swapImpliedLegs}`);
  lines.push(`- Unpriced legs: ${summary.unpricedLegs}`);
  lines.push(
    `- Stables: ${summary.stables.length > 0 ? summary.stables.join(", ") : "none"}`,
  );
  lines.push("");

  lines.push("## Wallet screening", "");
  if (report.wallets.length === 0) {
    lines.push("No wallets.");
  } else {
    lines.push(
      "| wallet | records | pairedSwaps | inOnly | outOnly | activeTxCount | pairedRatio | activeRatio | suspiciousAirdropCount | classification |",
    );
    lines.push(
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|---|",
    );
    for (const wallet of report.wallets) {
      lines.push(
        `| ${cell(wallet.wallet)} | ${wallet.records} | ${wallet.pairedSwaps} | ${wallet.inOnly} | ${wallet.outOnly} | ${wallet.activeTxCount} | ${wallet.pairedRatio.toFixed(4)} | ${wallet.activeRatio.toFixed(4)} | ${wallet.suspiciousAirdropCount} | ${wallet.classification} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Required price assets", "");
  if (report.priceRequirements.length === 0) {
    lines.push("No canonical price assets required by the stored legs.");
  } else {
    lines.push(
      "| asset | legs | trades | minTs | maxTs | coveredLegs | missingLegs | covered |",
    );
    lines.push("|---|---:|---:|---|---|---:|---:|---|");
    for (const requirement of report.priceRequirements) {
      lines.push(
        `| ${cell(requirement.asset)} | ${requirement.legs} | ${requirement.trades} | ${formatTs(requirement.minTs)} | ${formatTs(requirement.maxTs)} | ${requirement.coveredLegs} | ${requirement.missingLegs} | ${
          requirement.covered === null
            ? "unverified"
            : requirement.covered
              ? "yes"
              : "no"
        } |`,
      );
    }
  }
  lines.push("");

  lines.push("## Missing price backfill", "");
  if (report.priceDb === null) {
    lines.push(
      "No price db was provided, so coverage is unverified. Re-run `requirements` with `--price-db` (or `RECON_PRICE_DB`) and backfill missing anchors with:",
    );
    lines.push("", "```bash", `python3 ${BACKFILL_SCRIPT} run`, `python3 ${BACKFILL_SCRIPT} series`, "```");
  } else if (summary.missingAssets.length > 0) {
    lines.push(
      `Missing assets: ${summary.missingAssets.join(", ")}. Backfill historical anchors and rebuild the price series:`,
    );
    lines.push("", "```bash", `python3 ${BACKFILL_SCRIPT} run`, `python3 ${BACKFILL_SCRIPT} series`, "```");
    lines.push(
      `Then verify: \`python3 ${BACKFILL_SCRIPT} verify --compact\` and re-run \`requirements\` with the same \`--price-db\`.`,
    );
  } else {
    lines.push("All required prices are covered; no backfill needed.");
    lines.push(
      `To rebuild series after price db updates: \`python3 ${BACKFILL_SCRIPT} series\`.`,
    );
  }
  lines.push("");

  lines.push("## Swap-implied and unpriced tokens", "");
  lines.push(
    `- Swap-implied legs (unpriced side opposite a stable/covered canonical side): ${report.swapImpliedLegs}`,
  );
  lines.push(
    `- Unpriced legs (no stable/covered opposing side): ${report.unpricedLegs}`,
  );
  lines.push("");
  if (report.unpricedTokens.length === 0) {
    lines.push("No unpriced token legs.");
  } else {
    lines.push("| token | symbol | legs | sampleTxHash |");
    lines.push("|---|---|---:|---|");
    for (const token of report.unpricedTokens) {
      lines.push(
        `| ${cell(token.token ?? "native")} | ${cell(token.symbol ?? "")} | ${token.legs} | ${cell(token.sampleTxHash)} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Workflow", "");
  lines.push("1. `discover` candidate wallets for the chain.");
  lines.push("2. `history` to store the on-chain trade legs.");
  lines.push(
    "3. `requirements` to screen wallets and verify external price coverage.",
  );
  lines.push(
    "4. Backfill missing anchors with the fetch script, then re-run `requirements` until coverage is complete.",
  );
  lines.push(
    "5. `enrich` with the price db; long-tail tokens derive USD only from swap pairing.",
  );
  lines.push("6. `log` / verify, then ledger.");
  lines.push("");
  lines.push(
    "Note: on Solana, `activeTxCount` requires D28 method metadata (only `method` or `nonce` counts as active); when absent, >=3 paired swaps with >=20% paired ratio is used as the active-gate fallback.",
  );
  lines.push("");

  return `${lines.join("\n")}`;
}
