import type {
  AssetBreakdownItem,
  AssetCategory,
  AssetFocus,
  FreqTier,
  TradeFill,
  WalletFeatures,
  WalletLabel,
} from './types';

export function classifyFrequencyTier(
  ordersPerDay: number,
  interTradeMedianSec: number,
  holdTimeMedianHours: number,
  uniqueOrders: number
): FreqTier {
  if (ordersPerDay >= 100_000 || (uniqueOrders >= 100 && interTradeMedianSec > 0 && interTradeMedianSec < 0.8)) {
    return 'UHFT';
  }
  if (ordersPerDay >= 2_000) {
    return 'HFT';
  }
  if (ordersPerDay >= 20 || (ordersPerDay >= 12 && holdTimeMedianHours > 0 && holdTimeMedianHours <= 24)) {
    return 'MFT';
  }
  return 'LFT';
}

export const MAINSTREAM_ASSETS = new Set([
  'BTC', 'ETH', 'SOL', 'BNB', 'AVAX', 'LINK', 'ARB', 'OP', 'SUI',
  'LTC', 'XRP', 'DOGE', 'ADA', 'AAVE', 'UNI', 'MKR', 'HYPE',
  'WBTC', 'WETH', 'WSOL', 'USDC', 'USDT', 'ZEC',
]);

export const RWA_BASE_ASSETS = new Set([
  'PAXG', 'XAUT', 'ONDO', 'USDY', 'OUSG', 'BUIDL', 'SYRUP',
  'AAPL', 'NVDA', 'TSLA', 'MSFT', 'AMZN', 'META', 'GOOGL', 'AMD',
  'SPY', 'QQQ', 'GLD', 'SLV', 'GOLD', 'SILVER', 'OIL', 'USOIL', 'XYZ100',
]);

export function classifyAssetCategory(coin: string): { category: AssetCategory; isRwa: boolean } {
  const upper = coin.toUpperCase();
  if (upper.includes(':')) {
    return { category: 'hip3_rwa', isRwa: true };
  }
  if (RWA_BASE_ASSETS.has(upper)) {
    return { category: 'hip3_rwa', isRwa: true };
  }
  if (MAINSTREAM_ASSETS.has(upper)) {
    return { category: 'mainstream', isRwa: false };
  }
  return { category: 'alt', isRwa: false };
}

function round(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function sampleStd(values: number[]): number {
  if (values.length < 2) return 0;
  const avg = mean(values);
  const sqDiff = values.reduce((acc, v) => acc + (v - avg) ** 2, 0);
  return Math.sqrt(sqDiff / (values.length - 1));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export function coefficientOfVariation(values: number[]): number {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0);
  if (clean.length < 2) return 1.0;
  const avg = mean(clean);
  if (avg <= 1e-12) return 1.0;
  return sampleStd(clean) / avg;
}

export function shannonEntropy24h(timestampsMs: number[]): { entropy: number; activeHours: number } {
  const counts = new Array<number>(24).fill(0);
  let total = 0;
  for (const ts of timestampsMs) {
    const hour = Math.floor(ts / 3_600_000) % 24;
    if (hour >= 0 && hour < 24) {
      counts[hour] += 1;
      total += 1;
    }
  }
  if (total === 0) return { entropy: 0, activeHours: 0 };

  let entropy = 0;
  let activeHours = 0;
  for (const c of counts) {
    if (c > 0) {
      activeHours += 1;
      const p = c / total;
      entropy -= p * Math.log2(p);
    }
  }
  return {
    entropy: round(entropy / Math.log2(24), 4),
    activeHours,
  };
}

interface GroupedOrder {
  oid: string;
  timestamp_ms: number;
  asset: string;
  side: string;
  notional_usd: number;
}

export function groupOrdersByOid(sortedFills: TradeFill[]): GroupedOrder[] {
  const map = new Map<string, GroupedOrder>();
  for (const f of sortedFills) {
    const key = f.oid || `${f.timestamp_ms}:${f.asset}:${f.side}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        oid: key,
        timestamp_ms: f.timestamp_ms,
        asset: f.asset,
        side: f.side,
        notional_usd: f.notional_usd,
      });
    } else {
      existing.notional_usd += f.notional_usd;
      if (f.timestamp_ms < existing.timestamp_ms) {
        existing.timestamp_ms = f.timestamp_ms;
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => a.timestamp_ms - b.timestamp_ms);
}

function estimateHoldTimesHours(sortedFills: TradeFill[]): number[] {
  const openByAsset = new Map<string, number>();
  const holds: number[] = [];
  for (const fill of sortedFills) {
    const side = fill.side.toLowerCase();
    if (side.includes('open') || side === 'buy') {
      if (!openByAsset.has(fill.asset)) {
        openByAsset.set(fill.asset, fill.timestamp_ms);
      }
    } else if ((side.includes('close') || side === 'sell') && openByAsset.has(fill.asset)) {
      const openTs = openByAsset.get(fill.asset)!;
      holds.push(Math.max(0, (fill.timestamp_ms - openTs) / 3_600_000));
      if (side.includes('close')) {
        openByAsset.delete(fill.asset);
      }
    }
  }
  return holds;
}

export function extractFeatures(address: string, fills: TradeFill[], nowMs = Date.now()): WalletFeatures {
  if (fills.length === 0) {
    return {
      address,
      calc_time_ms: nowMs,
      sample_trades: 0,
      unique_orders: 0,
      span_hours: 0,
      orders_per_hour: 0,
      orders_per_day: 0,
      freq_tier: 'LFT',
      inter_trade_cv: 1.0,
      inter_trade_median_sec: 0,
      sub_5s_burst_ratio: 0,
      active_hours_entropy: 0,
      active_hours_count: 0,
      weekend_ratio: 0,
      size_cv: 1.0,
      hold_time_median_hours: 0,
      win_rate: 0,
      pnl_stability: 0,
      direction_consistency: 0,
      maker_ratio: 0,
      cloid_ratio: 0,
      twap_ratio: 0,
      mainstream_share: 0,
      hip3_rwa_share: 0,
      bot_score: 0,
      quality_score: 0,
      label: 'unknown',
      signals: ['Insufficient fills'],
    };
  }

  const ordered = [...fills].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  const n = ordered.length;
  const orders = groupOrdersByOid(ordered);
  const uOrders = orders.length;

  const spanHours = round(
    Math.max(0.01, (ordered[n - 1].timestamp_ms - ordered[0].timestamp_ms) / 3_600_000),
    2
  );
  const ordersPerHour = round(uOrders / spanHours, 2);
  const ordersPerDay = round(ordersPerHour * 24, 1);

  const intervalsSec: number[] = [];
  for (let i = 1; i < orders.length; i++) {
    intervalsSec.push((orders[i].timestamp_ms - orders[i - 1].timestamp_ms) / 1000);
  }
  const interCv = intervalsSec.length > 0 ? round(coefficientOfVariation(intervalsSec), 4) : 1.0;
  const interMedian = intervalsSec.length > 0 ? round(median(intervalsSec), 2) : 0;
  const sub5s =
    intervalsSec.length > 0
      ? intervalsSec.filter((dt) => dt <= 5).length / intervalsSec.length
      : 0;

  const { entropy: entropyNorm, activeHours } = shannonEntropy24h(
    orders.map((o) => o.timestamp_ms)
  );

  let weekendVol = 0;
  let totalVol = 0;
  for (const f of ordered) {
    totalVol += f.notional_usd;
    const dayIndex = (Math.floor(f.timestamp_ms / 86_400_000) + 3) % 7;
    if (dayIndex === 5 || dayIndex === 6) {
      weekendVol += f.notional_usd;
    }
  }
  const weekdayVol = totalVol - weekendVol;
  let weekendRatio = 0;
  if (weekdayVol > 0 && weekendVol > 0) {
    weekendRatio = round(Math.min(1.5, weekendVol / 2 / (weekdayVol / 5)), 4);
  } else if (weekendVol > 0 && spanHours >= 48) {
    weekendRatio = 1.0;
  }

  const orderNotionals = orders.map((o) => o.notional_usd).filter((v) => v > 0);
  const sizeCv = round(coefficientOfVariation(orderNotionals), 4);

  const holds = estimateHoldTimesHours(ordered);
  const holdMedian = holds.length > 0 ? round(median(holds), 3) : 0;
  const freqTier = classifyFrequencyTier(ordersPerDay, interMedian, holdMedian, uOrders);

  const closingPnls = ordered
    .map((f) => f.closed_pnl_usd)
    .filter((p) => Math.abs(p) > 1e-9);
  const winRate =
    closingPnls.length > 0
      ? round(closingPnls.filter((p) => p > 0).length / closingPnls.length, 4)
      : 0;

  let pnlStability = 0.5;
  if (closingPnls.length >= 4) {
    const avgPnl = mean(closingPnls);
    const stdPnl = sampleStd(closingPnls);
    pnlStability = round(Math.max(0, Math.min(1, 0.5 + (avgPnl / (stdPnl + 1e-6)) * 0.5)), 4);
  }

  let sameDir = 0;
  for (let i = 1; i < uOrders; i++) {
    if (orders[i].side === orders[i - 1].side) sameDir += 1;
  }
  const dirConsistency = uOrders > 1 ? round(sameDir / (uOrders - 1), 4) : 0;
  const makerRatio = round(ordered.filter((f) => f.is_maker).length / n, 4);
  const cloidRatio = round(ordered.filter((f) => f.has_cloid).length / n, 4);
  const twapRatio = round(ordered.filter((f) => f.is_twap).length / n, 4);

  const mainstreamVol = ordered
    .filter((f) => f.category === 'mainstream')
    .reduce((acc, f) => acc + f.notional_usd, 0);
  const hip3Vol = ordered
    .filter((f) => f.category === 'hip3_rwa')
    .reduce((acc, f) => acc + f.notional_usd, 0);
  const mainstreamShare = totalVol > 0 ? round(mainstreamVol / totalVol, 4) : 0;
  const hip3RwaShare = totalVol > 0 ? round(hip3Vol / totalVol, 4) : 0;

  let botScore = 0;
  const signals: string[] = [];

  if (cloidRatio >= 0.6) {
    botScore += 0.24;
    signals.push(`Programmatic client order IDs (${Math.round(cloidRatio * 100)}%)`);
  }
  if (ordersPerHour >= 40 && uOrders >= 50) {
    botScore += 0.28;
    signals.push(`Non-human order throughput (${ordersPerHour.toFixed(1)} orders/hr)`);
  } else if (ordersPerHour >= 15 && uOrders >= 40) {
    botScore += 0.14;
    signals.push(`High-cadence execution (${ordersPerHour.toFixed(1)} orders/hr)`);
  }
  if (sub5s >= 0.25 && uOrders >= 30) {
    botScore += 0.18;
    signals.push(`Rapid multi-order bursts <=5s (${Math.round(sub5s * 100)}%)`);
  } else if (interMedian > 0 && interMedian <= 15 && uOrders >= 30) {
    botScore += 0.12;
    signals.push(`Fast median order interval (${interMedian.toFixed(1)}s)`);
  }
  if (interCv < 0.45 && intervalsSec.length >= 10) {
    botScore += 0.14;
    signals.push(`Metronomic interval CV (${interCv.toFixed(2)})`);
  }
  if (sizeCv < 0.35 && orderNotionals.length >= 10) {
    botScore += 0.12;
    signals.push(`Uniform order sizing (size CV ${sizeCv.toFixed(2)})`);
  }
  if (entropyNorm >= 0.85 && activeHours >= 18) {
    botScore += 0.16;
    signals.push(`24/7 circadian coverage (${activeHours}/24 UTC hours)`);
  } else if (entropyNorm >= 0.72 && activeHours >= 14) {
    botScore += 0.08;
    signals.push(`Multi-session schedule (${activeHours}/24 UTC hours)`);
  }
  if (makerRatio >= 0.8) {
    botScore += 0.1;
    signals.push(`Resting quote / maker dominance (${Math.round(makerRatio * 100)}%)`);
  }
  if (twapRatio >= 0.1) {
    botScore += 0.12;
    signals.push(`Native TWAP execution (${Math.round(twapRatio * 100)}%)`);
  }
  if (weekendRatio >= 0.75) {
    botScore += 0.08;
    signals.push(`Consistent weekend volume (${weekendRatio.toFixed(2)}x weekday)`);
  }

  botScore = round(Math.min(1.0, botScore), 3);

  let label: WalletLabel = 'human';
  if (botScore >= 0.62) {
    label = 'bot';
  } else if (botScore >= 0.36) {
    label = 'mixed';
  } else if (signals.length === 0) {
    signals.push(
      `Discretionary cadence (${ordersPerHour.toFixed(1)} orders/hr, ${activeHours}/24 UTC hours, size CV ${sizeCv.toFixed(2)})`
    );
  }

  const samplePts = Math.min(25, (uOrders / 100) * 25);
  const winPts = Math.min(25, winRate * 35);
  const stabilityPts = pnlStability * 25;
  const focusPts = Math.min(15, (mainstreamShare + hip3RwaShare) * 15);
  const horizonPts = holdMedian >= 0.05 || ordersPerHour <= 40 ? 10 : 4;
  const qualityScore = round(
    Math.min(100, samplePts + winPts + stabilityPts + focusPts + horizonPts),
    1
  );

  return {
    address,
    calc_time_ms: nowMs,
    sample_trades: n,
    unique_orders: uOrders,
    span_hours: spanHours,
    orders_per_hour: ordersPerHour,
    orders_per_day: ordersPerDay,
    freq_tier: freqTier,
    inter_trade_cv: interCv,
    inter_trade_median_sec: interMedian,
    sub_5s_burst_ratio: round(sub5s, 4),
    active_hours_entropy: entropyNorm,
    active_hours_count: activeHours,
    weekend_ratio: weekendRatio,
    size_cv: sizeCv,
    hold_time_median_hours: holdMedian,
    win_rate: winRate,
    pnl_stability: pnlStability,
    direction_consistency: dirConsistency,
    maker_ratio: makerRatio,
    cloid_ratio: cloidRatio,
    twap_ratio: twapRatio,
    mainstream_share: mainstreamShare,
    hip3_rwa_share: hip3RwaShare,
    bot_score: botScore,
    quality_score: qualityScore,
    label,
    signals,
  };
}

export function determineAssetFocus(features: WalletFeatures): AssetFocus {
  if (features.hip3_rwa_share >= 0.1) return 'hip3_rwa';
  if (features.mainstream_share >= 0.5) return 'mainstream';
  return 'mixed';
}

export function computeHourlyCounts(fills: TradeFill[]): number[] {
  const counts = new Array<number>(24).fill(0);
  for (const f of fills) {
    const h = Math.floor(f.timestamp_ms / 3_600_000) % 24;
    if (h >= 0 && h < 24) counts[h] += 1;
  }
  return counts;
}

export function buildTopAssets(fills: TradeFill[], limit = 10): AssetBreakdownItem[] {
  const map = new Map<string, AssetBreakdownItem>();
  for (const f of fills) {
    const existing = map.get(f.asset);
    if (!existing) {
      map.set(f.asset, {
        asset: f.asset,
        category: f.category,
        trades: 1,
        notional_usd: round(f.notional_usd, 2),
        closed_pnl_usd: round(f.closed_pnl_usd, 2),
      });
    } else {
      existing.trades += 1;
      existing.notional_usd = round(existing.notional_usd + f.notional_usd, 2);
      existing.closed_pnl_usd = round(existing.closed_pnl_usd + f.closed_pnl_usd, 2);
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.notional_usd - a.notional_usd)
    .slice(0, limit);
}

export function formatTradesCsv(fills: TradeFill[]): string {
  const headers = [
    'timestamp_iso',
    'asset',
    'category',
    'side',
    'price_usd',
    'size_base',
    'notional_usd',
    'closed_pnl_usd',
    'fee_usd',
    'is_maker',
    'has_cloid',
    'oid',
    'tx_hash',
  ];
  const rows = fills.map((f) => [
    new Date(f.timestamp_ms).toISOString(),
    f.asset,
    f.category,
    f.side,
    f.price_usd,
    f.size_base,
    f.notional_usd,
    f.closed_pnl_usd,
    f.fee_usd,
    f.is_maker,
    f.has_cloid,
    f.oid,
    f.tx_hash,
  ]);
  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}
