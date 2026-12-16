/**
 * The ports every data source implements.
 *
 * Stages depend on these shapes, never on a source's wire format.
 */
import type {
  Address,
  Network,
  PoolKey,
  TokenAddress,
  TxHash,
} from "../domain/types";

/** A pool a trade happened in. */
export interface PoolSnapshot {
  network: Network;
  /** Opaque pool identifier as the source names it. */
  pool: PoolKey;
  name: string;
  /** 24 hour volume in USD. */
  volumeUsd24h: number;
  reserveUsd: number;
}

/** A single trade as the source saw it. */
export interface TradeTick {
  network: Network;
  pool: PoolKey;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  /** Unix seconds. */
  blockTimestamp: number;
  kind: "buy" | "sell";
  fromToken: TokenAddress;
  toToken: TokenAddress;
  fromAmountBaseUnits: bigint;
  toAmountBaseUnits: bigint;
  fromDecimals: number;
  toDecimals: number;
  volumeUsd: number;
  /**
   * The USD price of one whole token, as the source reported it.
   *
   * A pool knows the price of the tokens it trades, so the price comes free
   * with the trade instead of costing a rate limited lookup later.
   */
  fromPriceUsd: number;
  toPriceUsd: number;
}

/** A token movement of one wallet, as the source saw it. */
export interface FlowTick {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  blockTimestamp: number;
  token: TokenAddress | null;
  symbol: string | null;
  decimals: number;
  direction: "in" | "out";
  amountBaseUnits: bigint;
  /** USD value of the movement, when the source can price it. */
  usdValue: number | null;
}

/** Transaction level facts about one wallet's transaction. */
export interface TxTick {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  blockTimestamp: number;
  method: string | null;
  nonce: number | null;
  gasUsed: bigint | null;
  gasLimit: bigint | null;
  gasPrice: bigint | null;
  feeUsd: number | null;
  /** Native-coin fee in base units (wei / lamports), when the source reports it. */
  feeNative: bigint | null;
}

/** A source failure that must never be mistaken for an exhausted page. */
export class SourceError extends Error {
  constructor(
    readonly provider: string,
    message: string,
    readonly retryable = true,
    readonly status?: number,
  ) {
    super(message);
    this.name = "SourceError";
  }
}

/** One page of results plus the cursor that continues it. */
export interface Page<T> {
  items: T[];
  /** Null when the source has no more pages. */
  next: string | null;
  /** Which provider answered this page, when the caller needs provenance. */
  provider?: string;
}

/** The price and the unit of one token. */
export interface TokenInfo {
  /** USD price of one whole token. Null when no source prices it. */
  usdRate: number | null;
  /**
   * Decimals of the token. Null when no source reports them, which is a
   * different statement from zero decimals.
   */
  decimals: number | null;
}

/** Pools ranked by volume on one network. */
export interface PoolSource {
  topPools(network: Network, page: number): Promise<Page<PoolSnapshot>>;
}

/** Trades inside one pool. */
export interface PoolTradeSource {
  poolTrades(network: Network, pool: PoolKey): Promise<Page<TradeTick>>;
}

/** One wallet's token movements, newest first. */
export interface WalletFlowSource {
  walletFlows(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<FlowTick>>;
}

/** One wallet's transactions, newest first. */
export interface WalletTxSource {
  walletTransactions(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<TxTick>>;
}

/** The price and unit of one token. */
export interface TokenPriceSource {
  tokenInfo(network: Network, token: TokenAddress): Promise<TokenInfo>;
}
