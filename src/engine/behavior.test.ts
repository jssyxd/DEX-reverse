import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAssetCategory,
  classifyFrequencyTier,
  extractFeatures,
  groupOrdersByOid,
  shannonEntropy24h,
} from './behavior';
import type { TradeFill } from './types';

function makeFill(overrides: Partial<TradeFill>): TradeFill {
  return {
    tx_hash: '0xabc',
    tid: '1',
    oid: '100',
    address: '0xwallet',
    chain: 'hyperliquid',
    timestamp_ms: 1_760_000_000_000,
    asset: 'BTC',
    category: 'mainstream',
    side: 'open_long',
    price_usd: 90000,
    size_base: 0.1,
    notional_usd: 9000,
    closed_pnl_usd: 0,
    fee_usd: 1.5,
    is_maker: false,
    has_cloid: false,
    is_twap: false,
    protocol: 'hyperliquid_perp',
    is_perp: true,
    is_rwa: false,
    ...overrides,
  };
}

test('classifyAssetCategory distinguishes mainstream, HIP-3, and RWA', () => {
  assert.deepEqual(classifyAssetCategory('BTC'), { category: 'mainstream', isRwa: false });
  assert.deepEqual(classifyAssetCategory('xyz:XYZ100'), { category: 'hip3_rwa', isRwa: true });
  assert.deepEqual(classifyAssetCategory('PAXG'), { category: 'hip3_rwa', isRwa: true });
  assert.deepEqual(classifyAssetCategory('SOME_MEME'), { category: 'alt', isRwa: false });
});

test('classifyFrequencyTier distinguishes UHFT, HFT, MFT, and LFT', () => {
  assert.equal(classifyFrequencyTier(120_000, 0.4, 0.001, 500), 'UHFT');
  assert.equal(classifyFrequencyTier(7_500, 5.0, 0.03, 1200), 'HFT');
  assert.equal(classifyFrequencyTier(180, 480, 2.5, 250), 'MFT');
  assert.equal(classifyFrequencyTier(4, 18000, 72, 40), 'LFT');
});

test('groupOrdersByOid merges multi-fill book sweeps into a single order', () => {
  const fills: TradeFill[] = [
    makeFill({ tid: '1', oid: 'oid-1', notional_usd: 5000, timestamp_ms: 1_760_000_000_000 }),
    makeFill({ tid: '2', oid: 'oid-1', notional_usd: 7000, timestamp_ms: 1_760_000_000_000 }),
    makeFill({ tid: '3', oid: 'oid-2', notional_usd: 3000, timestamp_ms: 1_760_000_060_000 }),
  ];
  const grouped = groupOrdersByOid(fills);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].notional_usd, 12000);
});

test('extractFeatures classifies systematic high-throughput maker bot accurately', () => {
  const baseTs = 1_760_000_000_000;
  const fills: TradeFill[] = [];
  for (let i = 0; i < 120; i++) {
    fills.push(
      makeFill({
        tid: String(i),
        oid: `bot-oid-${i}`,
        timestamp_ms: baseTs + i * 30_000, // metronomic 30s cadence over 1 hour (2880/day -> HFT)
        notional_usd: 10000,
        closed_pnl_usd: i % 2 === 1 ? 45 : 0,
        is_maker: true,
        has_cloid: true,
        side: i % 2 === 0 ? 'open_long' : 'close_long',
      })
    );
  }
  const feat = extractFeatures('0xbot', fills, baseTs + 5_000_000);
  assert.equal(feat.label, 'bot');
  assert.equal(feat.freq_tier, 'HFT');
  assert.ok(feat.bot_score >= 0.7, `Expected bot_score >= 0.7, got ${feat.bot_score}`);
  assert.equal(feat.unique_orders, 120);
  assert.ok(feat.inter_trade_cv < 0.05);
  assert.ok(feat.size_cv < 0.05);
});

test('extractFeatures classifies sparse book-sweeping whale as human LFT', () => {
  const baseTs = 1_760_000_000_000;
  const fills: TradeFill[] = [];
  // 5 manual orders separated by 12h, 40h, 8h, 25h, each sweeping 10 book levels
  const offsetsHours = [0, 12, 52, 60, 85];
  offsetsHours.forEach((h, orderIdx) => {
    for (let k = 0; k < 10; k++) {
      fills.push(
        makeFill({
          tid: `${orderIdx}-${k}`,
          oid: `whale-oid-${orderIdx}`,
          timestamp_ms: baseTs + h * 3_600_000,
          notional_usd: 25_000 + orderIdx * 15_000,
          is_maker: false,
          has_cloid: false,
        })
      );
    }
  });
  const feat = extractFeatures('0xhuman', fills, baseTs + 400_000_000);
  assert.equal(feat.label, 'human');
  assert.equal(feat.freq_tier, 'LFT');
  assert.equal(feat.unique_orders, 5);
  assert.ok(feat.bot_score < 0.36);
});

test('shannonEntropy24h measures uniform vs concentrated circadian spread', () => {
  const base = 1_760_000_000_000;
  const allHours = Array.from({ length: 24 }, (_, h) => base + h * 3_600_000);
  const singleHour = Array.from({ length: 10 }, () => base);
  assert.equal(shannonEntropy24h(allHours).entropy, 1);
  assert.equal(shannonEntropy24h(singleHour).entropy, 0);
});
