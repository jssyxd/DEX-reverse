import 'dotenv/config';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import {
  buildTopAssets,
  classifyAssetCategory,
  computeHourlyCounts,
  determineAssetFocus,
  extractFeatures,
  formatTradesCsv,
} from './src/engine/behavior';
import type {
  AnalyzedWalletBundle,
  ExperimentDataset,
  TradeFill,
  WalletRecord,
} from './src/engine/types';

const PORT = 3000;
const DATA_PATH = path.resolve(process.cwd(), 'data/experiment_wallets.json');
const HL_LEADERBOARD_URL = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';

const SOLANA_MAINSTREAM_TOKENS = [
  { symbol: 'WSOL', address: 'So11111111111111111111111111111111111111112', category: 'mainstream' },
  { symbol: 'WBTC', address: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', category: 'mainstream' },
  { symbol: 'WETH', address: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', category: 'mainstream' },
  { symbol: 'USDY (RWA)', address: 'A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6', category: 'hip3_rwa' },
];

interface RawHyperliquidFill {
  coin?: string;
  px?: string | number;
  sz?: string | number;
  side?: string;
  time?: number;
  dir?: string;
  closedPnl?: string | number;
  hash?: string;
  oid?: string | number;
  crossed?: boolean;
  fee?: string | number;
  tid?: string | number;
  cloid?: string | null;
  twapId?: number | null;
}

interface RawLeaderboardRow {
  ethAddress: string;
  accountValue?: string;
  displayName?: string | null;
  windowPerformances?: [string, { pnl?: string; roi?: string; vlm?: string }][];
}

async function readDataset(): Promise<ExperimentDataset> {
  try {
    const raw = await fs.readFile(DATA_PATH, 'utf-8');
    return JSON.parse(raw) as ExperimentDataset;
  } catch {
    return {
      generated_at_ms: Date.now(),
      source: 'Hyperliquid Public Leaderboard + Info API (No Registration)',
      scanned_candidates: 0,
      analyzed_with_fills: 0,
      wallets: [],
    };
  }
}

async function writeDataset(dataset: ExperimentDataset): Promise<void> {
  await fs.mkdir(path.dirname(DATA_PATH), { recursive: true });
  await fs.writeFile(DATA_PATH, JSON.stringify(dataset, null, 2), 'utf-8');
}

async function hlPost<T>(body: Record<string, unknown>, retries = 3): Promise<T> {
  for (let attempt = 0; attempt < retries; attempt++) {
    const res = await fetch(HL_INFO_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; AlphaFlowResearch/1.0)',
      },
      body: JSON.stringify(body),
    });
    if (res.status === 429 && attempt < retries - 1) {
      await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt));
      continue;
    }
    if (!res.ok) {
      throw new Error(`Hyperliquid Info API error (${res.status})`);
    }
    return (await res.json()) as T;
  }
  throw new Error('Hyperliquid Info API rate limit exceeded');
}

function normalizeHlFills(address: string, rawFills: RawHyperliquidFill[]): TradeFill[] {
  const lower = address.toLowerCase();
  return rawFills.slice(0, 2000).map((item) => {
    const coin = String(item.coin ?? 'UNKNOWN');
    const px = Number(item.px ?? 0) || 0;
    const sz = Number(item.sz ?? 0) || 0;
    const { category, isRwa } = classifyAssetCategory(coin);
    let direction = String(item.dir ?? '').toLowerCase().replace(/\s+/g, '_');
    if (!direction) {
      direction = item.side === 'B' ? 'buy' : 'sell';
    }
    return {
      tx_hash: String(item.hash ?? ''),
      tid: String(item.tid ?? ''),
      oid: String(item.oid ?? ''),
      address: lower,
      chain: 'hyperliquid',
      timestamp_ms: Number(item.time ?? 0),
      asset: coin,
      category,
      side: direction,
      price_usd: px,
      size_base: sz,
      notional_usd: Math.round(px * sz * 10000) / 10000,
      closed_pnl_usd: Number(item.closedPnl ?? 0) || 0,
      fee_usd: Number(item.fee ?? 0) || 0,
      is_maker: !Boolean(item.crossed ?? true),
      has_cloid: Boolean(item.cloid),
      is_twap: item.twapId !== null && item.twapId !== undefined,
      protocol: coin.includes(':') ? 'hyperliquid_hip3' : 'hyperliquid_perp',
      is_perp: true,
      is_rwa: isRwa,
    };
  });
}

async function analyzeHyperliquidWallet(
  address: string,
  meta?: Partial<WalletRecord>
): Promise<AnalyzedWalletBundle> {
  const normalizedAddr = address.toLowerCase();
  const [rawFills, state] = await Promise.all([
    hlPost<RawHyperliquidFill[]>({
      type: 'userFills',
      user: normalizedAddr,
      aggregateByTime: false,
    }),
    hlPost<{ marginSummary?: { accountValue?: string } }>({
      type: 'clearinghouseState',
      user: normalizedAddr,
    }).catch(() => ({ marginSummary: { accountValue: '0' } })),
  ]);

  if (!Array.isArray(rawFills) || rawFills.length === 0) {
    throw new Error(`No Hyperliquid fills found for ${normalizedAddr}`);
  }

  const fills = normalizeHlFills(normalizedAddr, rawFills);
  const features = extractFeatures(normalizedAddr, fills);
  const timestamps = fills.map((f) => f.timestamp_ms);
  const acctVal =
    meta?.account_value_usd ??
    Math.round((Number(state?.marginSummary?.accountValue ?? 0) || 0) * 100) / 100;
  const realizedSamplePnl = fills.reduce((acc, f) => acc + f.closed_pnl_usd, 0);
  const sampleVol = fills.reduce((acc, f) => acc + f.notional_usd, 0);

  const wallet: WalletRecord = {
    address: normalizedAddr,
    chain: 'hyperliquid',
    display_name: meta?.display_name ?? null,
    source: meta?.source ?? 'hyperliquid_custom_lookup',
    account_value_usd: acctVal,
    total_pnl_usd: meta?.total_pnl_usd ?? Math.round(realizedSamplePnl * 100) / 100,
    total_volume_usd: meta?.total_volume_usd ?? Math.round(sampleVol * 100) / 100,
    roi: meta?.roi ?? 0,
    trade_count: fills.length,
    unique_orders: features.unique_orders,
    first_seen_ms: Math.min(...timestamps),
    last_active_ms: Math.max(...timestamps),
    bot_score: features.bot_score,
    quality_score: features.quality_score,
    label: features.label,
    freq_tier: features.freq_tier,
    asset_focus: determineAssetFocus(features),
    notes: meta?.notes ?? '',
  };

  return {
    wallet,
    features,
    hourly_counts: computeHourlyCounts(fills),
    top_assets: buildTopAssets(fills, 10),
    trades: [...fills].sort((a, b) => b.timestamp_ms - a.timestamp_ms).slice(0, 200),
  };
}

let cachedHip3: { ts: number; data: unknown[] } | null = null;

async function startServer() {
  const app = express();
  app.use(express.json());

  app.get('/api/dataset', async (_req, res) => {
    const dataset = await readDataset();
    res.json(dataset);
  });

  app.post('/api/analyze', async (req, res) => {
    const address = String(req.body?.address ?? '').trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
      res.status(400).json({ error: 'Invalid EVM/Hyperliquid wallet address (expected 0x + 40 hex chars).' });
      return;
    }

    try {
      const bundle = await analyzeHyperliquidWallet(address);
      const dataset = await readDataset();
      const filtered = dataset.wallets.filter(
        (w) => w.wallet.address.toLowerCase() !== bundle.wallet.address.toLowerCase()
      );
      dataset.wallets = [bundle, ...filtered];
      dataset.generated_at_ms = Date.now();
      dataset.analyzed_with_fills = Math.max(dataset.analyzed_with_fills, dataset.wallets.length);
      await writeDataset(dataset);
      res.json({ bundle, dataset });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to analyze wallet';
      res.status(404).json({ error: message });
    }
  });

  app.post('/api/discover', async (req, res) => {
    const windowKey = ['day', 'week', 'month'].includes(String(req.body?.window))
      ? String(req.body.window)
      : 'month';
    const minPnl = Math.max(0, Number(req.body?.minPnl ?? 50_000) || 50_000);
    const maxNew = Math.min(8, Math.max(1, Number(req.body?.count ?? 3) || 3));
    const assetFilter = String(req.body?.assetFilter ?? 'all');
    const freqFilter = String(req.body?.freqFilter ?? 'all');

    try {
      const lbRes = await fetch(HL_LEADERBOARD_URL, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AlphaFlowResearch/1.0)' },
      });
      if (!lbRes.ok) {
        throw new Error(`Leaderboard fetch failed (${lbRes.status})`);
      }
      const lbJson = (await lbRes.json()) as { leaderboardRows?: RawLeaderboardRow[] };
      const rows = lbJson.leaderboardRows ?? [];

      const candidates: Array<{
        address: string;
        displayName: string | null;
        acctVal: number;
        pnl: number;
        vlm: number;
        roi: number;
      }> = [];

      for (const row of rows) {
        const perfMap = new Map(row.windowPerformances ?? []);
        const wPerf = perfMap.get(windowKey);
        if (!wPerf) continue;
        const pnl = Number(wPerf.pnl ?? 0) || 0;
        const vlm = Number(wPerf.vlm ?? 0) || 0;
        const roi = Number(wPerf.roi ?? 0) || 0;
        const acctVal = Number(row.accountValue ?? 0) || 0;
        if (pnl >= minPnl && vlm > 0) {
          candidates.push({
            address: row.ethAddress.toLowerCase(),
            displayName: row.displayName ?? null,
            acctVal: Math.round(acctVal * 100) / 100,
            pnl: Math.round(pnl * 100) / 100,
            vlm: Math.round(vlm * 100) / 100,
            roi: Math.round(roi * 10000) / 10000,
          });
        }
      }

      candidates.sort((a, b) => b.pnl - a.pnl);
      const dataset = await readDataset();
      const existingMap = new Map(
        dataset.wallets.map((w) => [w.wallet.address.toLowerCase(), w])
      );

      const discovered: AnalyzedWalletBundle[] = [];
      let scanned = 0;
      for (const cand of candidates.slice(0, 30)) {
        if (discovered.length >= maxNew) break;
        if (existingMap.has(cand.address) && discovered.length < maxNew) continue;
        scanned += 1;
        await new Promise((r) => setTimeout(r, 350));
        try {
          const bundle = await analyzeHyperliquidWallet(cand.address, {
            display_name: cand.displayName,
            source: `hyperliquid_leaderboard_${windowKey}`,
            account_value_usd: cand.acctVal,
            total_pnl_usd: cand.pnl,
            total_volume_usd: cand.vlm,
            roi: cand.roi,
          });
          if (bundle.wallet.trade_count < 25) continue;
          if (assetFilter === 'hip3_rwa' && bundle.wallet.asset_focus !== 'hip3_rwa') continue;
          if (assetFilter === 'mainstream' && bundle.wallet.asset_focus !== 'mainstream') continue;
          if (freqFilter !== 'all' && bundle.features.freq_tier !== freqFilter) continue;
          discovered.push(bundle);
        } catch {
          // Skip addresses with empty fills
        }
      }

      for (const b of discovered) {
        existingMap.set(b.wallet.address.toLowerCase(), b);
      }

      dataset.wallets = Array.from(existingMap.values()).sort(
        (a, b) => b.wallet.total_pnl_usd - a.wallet.total_pnl_usd
      );
      dataset.generated_at_ms = Date.now();
      dataset.scanned_candidates += scanned;
      dataset.analyzed_with_fills = dataset.wallets.length;
      await writeDataset(dataset);

      res.json({
        discoveredCount: discovered.length,
        totalCandidatesMatching: candidates.length,
        dataset,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Discovery failed';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/hip3-dexs', async (_req, res) => {
    try {
      if (cachedHip3 && Date.now() - cachedHip3.ts < 300_000) {
        res.json({ dexs: cachedHip3.data });
        return;
      }
      const raw = await hlPost<Array<Record<string, unknown> | null>>({ type: 'perpDexs' });
      const dexs = raw
        .filter((d): d is Record<string, unknown> => d !== null && typeof d === 'object')
        .map((d) => ({
          name: String(d.name ?? ''),
          fullName: String(d.fullName ?? d.name ?? ''),
          deployer: String(d.deployer ?? ''),
          assets: Array.isArray(d.assetToStreamingOiCap)
            ? (d.assetToStreamingOiCap as [string, string][]).slice(0, 12).map(([asset, cap]) => ({
                asset,
                oiCap: Number(cap) || 0,
              }))
            : [],
        }));
      cachedHip3 = { ts: Date.now(), data: dexs };
      res.json({ dexs });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to fetch HIP-3 perpDexs';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/birdeye/status', (_req, res) => {
    const configured = Boolean(process.env.BIRDEYE_API_KEY && process.env.BIRDEYE_API_KEY.trim().length > 0);
    res.json({
      configured,
      tokens: SOLANA_MAINSTREAM_TOKENS,
    });
  });

  app.post('/api/birdeye/discover', async (req, res) => {
    const apiKey = process.env.BIRDEYE_API_KEY?.trim();
    if (!apiKey) {
      res.status(400).json({
        error: 'BIRDEYE_API_KEY is not configured in server environment secrets. Add it in AI Studio Secrets to enable live Solana token top-trader pulls.',
      });
      return;
    }
    const tokenAddress = String(req.body?.tokenAddress ?? SOLANA_MAINSTREAM_TOKENS[0].address);
    try {
      const url = `https://public-api.birdeye.so/defi/v2/tokens/top_traders?address=${encodeURIComponent(tokenAddress)}&time_frame=24h&sort_by=volume&sort_type=desc&offset=0&limit=5`;
      const beRes = await fetch(url, {
        headers: {
          'X-API-KEY': apiKey,
          'x-chain': 'solana',
          accept: 'application/json',
        },
      });
      if (!beRes.ok) {
        throw new Error(`Birdeye API returned ${beRes.status}`);
      }
      const beJson = await beRes.json();
      res.json({ items: beJson?.data?.items ?? [] });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Birdeye request failed';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/python-files', async (_req, res) => {
    const files = ['models.py', 'features.py', 'fetchers.py', 'run_experiment.py'];
    const result: Record<string, string> = {};
    for (const name of files) {
      try {
        result[name] = await fs.readFile(path.resolve(process.cwd(), 'python_engine', name), 'utf-8');
      } catch {
        result[name] = `# File not found: ${name}`;
      }
    }
    res.json({ files: result });
  });

  app.get('/api/export/wallet/:address.csv', async (req, res) => {
    const target = String(req.params.address ?? '').toLowerCase();
    const dataset = await readDataset();
    const match = dataset.wallets.find((w) => w.wallet.address.toLowerCase() === target);
    if (!match) {
      res.status(404).json({ error: 'Wallet not found' });
      return;
    }
    const csv = formatTradesCsv(match.trades);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="alphaflow-${target.slice(0, 10)}.csv"`);
    res.send(csv);
  });

  app.get('/api/export/dataset.json', async (_req, res) => {
    const dataset = await readDataset();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="alphaflow-wallets-dataset.json"');
    res.send(JSON.stringify(dataset, null, 2));
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AlphaFlow Behavioral Engine server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
