/**
 * Pure FIFO trade ledger over stored recon TradeRecord facts.
 *
 * The ledger never invents USD values. Legs carry `usdValue` only when a
 * caller or enrichment already established it; otherwise cost, proceeds, and
 * PnL stay null with an explicit reason. Token identity is by native asset or
 * contract address (lowercase on EVM, exact mint on Solana), never by symbol.
 */
import type { LegRow, Network, TradeRecord } from "../domain/types";
import { formatHumanAmount } from "../export/tx-csv";
import {
  NATIVE_ASSETS,
  canonicalAsset,
  deriveTradeSemantics,
  isStableToken,
} from "./enrich";

export type CostSource = "provided" | "swap_out_usd" | "swap_in_usd" | "unknown";

export interface LedgerToken {
  /** Deterministic identity: `native:<ASSET>` or contract address/mint. */
  key: string;
  address: string | null;
  symbol: string | null;
  asset: string | null;
  isNative: boolean;
  isStable: boolean;
}

export interface LedgerPosition {
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  asset: string | null;
  openTs: number;
  closeTs: number | null;
  holdingSeconds: number | null;
  quantity: number;
  quantityBaseUnits: string;
  costUsd: number | null;
  proceedsUsd: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  matchedLegs: number;
  matchedTxs: string[];
  txs: string[];
  status: "open" | "closed";
  pnlUnavailableReason: string | null;
}

export interface InventoryLot {
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  asset: string | null;
  openedTs: number;
  txHash: string;
  blockNumber: number;
  decimals: number;
  quantity: number;
  quantityBaseUnits: string;
  costBasisUsd: number | null;
  avgCostUsd: number | null;
  costSource: CostSource;
}

export interface OpenInventory {
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  asset: string | null;
  quantity: number;
  quantityBaseUnits: string;
  costBasisUsd: number | null;
  avgCostUsd: number | null;
  openedTs: number;
  lots: InventoryLot[];
}

export interface UnmatchedOutflow {
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  asset: string | null;
  txHash: string;
  blockNumber: number;
  blockTimestamp: number;
  quantity: number;
  quantityBaseUnits: string;
  decimals: number;
  usdValue: number | null;
  reason: "no_acquired_inventory";
}

export interface UnpricedOutflow {
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  asset: string | null;
  txHash: string;
  blockNumber: number;
  blockTimestamp: number;
  quantity: number;
  quantityBaseUnits: string;
  decimals: number;
  costBasisUsd: number | null;
  proceedsUsd: number | null;
  reason: string;
  reasons: string[];
}

export interface RealizedDisposal {
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  asset: string | null;
  txHash: string;
  blockNumber: number;
  blockTimestamp: number;
  quantity: number;
  quantityBaseUnits: string;
  decimals: number;
  costBasisUsd: number | null;
  proceedsUsd: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  reason: string | null;
  reasons: string[];
}

export interface RealizedPnlToken {
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  asset: string | null;
  disposedQuantity: number;
  costBasisUsd: number | null;
  proceedsUsd: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  disposals: number;
  unpricedOutflows: number;
  unmatchedOutflows: number;
  pnlUnavailableReasons: string[];
}

export interface RealizedPnlTotal {
  costBasisUsd: number | null;
  proceedsUsd: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  disposals: number;
  complete: boolean;
  pnlUnavailableReasons: string[];
}

export interface RealizedPnlReport {
  byToken: Record<string, RealizedPnlToken>;
  total: RealizedPnlTotal;
  disposals: RealizedDisposal[];
  unpricedOutflows: UnpricedOutflow[];
  unmatchedOutflows: UnmatchedOutflow[];
}

export interface SkippedLeg {
  txHash: string;
  blockNumber: number;
  blockTimestamp: number;
  direction: "in" | "out";
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  decimals: number;
  amountBaseUnits: string;
  reason: "unknown_decimals" | "amount_unknown";
}

export interface NonTradeRecord {
  network: Network;
  wallet: string;
  txHash: string;
  blockNumber: number;
  blockTimestamp: number;
  action: "wrap_unwrap";
  reason: "wrap_unwrap_non_trade";
}

export interface SessionTokenChange {
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  asset: string | null;
  quantity: number;
  quantityBaseUnits: string;
  decimals: number;
}

export interface SessionSummary {
  network: Network;
  wallet: string;
  blockNumber: number;
  txCount: number;
  txHashes: string[];
  firstTs: number;
  lastTs: number;
  netTokenChanges: Record<string, SessionTokenChange>;
  volumeUsd: number | null;
}

export interface PeriodBalance {
  token: string;
  tokenAddress: string | null;
  symbol: string | null;
  asset: string | null;
  quantity: number;
  quantityBaseUnits: string;
  decimals: number;
  markValueUsd: number | null;
  markSource: "last_leg_usd" | null;
}

export interface LedgerReport {
  network: Network | null;
  wallet: string | null;
  tradeCount: number;
  legCount: number;
  positions: LedgerPosition[];
  lots: InventoryLot[];
  openInventory: OpenInventory[];
  realizedPnl: RealizedPnlReport;
  unmatchedOutflows: UnmatchedOutflow[];
  unpricedOutflows: UnpricedOutflow[];
  skippedLegs: SkippedLeg[];
  nonTradeTrades: NonTradeRecord[];
  sessionSummaries: SessionSummary[];
  periodBalances: PeriodBalance[];
  asOf: number | null;
}

export interface BuildLedgerOptions {
  asOf?: number | null;
  network?: Network;
  wallet?: string;
}

export interface LedgerWalletSummary {
  network: Network | null;
  wallet: string | null;
  trades: number;
  legs: number;
  positions: number;
  closedPositions: number;
  openPositions: number;
  realizedPnlUsd: number | null;
  realizedPnlComplete: boolean;
  unpricedOutflows: number;
  unmatchedOutflows: number;
  skippedLegs: number;
  nonTradeTrades: number;
  openInventoryTokens: number;
  openInventoryLots: number;
  sessions: number;
  asOf: number | null;
}

export interface LedgerSummary {
  network: Network | null;
  wallets: number;
  trades: number;
  legs: number;
  positions: number;
  closedPositions: number;
  openPositions: number;
  realizedPnlUsd: number | null;
  realizedPnlComplete: boolean;
  unpricedOutflows: number;
  unmatchedOutflows: number;
  skippedLegs: number;
  nonTradeTrades: number;
  openInventoryTokens: number;
  openInventoryLots: number;
  sessions: number;
  asOf: number | null;
  perWallet: LedgerWalletSummary[];
}

interface PreparedLeg {
  leg: LegRow;
  token: LedgerToken;
  units: bigint;
  decimals: number;
  usd: number | null;
}

interface LotState {
  token: LedgerToken;
  decimals: number;
  remainingUnits: bigint;
  costBasisUsd: number | null;
  costSource: CostSource;
  openedTs: number;
  txHash: string;
  blockNumber: number;
}

interface EpisodeState {
  token: LedgerToken;
  decimals: number;
  openTs: number;
  acquiredUnits: bigint;
  disposedUnits: bigint;
  remainingUnits: bigint;
  consumedCostUsd: number;
  consumedCostKnown: boolean;
  proceedsUsd: number;
  proceedsKnown: boolean;
  matchedLegs: number;
  txHashes: string[];
  txSeen: Set<string>;
  reasons: Set<string>;
}

interface TokenPnlState {
  token: LedgerToken;
  decimals: number;
  disposedUnits: bigint;
  costKnown: boolean;
  costSum: number;
  proceedsKnown: boolean;
  proceedsSum: number;
  pnlKnown: boolean;
  pnlSum: number;
  disposals: number;
  unpricedOutflows: number;
  unmatchedOutflows: number;
  reasons: Set<string>;
}

interface SessionState {
  network: Network;
  wallet: string;
  blockNumber: number;
  txHashes: string[];
  txSeen: Set<string>;
  firstTs: number;
  lastTs: number;
  netByToken: Map<
    string,
    { token: LedgerToken; decimals: number; units: bigint }
  >;
  volumeSum: number;
  volumeKnown: boolean;
}

interface MarkState {
  token: LedgerToken;
  decimals: number;
  unitUsd: number;
}

interface ProcessState {
  lotsByToken: Map<string, LotState[]>;
  activeEpisodes: Map<string, EpisodeState>;
  closedPositions: LedgerPosition[];
  realizedByToken: Map<string, TokenPnlState>;
  disposals: RealizedDisposal[];
  unmatchedOutflows: UnmatchedOutflow[];
  unpricedOutflows: UnpricedOutflow[];
  skippedLegs: SkippedLeg[];
  nonTradeTrades: NonTradeRecord[];
  sessions: Map<string, SessionState>;
  markByToken: Map<string, MarkState>;
}

const EMPTY_STATE = (): ProcessState => ({
  lotsByToken: new Map(),
  activeEpisodes: new Map(),
  closedPositions: [],
  realizedByToken: new Map(),
  disposals: [],
  unmatchedOutflows: [],
  unpricedOutflows: [],
  skippedLegs: [],
  nonTradeTrades: [],
  sessions: new Map(),
  markByToken: new Map(),
});

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortTrades(trades: TradeRecord[]): TradeRecord[] {
  return [...trades].sort(
    (a, b) =>
      a.blockTimestamp - b.blockTimestamp ||
      compareText(a.txHash, b.txHash) ||
      compareText(String(a.network), String(b.network)) ||
      compareText(String(a.wallet), String(b.wallet)),
  );
}

function walletScopeKey(network: Network, wallet: string): string {
  return network === "solana" ? wallet : wallet.toLowerCase();
}

function tradeScopeKey(network: Network, wallet: string): string {
  return `${network}|${walletScopeKey(network, wallet)}`;
}

function tokenMeta(
  network: Network,
  leg: Pick<LegRow, "token" | "symbol">,
): LedgerToken {
  if (leg.token === null) {
    const native = NATIVE_ASSETS[network];
    return {
      key: `native:${native.asset}`,
      address: null,
      symbol: leg.symbol ?? native.symbol,
      asset: native.asset,
      isNative: true,
      isStable: false,
    };
  }
  const address = network === "solana" ? leg.token : leg.token.toLowerCase();
  return {
    key: address,
    address,
    symbol: leg.symbol,
    asset: canonicalAsset(network, { token: leg.token, symbol: leg.symbol }),
    isNative: false,
    isStable: isStableToken(network, leg.token),
  };
}

function finiteUsd(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function humanNumber(units: bigint, decimals: number): number {
  if (decimals <= 0) return Number(units);
  const value = Number(formatHumanAmount(units, decimals));
  return Number.isFinite(value) ? value : 0;
}

function convertUnits(units: bigint, fromDecimals: number, toDecimals: number): bigint {
  if (fromDecimals === toDecimals) return units;
  if (fromDecimals < toDecimals) {
    return units * 10n ** BigInt(toDecimals - fromDecimals);
  }
  return units / 10n ** BigInt(fromDecimals - toDecimals);
}

function addTx(episode: EpisodeState, txHash: string): void {
  if (episode.txSeen.has(txHash)) return;
  episode.txSeen.add(txHash);
  episode.txHashes.push(txHash);
}

function prepareLegs(
  network: Network,
  trade: TradeRecord,
  state: ProcessState,
): PreparedLeg[] {
  const prepared: PreparedLeg[] = [];
  const ordered = [...trade.legs].sort(
    (a, b) =>
      compareText(a.direction, b.direction) ||
      compareText(a.token ?? "~native", b.token ?? "~native"),
  );
  for (const leg of ordered) {
    const token = tokenMeta(network, leg);
    if (!Number.isInteger(leg.decimals) || leg.decimals <= 0) {
      state.skippedLegs.push({
        txHash: trade.txHash,
        blockNumber: trade.blockNumber,
        blockTimestamp: trade.blockTimestamp,
        direction: leg.direction,
        token: token.key,
        tokenAddress: token.address,
        symbol: token.symbol,
        decimals: leg.decimals,
        amountBaseUnits: leg.amountBaseUnits.toString(),
        reason: "unknown_decimals",
      });
      continue;
    }
    if (leg.amountBaseUnits <= 0n) {
      state.skippedLegs.push({
        txHash: trade.txHash,
        blockNumber: trade.blockNumber,
        blockTimestamp: trade.blockTimestamp,
        direction: leg.direction,
        token: token.key,
        tokenAddress: token.address,
        symbol: token.symbol,
        decimals: leg.decimals,
        amountBaseUnits: leg.amountBaseUnits.toString(),
        reason: "amount_unknown",
      });
      continue;
    }
    prepared.push({
      leg,
      token,
      units: leg.amountBaseUnits,
      decimals: leg.decimals,
      usd: finiteUsd(leg.usdValue),
    });
  }
  return prepared;
}

function updateMark(state: ProcessState, item: PreparedLeg): void {
  if (item.usd === null) return;
  const human = humanNumber(item.units, item.decimals);
  if (!(human > 0)) return;
  const unitUsd = item.usd / human;
  if (!Number.isFinite(unitUsd) || unitUsd < 0) return;
  const existing = state.markByToken.get(item.token.key);
  if (existing && existing.decimals !== item.decimals) {
    state.markByToken.set(item.token.key, {
      token: item.token,
      decimals: item.decimals,
      unitUsd,
    });
    return;
  }
  state.markByToken.set(item.token.key, {
    token: item.token,
    decimals: item.decimals,
    unitUsd,
  });
}

function allocateMissing(
  usdValues: (number | null)[],
  totalKnownUsd: number,
): (number | null)[] {
  const result = [...usdValues];
  const missing: number[] = [];
  let knownSum = 0;
  for (let i = 0; i < result.length; i++) {
    const value = result[i]!;
    if (value === null) missing.push(i);
    else knownSum += value;
  }
  if (missing.length !== 1) return result;
  const remaining = totalKnownUsd - knownSum;
  if (!Number.isFinite(remaining) || remaining < 0) return result;
  result[missing[0]!] = remaining;
  return result;
}

function distributeTotalCost(
  providedUsd: (number | null)[],
  totalCostUsd: number,
): (number | null)[] {
  if (providedUsd.length === 0) return [];
  const result: (number | null)[] = [...providedUsd];
  const missing: number[] = [];
  let knownSum = 0;
  for (let i = 0; i < result.length; i++) {
    const value = result[i]!;
    if (value === null) missing.push(i);
    else knownSum += value;
  }
  if (missing.length === 0) {
    if (knownSum > 0) {
      return result.map((value) => totalCostUsd * ((value as number) / knownSum));
    }
    const share = totalCostUsd / result.length;
    return result.map(() => share);
  }
  const remaining = totalCostUsd - knownSum;
  if (remaining >= 0) {
    const share = remaining / missing.length;
    for (const index of missing) result[index] = share;
    return result;
  }
  if (knownSum > 0) {
    return result.map((value) =>
      value === null ? null : totalCostUsd * (value / knownSum),
    );
  }
  const share = totalCostUsd / result.length;
  return result.map(() => share);
}

function sessionFor(
  state: ProcessState,
  trade: TradeRecord,
): SessionState {
  const key = `${trade.network}|${trade.wallet}|${trade.blockNumber}`;
  let session = state.sessions.get(key);
  if (session === undefined) {
    session = {
      network: trade.network,
      wallet: trade.wallet,
      blockNumber: trade.blockNumber,
      txHashes: [],
      txSeen: new Set(),
      firstTs: trade.blockTimestamp,
      lastTs: trade.blockTimestamp,
      netByToken: new Map(),
      volumeSum: 0,
      volumeKnown: true,
    };
    state.sessions.set(key, session);
  }
  if (!session.txSeen.has(trade.txHash)) {
    session.txSeen.add(trade.txHash);
    session.txHashes.push(trade.txHash);
  }
  if (trade.blockTimestamp < session.firstTs) session.firstTs = trade.blockTimestamp;
  if (trade.blockTimestamp > session.lastTs) session.lastTs = trade.blockTimestamp;
  const volume = finiteUsd(trade.volumeUsd);
  if (volume !== null) session.volumeSum += volume;
  else session.volumeKnown = false;
  return session;
}

function recordSessionLeg(
  session: SessionState,
  item: PreparedLeg,
): void {
  const existing = session.netByToken.get(item.token.key);
  const signed = item.leg.direction === "in" ? item.units : -item.units;
  if (existing === undefined) {
    session.netByToken.set(item.token.key, {
      token: item.token,
      decimals: item.decimals,
      units: signed,
    });
    return;
  }
  const converted = convertUnits(signed, item.decimals, existing.decimals);
  existing.units += converted;
}

function addLot(
  state: ProcessState,
  item: PreparedLeg,
  costUsd: number | null,
  costSource: CostSource,
  trade: TradeRecord,
): void {
  const lots = state.lotsByToken.get(item.token.key) ?? [];
  lots.push({
    token: item.token,
    decimals: item.decimals,
    remainingUnits: item.units,
    costBasisUsd: costUsd,
    costSource,
    openedTs: trade.blockTimestamp,
    txHash: trade.txHash,
    blockNumber: trade.blockNumber,
  });
  state.lotsByToken.set(item.token.key, lots);

  let episode = state.activeEpisodes.get(item.token.key);
  if (episode === undefined) {
    episode = {
      token: item.token,
      decimals: item.decimals,
      openTs: trade.blockTimestamp,
      acquiredUnits: 0n,
      disposedUnits: 0n,
      remainingUnits: 0n,
      consumedCostUsd: 0,
      consumedCostKnown: true,
      proceedsUsd: 0,
      proceedsKnown: true,
      matchedLegs: 0,
      txHashes: [],
      txSeen: new Set(),
      reasons: new Set(),
    };
    state.activeEpisodes.set(item.token.key, episode);
  }
  episode.acquiredUnits += convertUnits(
    item.units,
    item.decimals,
    episode.decimals,
  );
  episode.remainingUnits += convertUnits(
    item.units,
    item.decimals,
    episode.decimals,
  );
  episode.matchedLegs += 1;
  addTx(episode, trade.txHash);
}

function pnlTokenState(
  state: ProcessState,
  token: LedgerToken,
  decimals: number,
): TokenPnlState {
  let stats = state.realizedByToken.get(token.key);
  if (stats === undefined) {
    stats = {
      token,
      decimals,
      disposedUnits: 0n,
      costKnown: true,
      costSum: 0,
      proceedsKnown: true,
      proceedsSum: 0,
      pnlKnown: true,
      pnlSum: 0,
      disposals: 0,
      unpricedOutflows: 0,
      unmatchedOutflows: 0,
      reasons: new Set(),
    };
    state.realizedByToken.set(token.key, stats);
  }
  return stats;
}

function closeEpisode(
  state: ProcessState,
  episode: EpisodeState,
): void {
  const reasons = new Set(episode.reasons);
  const pnlNull = !(episode.consumedCostKnown && episode.proceedsKnown);
  const costUsd = episode.consumedCostKnown ? episode.consumedCostUsd : null;
  const proceedsUsd = episode.proceedsKnown ? episode.proceedsUsd : null;
  const pnlUsd =
    costUsd !== null && proceedsUsd !== null ? proceedsUsd - costUsd : null;
  if (pnlNull && reasons.size === 0) reasons.add("pnl_unavailable");
  const pnlPct =
    pnlUsd !== null && costUsd !== null && costUsd > 0
      ? (pnlUsd / costUsd) * 100
      : null;
  const reasonList = [...reasons].sort(compareText);
  state.closedPositions.push({
    token: episode.token.key,
    tokenAddress: episode.token.address,
    symbol: episode.token.symbol,
    asset: episode.token.asset,
    openTs: episode.openTs,
    closeTs: episode.openTs,
    holdingSeconds: 0,
    quantity: humanNumber(episode.disposedUnits, episode.decimals),
    quantityBaseUnits: episode.disposedUnits.toString(),
    costUsd,
    proceedsUsd,
    pnlUsd,
    pnlPct,
    matchedLegs: episode.matchedLegs,
    matchedTxs: [...episode.txHashes],
    txs: [...episode.txHashes],
    status: "closed",
    pnlUnavailableReason: pnlUsd === null ? reasonList.join(";") : null,
  });
  state.activeEpisodes.delete(episode.token.key);
}

function closeEpisodeAt(
  state: ProcessState,
  episode: EpisodeState,
  closeTs: number,
): void {
  const before = state.closedPositions.length;
  closeEpisode(state, episode);
  const position = state.closedPositions[before];
  if (position !== undefined) {
    position.closeTs = closeTs;
    position.holdingSeconds = Math.max(0, closeTs - episode.openTs);
  }
}

function consumeInventory(
  state: ProcessState,
  item: PreparedLeg,
  proceedsUsd: number | null,
  trade: TradeRecord,
): void {
  let remaining = item.units;
  let matchedUnits = item.units;
  let matchedCostSum = 0;
  let matchedCostKnown = true;
  let matchedAny = false;

  const lots = state.lotsByToken.get(item.token.key) ?? [];
  while (remaining > 0n && lots.length > 0) {
    const lot = lots[0]!;
    const neededInLot = convertUnits(remaining, item.decimals, lot.decimals);
    if (neededInLot <= 0n) break;
    const takeInLot =
      neededInLot >= lot.remainingUnits ? lot.remainingUnits : neededInLot;
    if (takeInLot <= 0n) {
      lots.shift();
      continue;
    }
    matchedAny = true;

    let consumedCost: number | null;
    if (lot.costBasisUsd === null) {
      consumedCost = null;
      matchedCostKnown = false;
    } else if (takeInLot >= lot.remainingUnits) {
      consumedCost = lot.costBasisUsd;
    } else {
      const lotHuman = humanNumber(lot.remainingUnits, lot.decimals);
      const takeHuman = humanNumber(takeInLot, lot.decimals);
      const ratio = lotHuman > 0 ? takeHuman / lotHuman : 0;
      consumedCost = lot.costBasisUsd * Math.min(1, Math.max(0, ratio));
    }
    if (consumedCost === null) {
      matchedCostKnown = false;
    } else {
      matchedCostSum += consumedCost;
    }

    if (takeInLot >= lot.remainingUnits) {
      lots.shift();
    } else {
      lot.remainingUnits -= takeInLot;
      if (lot.costBasisUsd !== null && consumedCost !== null) {
        lot.costBasisUsd -= consumedCost;
      }
    }

    remaining -= convertUnits(takeInLot, lot.decimals, item.decimals);
  }
  if (lots.length === 0) state.lotsByToken.delete(item.token.key);
  else state.lotsByToken.set(item.token.key, lots);

  matchedUnits = item.units - remaining;
  const totalUnitsHuman = humanNumber(item.units, item.decimals);
  const matchedHuman = humanNumber(matchedUnits, item.decimals);
  const matchedRatio =
    item.units > 0n
      ? matchedUnits === item.units
        ? 1
        : totalUnitsHuman > 0
          ? matchedHuman / totalUnitsHuman
          : 0
      : 0;
  const matchedProceeds =
    proceedsUsd === null ? null : proceedsUsd * matchedRatio;

  if (remaining > 0n) {
    const unmatchedHuman = humanNumber(remaining, item.decimals);
    const unmatchedProceeds =
      proceedsUsd === null
        ? null
        : totalUnitsHuman > 0
          ? proceedsUsd * (unmatchedHuman / totalUnitsHuman)
          : null;
    state.unmatchedOutflows.push({
      token: item.token.key,
      tokenAddress: item.token.address,
      symbol: item.token.symbol,
      asset: item.token.asset,
      txHash: trade.txHash,
      blockNumber: trade.blockNumber,
      blockTimestamp: trade.blockTimestamp,
      quantity: unmatchedHuman,
      quantityBaseUnits: remaining.toString(),
      decimals: item.decimals,
      usdValue: unmatchedProceeds,
      reason: "no_acquired_inventory",
    });
    const pnlStats = pnlTokenState(state, item.token, item.decimals);
    pnlStats.unmatchedOutflows += 1;
    pnlStats.reasons.add("unmatched_outflows");
    pnlStats.pnlKnown = false;
  }

  if (!matchedAny || matchedUnits <= 0n) return;

  const tokenStats = pnlTokenState(state, item.token, item.decimals);
  tokenStats.disposals += 1;
  tokenStats.disposedUnits += matchedUnits;
  const costBasis = matchedCostKnown ? matchedCostSum : null;
  if (costBasis === null) {
    tokenStats.costKnown = false;
    tokenStats.reasons.add("unknown_cost_basis");
  } else {
    tokenStats.costSum += costBasis;
  }
  if (matchedProceeds === null) {
    tokenStats.proceedsKnown = false;
    tokenStats.reasons.add("missing_proceeds_usd");
  } else {
    tokenStats.proceedsSum += matchedProceeds;
  }

  const reasons: string[] = [];
  if (costBasis === null) reasons.push("unknown_cost_basis");
  if (matchedProceeds === null) reasons.push("missing_proceeds_usd");
  const pnlUsd =
    costBasis !== null && matchedProceeds !== null
      ? matchedProceeds - costBasis
      : null;
  if (pnlUsd === null) {
    tokenStats.pnlKnown = false;
    for (const reason of reasons) tokenStats.reasons.add(reason);
    state.unpricedOutflows.push({
      token: item.token.key,
      tokenAddress: item.token.address,
      symbol: item.token.symbol,
      asset: item.token.asset,
      txHash: trade.txHash,
      blockNumber: trade.blockNumber,
      blockTimestamp: trade.blockTimestamp,
      quantity: matchedHuman,
      quantityBaseUnits: matchedUnits.toString(),
      decimals: item.decimals,
      costBasisUsd: costBasis,
      proceedsUsd: matchedProceeds,
      reason: reasons.join(";"),
      reasons,
    });
    tokenStats.unpricedOutflows += 1;
  } else {
    tokenStats.pnlSum += pnlUsd;
  }
  const pnlPct =
    pnlUsd !== null && costBasis !== null && costBasis > 0
      ? (pnlUsd / costBasis) * 100
      : null;
  state.disposals.push({
    token: item.token.key,
    tokenAddress: item.token.address,
    symbol: item.token.symbol,
    asset: item.token.asset,
    txHash: trade.txHash,
    blockNumber: trade.blockNumber,
    blockTimestamp: trade.blockTimestamp,
    quantity: matchedHuman,
    quantityBaseUnits: matchedUnits.toString(),
    decimals: item.decimals,
    costBasisUsd: costBasis,
    proceedsUsd: matchedProceeds,
    pnlUsd,
    pnlPct,
    reason: pnlUsd === null ? reasons.join(";") : null,
    reasons,
  });

  const episode = state.activeEpisodes.get(item.token.key);
  if (episode === undefined) return;
  episode.matchedLegs += 1;
  addTx(episode, trade.txHash);
  if (costBasis === null) {
    episode.consumedCostKnown = false;
    episode.reasons.add("unknown_cost_basis");
  } else {
    episode.consumedCostUsd += costBasis;
  }
  if (matchedProceeds === null) {
    episode.proceedsKnown = false;
    episode.reasons.add("missing_proceeds_usd");
  } else {
    episode.proceedsUsd += matchedProceeds;
  }
  const matchedInEpisode = convertUnits(
    matchedUnits,
    item.decimals,
    episode.decimals,
  );
  episode.disposedUnits += matchedInEpisode;
  episode.remainingUnits -= matchedInEpisode;
  if (episode.remainingUnits <= 0n) {
    episode.remainingUnits = 0n;
    closeEpisodeAt(state, episode, trade.blockTimestamp);
  }
}

function processTrade(
  state: ProcessState,
  trade: TradeRecord,
  network: Network,
): void {
  const session = sessionFor(state, trade);
  const prepared = prepareLegs(network, trade, state);
  for (const item of prepared) {
    recordSessionLeg(session, item);
    updateMark(state, item);
  }
  if (prepared.length === 0) return;

  const semantics = deriveTradeSemantics(network, trade.legs, {
    method: trade.method,
    feeNative: trade.feeNative,
  });
  if (semantics.action === "wrap_unwrap") {
    state.nonTradeTrades.push({
      network,
      wallet: trade.wallet,
      txHash: trade.txHash,
      blockNumber: trade.blockNumber,
      blockTimestamp: trade.blockTimestamp,
      action: "wrap_unwrap",
      reason: "wrap_unwrap_non_trade",
    });
    return;
  }

  const outLegs = prepared
    .filter((item) => item.leg.direction === "out")
    .sort((a, b) => compareText(a.token.key, b.token.key));
  const inLegs = prepared
    .filter((item) => item.leg.direction === "in")
    .sort((a, b) => compareText(a.token.key, b.token.key));

  if (semantics.action === "transfer_in") {
    for (const item of inLegs) {
      const cost = item.usd;
      addLot(state, item, cost, cost === null ? "unknown" : "provided", trade);
    }
    return;
  }

  if (semantics.action === "transfer_out") {
    for (const item of outLegs) {
      consumeInventory(state, item, item.usd, trade);
    }
    return;
  }

  if (semantics.action !== "swap") return;

  const outUsd = outLegs.map((item) => item.usd);
  const inUsd = inLegs.map((item) => item.usd);
  const outAllPriced = outUsd.length > 0 && outUsd.every((value) => value !== null);
  const inAllPriced = inUsd.length > 0 && inUsd.every((value) => value !== null);
  const outTotal = outAllPriced
    ? outUsd.reduce<number>((sum, value) => sum + (value as number), 0)
    : null;
  const inTotal = inAllPriced
    ? inUsd.reduce<number>((sum, value) => sum + (value as number), 0)
    : null;

  let outProceeds = [...outUsd];
  if (!outAllPriced && inTotal !== null) {
    outProceeds = allocateMissing(outProceeds, inTotal);
  }

  let inCosts: (number | null)[];
  let inCostSource: CostSource;
  if (outTotal !== null) {
    inCosts = distributeTotalCost(inUsd, outTotal);
    inCostSource = "swap_out_usd";
  } else if (inAllPriced) {
    inCosts = [...inUsd];
    inCostSource = "provided";
  } else {
    inCosts = [...inUsd];
    inCostSource = inCosts.some((value) => value !== null)
      ? "provided"
      : "unknown";
  }

  for (let i = 0; i < outLegs.length; i++) {
    consumeInventory(state, outLegs[i]!, outProceeds[i] ?? null, trade);
  }
  for (let i = 0; i < inLegs.length; i++) {
    const cost = inCosts[i] ?? null;
    addLot(state, inLegs[i]!, cost, cost === null ? "unknown" : inCostSource, trade);
  }
}

function buildOpenInventory(
  state: ProcessState,
): { lots: InventoryLot[]; openInventory: OpenInventory[] } {
  const flatLots: InventoryLot[] = [];
  const grouped: OpenInventory[] = [];
  const keys = [...state.lotsByToken.keys()].sort(compareText);
  for (const key of keys) {
    const lots = (state.lotsByToken.get(key) ?? []).filter(
      (lot) => lot.remainingUnits > 0n,
    );
    if (lots.length === 0) continue;
    const mapped: InventoryLot[] = lots.map((lot) => {
      const quantity = humanNumber(lot.remainingUnits, lot.decimals);
      const avgCostUsd =
        lot.costBasisUsd !== null && quantity > 0
          ? lot.costBasisUsd / quantity
          : null;
      return {
        token: lot.token.key,
        tokenAddress: lot.token.address,
        symbol: lot.token.symbol,
        asset: lot.token.asset,
        openedTs: lot.openedTs,
        txHash: lot.txHash,
        blockNumber: lot.blockNumber,
        decimals: lot.decimals,
        quantity,
        quantityBaseUnits: lot.remainingUnits.toString(),
        costBasisUsd: lot.costBasisUsd,
        avgCostUsd,
        costSource: lot.costSource,
      };
    });
    flatLots.push(...mapped);
    const first = lots[0]!;
    let quantity = 0;
    let quantityBaseUnits = 0n;
    let costKnown = true;
    let costSum = 0;
    let openedTs = first.openedTs;
    for (const lot of lots) {
      quantity += humanNumber(lot.remainingUnits, lot.decimals);
      quantityBaseUnits += convertUnits(
        lot.remainingUnits,
        lot.decimals,
        first.decimals,
      );
      if (lot.costBasisUsd === null) costKnown = false;
      else costSum += lot.costBasisUsd;
      if (lot.openedTs < openedTs) openedTs = lot.openedTs;
    }
    const costBasisUsd = costKnown ? costSum : null;
    grouped.push({
      token: first.token.key,
      tokenAddress: first.token.address,
      symbol: first.token.symbol,
      asset: first.token.asset,
      quantity,
      quantityBaseUnits: quantityBaseUnits.toString(),
      costBasisUsd,
      avgCostUsd: costBasisUsd !== null && quantity > 0 ? costBasisUsd / quantity : null,
      openedTs,
      lots: mapped,
    });
  }
  return { lots: flatLots, openInventory: grouped };
}

function buildOpenPositions(state: ProcessState): LedgerPosition[] {
  const positions: LedgerPosition[] = [...state.closedPositions];
  const keys = [...state.activeEpisodes.keys()].sort(compareText);
  for (const key of keys) {
    const episode = state.activeEpisodes.get(key)!;
    const lots = (state.lotsByToken.get(key) ?? []).filter(
      (lot) => lot.remainingUnits > 0n,
    );
    let remainingUnits = 0n;
    let quantity = 0;
    let costKnown = lots.length > 0;
    let costSum = 0;
    for (const lot of lots) {
      remainingUnits += convertUnits(
        lot.remainingUnits,
        lot.decimals,
        episode.decimals,
      );
      quantity += humanNumber(lot.remainingUnits, lot.decimals);
      if (lot.costBasisUsd === null) costKnown = false;
      else costSum += lot.costBasisUsd;
    }
    const reasons = new Set<string>(["open_position"]);
    if (lots.length === 0 || !costKnown) reasons.add("unknown_cost_basis");
    const reasonList = [...reasons].sort(compareText);
    positions.push({
      token: episode.token.key,
      tokenAddress: episode.token.address,
      symbol: episode.token.symbol,
      asset: episode.token.asset,
      openTs: episode.openTs,
      closeTs: null,
      holdingSeconds: null,
      quantity,
      quantityBaseUnits: remainingUnits.toString(),
      costUsd: costKnown ? costSum : null,
      proceedsUsd: null,
      pnlUsd: null,
      pnlPct: null,
      matchedLegs: episode.matchedLegs,
      matchedTxs: [...episode.txHashes],
      txs: [...episode.txHashes],
      status: "open",
      pnlUnavailableReason: reasonList.join(";"),
    });
  }
  return positions.sort(
    (a, b) =>
      a.openTs - b.openTs ||
      compareText(a.token, b.token) ||
      compareText(a.status, b.status) ||
      (a.closeTs ?? Number.MAX_SAFE_INTEGER) - (b.closeTs ?? Number.MAX_SAFE_INTEGER),
  );
}

function buildRealizedPnl(
  state: ProcessState,
): RealizedPnlReport {
  const byToken: Record<string, RealizedPnlToken> = {};
  const keys = [...state.realizedByToken.keys()].sort(compareText);
  let totalCostKnown = true;
  let totalCost = 0;
  let totalProceedsKnown = true;
  let totalProceeds = 0;
  let totalPnlKnown = true;
  let totalPnl = 0;
  let totalDisposals = 0;
  const totalReasons = new Set<string>();

  for (const key of keys) {
    const stats = state.realizedByToken.get(key)!;
    const reasons = new Set(stats.reasons);
    if (stats.unmatchedOutflows > 0) reasons.add("unmatched_outflows");
    if (stats.unpricedOutflows > 0) {
      for (const reason of stats.reasons) {
        if (reason !== "unmatched_outflows") reasons.add(reason);
      }
    }
    const complete =
      stats.pnlKnown &&
      stats.unmatchedOutflows === 0 &&
      stats.unpricedOutflows === 0;
    const pnlUsd = complete ? stats.pnlSum : null;
    const costBasisUsd = stats.costKnown ? stats.costSum : null;
    const proceedsUsd = stats.proceedsKnown ? stats.proceedsSum : null;
    const pnlPct =
      pnlUsd !== null && costBasisUsd !== null && costBasisUsd > 0
        ? (pnlUsd / costBasisUsd) * 100
        : null;
    const reasonList = [...reasons].sort(compareText);
    byToken[key] = {
      token: stats.token.key,
      tokenAddress: stats.token.address,
      symbol: stats.token.symbol,
      asset: stats.token.asset,
      disposedQuantity: humanNumber(stats.disposedUnits, stats.decimals),
      costBasisUsd,
      proceedsUsd,
      pnlUsd,
      pnlPct,
      disposals: stats.disposals,
      unpricedOutflows: stats.unpricedOutflows,
      unmatchedOutflows: stats.unmatchedOutflows,
      pnlUnavailableReasons: reasonList,
    };

    totalDisposals += stats.disposals;
    if (!stats.costKnown) totalCostKnown = false;
    else totalCost += stats.costSum;
    if (!stats.proceedsKnown) totalProceedsKnown = false;
    else totalProceeds += stats.proceedsSum;
    if (!complete) {
      totalPnlKnown = false;
      for (const reason of reasonList) totalReasons.add(reason);
    } else {
      totalPnl += stats.pnlSum;
    }
  }
  if (state.unmatchedOutflows.length > 0) {
    totalPnlKnown = false;
    totalReasons.add("unmatched_outflows");
  }
  if (state.unpricedOutflows.length > 0) {
    totalPnlKnown = false;
    for (const outflow of state.unpricedOutflows) {
      for (const reason of outflow.reasons) totalReasons.add(reason);
    }
  }
  const complete = totalPnlKnown && totalReasons.size === 0;
  const totalCostBasisUsd = totalCostKnown ? totalCost : null;
  const totalProceedsUsd = totalProceedsKnown ? totalProceeds : null;
  const totalPnlUsd = complete ? totalPnl : null;
  const totalPnlPct =
    totalPnlUsd !== null && totalCostBasisUsd !== null && totalCostBasisUsd > 0
      ? (totalPnlUsd / totalCostBasisUsd) * 100
      : null;

  return {
    byToken,
    total: {
      costBasisUsd: totalCostBasisUsd,
      proceedsUsd: totalProceedsUsd,
      pnlUsd: totalPnlUsd,
      pnlPct: totalPnlPct,
      disposals: totalDisposals,
      complete,
      pnlUnavailableReasons: [...totalReasons].sort(compareText),
    },
    disposals: [...state.disposals],
    unpricedOutflows: [...state.unpricedOutflows],
    unmatchedOutflows: [...state.unmatchedOutflows],
  };
}

function buildSessionSummaries(state: ProcessState): SessionSummary[] {
  const sessions = [...state.sessions.values()].sort(
    (a, b) =>
      compareText(a.network, b.network) ||
      compareText(a.wallet, b.wallet) ||
      a.blockNumber - b.blockNumber,
  );
  return sessions.map((session) => {
    const netTokenChanges: Record<string, SessionTokenChange> = {};
    const keys = [...session.netByToken.keys()].sort(compareText);
    for (const key of keys) {
      const item = session.netByToken.get(key)!;
      const quantity = humanNumber(item.units, item.decimals);
      netTokenChanges[key] = {
        token: item.token.key,
        tokenAddress: item.token.address,
        symbol: item.token.symbol,
        asset: item.token.asset,
        quantity: Object.is(quantity, -0) ? 0 : quantity,
        quantityBaseUnits: item.units.toString(),
        decimals: item.decimals,
      };
    }
    return {
      network: session.network,
      wallet: session.wallet,
      blockNumber: session.blockNumber,
      txCount: session.txHashes.length,
      txHashes: [...session.txHashes],
      firstTs: session.firstTs,
      lastTs: session.lastTs,
      netTokenChanges,
      volumeUsd: session.volumeKnown ? session.volumeSum : null,
    };
  });
}

function buildPeriodBalances(
  state: ProcessState,
): PeriodBalance[] {
  const balances: PeriodBalance[] = [];
  const keys = [...state.lotsByToken.keys()].sort(compareText);
  for (const key of keys) {
    const lots = (state.lotsByToken.get(key) ?? []).filter(
      (lot) => lot.remainingUnits > 0n,
    );
    if (lots.length === 0) continue;
    const first = lots[0]!;
    let quantity = 0;
    let baseUnits = 0n;
    for (const lot of lots) {
      quantity += humanNumber(lot.remainingUnits, lot.decimals);
      baseUnits += convertUnits(
        lot.remainingUnits,
        lot.decimals,
        first.decimals,
      );
    }
    const mark = state.markByToken.get(key);
    const markValueUsd =
      mark !== undefined && Number.isFinite(quantity * mark.unitUsd)
        ? quantity * mark.unitUsd
        : null;
    balances.push({
      token: first.token.key,
      tokenAddress: first.token.address,
      symbol: first.token.symbol,
      asset: first.token.asset,
      quantity,
      quantityBaseUnits: baseUnits.toString(),
      decimals: first.decimals,
      markValueUsd,
      markSource: markValueUsd === null ? null : "last_leg_usd",
    });
  }
  return balances;
}

function processTrades(
  trades: TradeRecord[],
  networkHint: Network | undefined,
): ProcessState {
  const state = EMPTY_STATE();
  const sorted = sortTrades(trades);
  for (const trade of sorted) {
    processTrade(state, trade, trade.network ?? networkHint ?? "eth");
  }
  return state;
}

export function buildLedger(
  trades: TradeRecord[],
  options: BuildLedgerOptions = {},
): LedgerReport {
  const sorted = sortTrades(trades);
  if (sorted.length > 0) {
    const first = sorted[0]!;
    const firstWallet = String(first.wallet);
    const firstScope = tradeScopeKey(first.network, firstWallet);
    for (const trade of sorted) {
      const tradeWallet = String(trade.wallet);
      if (tradeScopeKey(trade.network, tradeWallet) !== firstScope) {
        throw new Error(
          `buildLedger requires one (network, wallet) scope; got ${first.network}:${firstWallet} and ${trade.network}:${tradeWallet}`,
        );
      }
      if (options.network !== undefined && trade.network !== options.network) {
        throw new Error(
          `buildLedger network option "${options.network}" does not match trade network "${trade.network}"`,
        );
      }
      if (
        options.wallet !== undefined &&
        walletScopeKey(trade.network, options.wallet) !==
          walletScopeKey(trade.network, tradeWallet)
      ) {
        throw new Error(
          `buildLedger wallet option "${options.wallet}" does not match trade wallet "${tradeWallet}"`,
        );
      }
    }
  }
  const network =
    options.network ?? sorted[0]?.network ?? null;
  const wallet =
    options.wallet ?? (sorted[0]?.wallet !== undefined ? String(sorted[0].wallet) : null);
  const asOf =
    options.asOf !== undefined && options.asOf !== null ? options.asOf : null;
  if (asOf !== null && (!Number.isFinite(asOf) || asOf < 0)) {
    throw new Error("asOf must be a non-negative unix timestamp");
  }
  const state = processTrades(sorted, network ?? undefined);
  const inventory = buildOpenInventory(state);
  const positions = buildOpenPositions(state);
  const realizedPnl = buildRealizedPnl(state);
  const sessionSummaries = buildSessionSummaries(state);
  let periodBalances: PeriodBalance[] = [];
  if (asOf !== null) {
    const periodTrades = sorted.filter(
      (trade) => trade.blockTimestamp <= Math.floor(asOf),
    );
    const periodState = processTrades(periodTrades, network ?? undefined);
    periodBalances = buildPeriodBalances(periodState);
  }
  const legCount = sorted.reduce((sum, trade) => sum + trade.legs.length, 0);
  return {
    network,
    wallet,
    tradeCount: sorted.length,
    legCount,
    positions,
    lots: inventory.lots,
    openInventory: inventory.openInventory,
    realizedPnl,
    unmatchedOutflows: [...state.unmatchedOutflows],
    unpricedOutflows: [...state.unpricedOutflows],
    skippedLegs: [...state.skippedLegs],
    nonTradeTrades: [...state.nonTradeTrades],
    sessionSummaries,
    periodBalances,
    asOf,
  };
}

export function summarizeLedger(
  input: LedgerReport | LedgerReport[],
): LedgerSummary {
  const reports = Array.isArray(input) ? input : [input];
  const perWallet: LedgerWalletSummary[] = [];
  let trades = 0;
  let legs = 0;
  let positions = 0;
  let closedPositions = 0;
  let openPositions = 0;
  let unpricedOutflows = 0;
  let unmatchedOutflows = 0;
  let skippedLegs = 0;
  let nonTradeTrades = 0;
  let openInventoryTokens = 0;
  let openInventoryLots = 0;
  let sessions = 0;
  let realizedComplete = true;
  let realizedPnlSum = 0;
  let asOf: number | null = null;
  let network: Network | null = reports[0]?.network ?? null;

  for (const report of reports) {
    const closed = report.positions.filter((p) => p.status === "closed").length;
    const open = report.positions.length - closed;
    const complete = report.realizedPnl.total.complete;
    const pnl = report.realizedPnl.total.pnlUsd;
    perWallet.push({
      network: report.network,
      wallet: report.wallet,
      trades: report.tradeCount,
      legs: report.legCount,
      positions: report.positions.length,
      closedPositions: closed,
      openPositions: open,
      realizedPnlUsd: pnl,
      realizedPnlComplete: complete,
      unpricedOutflows: report.unpricedOutflows.length,
      unmatchedOutflows: report.unmatchedOutflows.length,
      skippedLegs: report.skippedLegs.length,
      nonTradeTrades: report.nonTradeTrades.length,
      openInventoryTokens: report.openInventory.length,
      openInventoryLots: report.lots.length,
      sessions: report.sessionSummaries.length,
      asOf: report.asOf,
    });
    trades += report.tradeCount;
    legs += report.legCount;
    positions += report.positions.length;
    closedPositions += closed;
    openPositions += open;
    unpricedOutflows += report.unpricedOutflows.length;
    unmatchedOutflows += report.unmatchedOutflows.length;
    skippedLegs += report.skippedLegs.length;
    nonTradeTrades += report.nonTradeTrades.length;
    openInventoryTokens += report.openInventory.length;
    openInventoryLots += report.lots.length;
    sessions += report.sessionSummaries.length;
    if (!complete || pnl === null) realizedComplete = false;
    else realizedPnlSum += pnl;
    if (asOf === null && report.asOf !== null) asOf = report.asOf;
    if (network === null && report.network !== null) network = report.network;
  }
  if (reports.length === 0) {
    realizedComplete = true;
    realizedPnlSum = 0;
  }
  return {
    network,
    wallets: reports.length,
    trades,
    legs,
    positions,
    closedPositions,
    openPositions,
    realizedPnlUsd: realizedComplete ? realizedPnlSum : null,
    realizedPnlComplete: realizedComplete,
    unpricedOutflows,
    unmatchedOutflows,
    skippedLegs,
    nonTradeTrades,
    openInventoryTokens,
    openInventoryLots,
    sessions,
    asOf,
    perWallet,
  };
}

export function renderLedgerJsonl(
  input: LedgerReport | LedgerReport[],
): string {
  const reports = Array.isArray(input) ? input : [input];
  if (reports.length === 0) return "";
  return `${reports.map((report) => JSON.stringify(report)).join("\n")}\n`;
}
