/**
 * Domain vocabulary for the wallet-screening engine.
 *
 * Everything a caller can observe is defined here. Wire shapes from
 * GeckoTerminal and Blockscout never appear outside `src/sources`.
 */

import type { Network } from "../chains";

/**
 * The chain is named in `src/chains.ts`, which also says how each chain is
 * reached. It is imported rather than declared here so the registry stays
 * the one place a chain is described.
 *
 * Solana is not in the union. Its addresses are base58 and its transaction
 * hash is a signature, so it needs its own adapter rather than an entry in
 * a map.
 */
export { isNetwork, NETWORKS } from "../chains";
export type { Network } from "../chains";

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

export type Address = Brand<string, "Address">;
export type TxHash = Brand<string, "TxHash">;
export type TokenAddress = Brand<string, "TokenAddress">;

/**
 * A pool as the source names it.
 *
 * GeckoTerminal does not always name a pool by its contract address. Some
 * pools carry a 32 byte id, others a compound `0x..-0x..` string, and all of
 * them work in the trades URL. The pool is therefore an opaque key.
 */
export type PoolKey = Brand<string, "PoolKey">;

/** `${network}:${address}` */
export type CandidateId = Brand<string, "CandidateId">;
/** `${network}:${txHash}:${address}` */
export type TradeId = Brand<string, "TradeId">;

export type SourceId =
  | "geckoterminal"
  | "blockscout"
  | "etherscan"
  | "routescan"
  | "solana"
  | "helius"
  | "rpc";

/** A wallet worth screening, found by the discovery stage. */
export interface Candidate {
  id: CandidateId;
  network: Network;
  address: Address;
  /** Trades observed during discovery. */
  tradeCount: number;
  buyCount: number;
  sellCount: number;
  totalVolumeUsd: number;
  distinctPools: number;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Dense rank by volume inside one network. */
  rank: number;
}

/**
 * One transaction of the screened wallet.
 *
 * `pairing` records how much of the swap we can actually see:
 * `paired` means both the outgoing and the incoming token were observed,
 * `partial` means only one side showed up (the wallet traded through a
 * router that appears as the counterparty), `unknown` means no token leg
 * was seen at all, only the transaction itself.
 */
export type Pairing = "paired" | "partial" | "unknown";

/**
 * One token movement of the screened wallet inside one transaction.
 *
 * The stored unit. A trade is derived by grouping the legs of one
 * transaction, so a swap never gets stored twice.
 *
 * A leg is identified by its transaction, its direction, and its token. Two
 * sources that describe the same movement therefore merge into one leg
 * instead of two rows that would double count the volume.
 */
export interface LegRow {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  blockTimestamp: number;
  /** Null for the chain's native coin. */
  token: TokenAddress | null;
  symbol: string | null;
  decimals: number;
  direction: "in" | "out";
  amountBaseUnits: bigint;
  usdValue: number | null;
}

/**
 * One transaction of the screened wallet, keyed by network, wallet, and
 * transaction hash. Two sources that describe the same transaction merge
 * into one row instead of creating two.
 */
export interface TradeRecord {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  blockTimestamp: number;
  /**
   * Which source described this trade.
   *
   * The sources sample the same wallet at different densities. Pool trade
   * flow is dense and recent, the explorer history is sparse and long. The
   * habit of a wallet can only be measured inside one sample, so the
   * source is part of the trade's identity.
   */
  source: SourceId;
  /** Which side of the swap the wallet took, when the source said so. */
  side: "buy" | "sell" | null;
  method: string | null;
  nonce: number | null;
  gasUsed: bigint | null;
  gasLimit: bigint | null;
  gasPrice: bigint | null;
  feeUsd: number | null;
  /** Native-coin fee in base units, when the source reported it. */
  feeNative: bigint | null;
  pairing: Pairing;
  volumeUsd: number | null;
  legs: LegRow[];
}

/** The legs of one transaction, grouped into a single trade of the wallet. */
export interface TradeView {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  blockTimestamp: number;
  method: string | null;
  nonce: number | null;
  pairing: Pairing;
  legs: LegRow[];
  /** Sum of the USD value of the outgoing legs. */
  volumeUsd: number | null;
  feeUsd: number | null;
  gasPrice: bigint | null;
}

/** Behavioral measurements computed from a wallet's trades. */
export interface Features {
  tradeCount: number;
  pairedTradeCount: number;
  activeDays: number;
  /**
   * Trades per day, extrapolated from the window the sample covers. A
   * sample of a few minutes gives a rate that would need a full day to
   * hold, so the number is read as a pace, not a daily count.
   */
  tradesPerDay: number;
  /** Seconds the sample covers. */
  sampleSpanSeconds: number;
  medianIntervalMs: number;
  /** Coefficient of variation of inter-trade gaps. Low means machine-like. */
  intervalCv: number;
  p90IntervalMs: number;
  medianTradeUsd: number;
  /**
   * Coefficient of variation of trade size. Low means machine-like.
   *
   * Null when no trade of the wallet could be priced, which says nothing
   * about the wallet's habit. A zero would say the sizes were identical,
   * and that is a different statement.
   */
  sizeCv: number | null;
  /** Share of trades repeating the most common size. High means machine-like. */
  sizeConcentration: number | null;
  /** Shannon entropy of the hour-of-day histogram, normalized to 0..1. */
  hourOfDayEntropy: number;
  /**
   * Longest circular run of UTC hours with no trades, over the sample.
   * Zero when every hour is active or the sample is empty; 23 when only
   * one hour of the day is active.
   */
  maxIdleHours: number;
  distinctTokens: number;
  /** Coefficient of variation of gas price across trades. */
  gasPriceCv: number;
  /**
   * Distinct contract methods called, relative to trade count.
   *
   * Null when too few of the wallet's transactions named a method, since a
   * wallet whose methods are all unknown looks uniform for the wrong
   * reason.
   */
  methodDiversity: number | null;
  buyRatio: number;
  totalVolumeUsd: number;
  /** Number of round-trip positions the wallet opened. */
  positionCount: number;
  /** Median holding time in seconds over closed positions. */
  holdingTimeMedianSeconds: number;
  /** Coefficient of variation of holding time. Low means fixed holding periods. */
  holdingTimeCv: number;
  /** Share of positions that added at least once. */
  addToPositionRatio: number;
}

export type EvidenceKind =
  | "interval-regularity"
  | "size-regularity"
  | "size-concentration"
  | "hour-spread"
  | "idle-window"
  | "gas-price-regularity"
  | "method-repetition"
  | "trade-rate"
  | "holding-regularity"
  | "thin-sample";

/** A candidate rule read off the wallet's behavior, plus how much of the book it explains. */
export interface RuleHypothesis {
  /** The rule in plain words. */
  rule: string;
  /** Share of the wallet's trades the rule explains, 0..1. */
  matchRate: number;
  /** The feature dimension the rule is derived from. */
  kind: EvidenceKind;
}

export interface Evidence {
  kind: EvidenceKind;
  /** What was measured, in the unit named by `unit`. */
  observed: number;
  /** The cut-off the measurement was compared against. */
  threshold: number;
  /** Which side of the threshold the observation falls on. */
  direction: "human" | "bot";
  unit: string;
  /** Plain sentence naming the signal. */
  note: string;
}

export type NonEmpty<T> = readonly [T, ...T[]];

/**
 * `insufficient` is the honest answer when the wallet has too little
 * history to tell a machine from a person.
 */
export type Classification = "human" | "bot" | "insufficient";

export interface Verdict {
  candidateId: CandidateId;
  network: Network;
  address: Address;
  classification: Classification;
  /** 0..1. Confidence in the human/bot direction. */
  confidence: number;
  features: Features;
  evidence: NonEmpty<Evidence>;
  /** Candidate rules and their match rates, strongest first. */
  ruleHypotheses: RuleHypothesis[];
  computedAt: number;
}
