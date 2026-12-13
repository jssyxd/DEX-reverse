export type WalletLabel = 'bot' | 'human' | 'mixed' | 'unknown';
export type FreqTier = 'UHFT' | 'HFT' | 'MFT' | 'LFT';
export type AssetCategory = 'mainstream' | 'hip3_rwa' | 'alt';
export type AssetFocus = 'mainstream' | 'hip3_rwa' | 'mixed';

export interface WalletRecord {
  address: string;
  chain: string;
  display_name: string | null;
  source: string;
  account_value_usd: number;
  total_pnl_usd: number;
  total_volume_usd: number;
  roi: number;
  trade_count: number;
  unique_orders: number;
  first_seen_ms: number | null;
  last_active_ms: number | null;
  bot_score: number;
  quality_score: number;
  label: WalletLabel;
  freq_tier: FreqTier;
  asset_focus: AssetFocus;
  notes: string;
}

export interface TradeFill {
  tx_hash: string;
  tid: string;
  oid: string;
  address: string;
  chain: string;
  timestamp_ms: number;
  asset: string;
  category: AssetCategory;
  side: string;
  price_usd: number;
  size_base: number;
  notional_usd: number;
  closed_pnl_usd: number;
  fee_usd: number;
  is_maker: boolean;
  has_cloid: boolean;
  is_twap: boolean;
  protocol: string;
  is_perp: boolean;
  is_rwa: boolean;
}

export interface WalletFeatures {
  address: string;
  calc_time_ms: number;
  sample_trades: number;
  unique_orders: number;
  span_hours: number;
  orders_per_hour: number;
  orders_per_day: number;
  freq_tier: FreqTier;
  inter_trade_cv: number;
  inter_trade_median_sec: number;
  sub_5s_burst_ratio: number;
  active_hours_entropy: number;
  active_hours_count: number;
  weekend_ratio: number;
  size_cv: number;
  hold_time_median_hours: number;
  win_rate: number;
  pnl_stability: number;
  direction_consistency: number;
  maker_ratio: number;
  cloid_ratio: number;
  twap_ratio: number;
  mainstream_share: number;
  hip3_rwa_share: number;
  bot_score: number;
  quality_score: number;
  label: WalletLabel;
  signals: string[];
}

export interface AssetBreakdownItem {
  asset: string;
  category: AssetCategory;
  trades: number;
  notional_usd: number;
  closed_pnl_usd: number;
}

export interface AnalyzedWalletBundle {
  wallet: WalletRecord;
  features: WalletFeatures;
  hourly_counts: number[];
  top_assets: AssetBreakdownItem[];
  trades: TradeFill[];
}

export interface ExperimentDataset {
  generated_at_ms: number;
  source: string;
  scanned_candidates: number;
  analyzed_with_fills: number;
  wallets: AnalyzedWalletBundle[];
}
