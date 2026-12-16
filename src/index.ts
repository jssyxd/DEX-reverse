/**
 * The public surface of the engine.
 *
 * A caller picks a stage, gives it the store and the sources it needs, and
 * reads typed results back. The wire formats of GeckoTerminal and Blockscout
 * stay inside the adapters.
 */
export { Store } from "./store/store";
export type { LegInput, TradeInput } from "./store/store";

export { DiscoverStage } from "./stages/discover";
export type { DiscoverOptions, DiscoverSummary } from "./stages/discover";

export { HistoryStage } from "./stages/history";
export type { HistoryOptions, HistorySummary } from "./stages/history";

export { ClassifyStage, classify } from "./stages/classify";
export type { ClassifyOptions } from "./stages/classify";

export { computeFeatures } from "./stages/features";
export {
  BOT_GAS_PRICE_CV,
  BOT_INTERVAL_CV,
  BOT_METHOD_CONCENTRATION,
  BOT_MAX_IDLE_HOURS,
  BOT_MIN_HOUR_ENTROPY,
  BOT_SIZE_CONCENTRATION,
  BOT_SIZE_CV,
  BOT_TRADES_PER_DAY,
  MIN_SWAPS_FOR_SWAP_SAMPLE,
  MIN_TRADES_FOR_VERDICT,
} from "./stages/features";

export { GeckoTerminal } from "./sources/adapters";
export { Blockscout } from "./sources/blockscout";
export { SolanaHistory } from "./sources/solana";
export { ChainHistory } from "./sources/chain-history";
export { GeckoTerminalPrice } from "./sources/price";
export { RpcWalletFlows } from "./sources/rpc";

export { exportWalletCsv, toCsv, tradeToCsvRows, formatHumanAmount } from "./export/tx-csv";
export type { TxCsvRow } from "./export/tx-csv";

export * from "./domain/types";
export {
  candidateId,
  nativeTokenAddress,
  parseAddress,
  parseCandidateId,
  parseTokenAddress,
  parseTxHash,
  poolKey,
  tradeId,
  WRAPPED_SOL_MINT,
} from "./domain/ids";
