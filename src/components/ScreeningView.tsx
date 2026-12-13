import { ArrowUpRight, Search } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import type { AnalyzedWalletBundle, FreqTier, WalletLabel } from '../engine/types';
import {
  focusDisplay,
  formatSignedUsd,
  labelDisplay,
  shortAddress,
} from '../utils/format';

export interface Hip3DexInfo {
  name: string;
  fullName: string;
  deployer: string;
  assets: Array<{ asset: string; oiCap: number }>;
}

interface ScreeningViewProps {
  wallets: AnalyzedWalletBundle[];
  hip3Dexs: Hip3DexInfo[];
  onInspectWallet: (address: string) => void;
  onAnalyzeAddress: (address: string) => Promise<void>;
  analyzingAddress: boolean;
  analyzeError: string | null;
}

export function ScreeningView({
  wallets,
  hip3Dexs,
  onInspectWallet,
  onAnalyzeAddress,
  analyzingAddress,
  analyzeError,
}: ScreeningViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [labelFilter, setLabelFilter] = useState<'all' | WalletLabel>('all');
  const [freqFilter, setFreqFilter] = useState<'all' | FreqTier>('all');
  const [focusFilter, setFocusFilter] = useState<'all' | 'mainstream' | 'hip3_rwa'>('all');
  const [customAddr, setCustomAddr] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return wallets.filter((bundle) => {
      const { wallet, features, top_assets } = bundle;
      if (labelFilter !== 'all' && wallet.label !== labelFilter) return false;
      if (freqFilter !== 'all' && features.freq_tier !== freqFilter) return false;
      if (focusFilter !== 'all' && wallet.asset_focus !== focusFilter) return false;
      if (!q) return true;
      const matchesAddr = wallet.address.toLowerCase().includes(q);
      const matchesName = (wallet.display_name ?? '').toLowerCase().includes(q);
      const matchesAsset = top_assets.some((a) => a.asset.toLowerCase().includes(q));
      return matchesAddr || matchesName || matchesAsset;
    });
  }, [wallets, searchQuery, labelFilter, freqFilter, focusFilter]);

  const kpis = useMemo(() => {
    const total = wallets.length;
    const bots = wallets.filter((w) => w.wallet.label === 'bot').length;
    const mftCount = wallets.filter((w) => w.features.freq_tier === 'MFT').length;
    const hip3Count = wallets.filter(
      (w) => w.wallet.asset_focus === 'hip3_rwa' || w.features.hip3_rwa_share > 0
    ).length;
    const avgQuality =
      total > 0
        ? wallets.reduce((acc, w) => acc + w.features.quality_score, 0) / total
        : 0;
    const totalSampledOrders = wallets.reduce((acc, w) => acc + w.features.unique_orders, 0);
    return { total, bots, mftCount, hip3Count, avgQuality, totalSampledOrders };
  }, [wallets]);

  const handleSubmitLookup = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = customAddr.trim();
    if (!trimmed) {
      setFormError('Enter a Hyperliquid 0x wallet address to analyze.');
      return;
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(trimmed)) {
      setFormError('Address must be a valid 42-character 0x hex string.');
      return;
    }
    setFormError(null);
    await onAnalyzeAddress(trimmed);
    setCustomAddr('');
  };

  return (
    <div className="space-y-6">
      {/* 4-Column KPI Strip */}
      <section aria-label="Screening Summary Metrics" className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Screened Wallets</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 tabular-nums">
            {kpis.total}
          </div>
          <div className="mt-1 text-xs text-slate-500 tabular-nums">
            {kpis.totalSampledOrders.toLocaleString()} unique orders analyzed
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Systematic Bots &amp; MFT</div>
          <div className="mt-1.5 text-2xl font-semibold text-teal-700 tabular-nums">
            {kpis.bots} <span className="text-sm font-normal text-slate-500">bots · {kpis.mftCount} MFT</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            MFT target: 20–2,000 orders/day
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">HIP-3 &amp; RWA Active</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 tabular-nums">
            {kpis.hip3Count}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Equities, indices, metals &amp; RWA
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Mean Strategy Quality</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 tabular-nums">
            {kpis.avgQuality.toFixed(1)} <span className="text-sm font-normal text-slate-400">/ 100</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Win rate, stability &amp; replicability
          </div>
        </div>
      </section>

      {/* Custom Address Analysis + Filter Bar */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 space-y-3.5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <form onSubmit={handleSubmitLookup} className="w-full lg:max-w-lg" noValidate>
            <label htmlFor="custom-wallet-input" className="block text-xs font-medium text-slate-700">
              Analyze Any Hyperliquid Address (Live No-Auth Fetch)
            </label>
            <div className="mt-1.5 flex gap-2">
              <input
                id="custom-wallet-input"
                type="text"
                value={customAddr}
                onChange={(e) => {
                  setCustomAddr(e.target.value);
                  if (formError) setFormError(null);
                }}
                placeholder="0x5b5d51203a0f9079f8aeb098a6523a13f298c060"
                className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-teal-600 focus:bg-white focus:outline-none"
              />
              <button
                type="submit"
                disabled={analyzingAddress}
                className="shrink-0 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
              >
                {analyzingAddress ? 'Fetching...' : 'Analyze Wallet'}
              </button>
            </div>
            {(formError || analyzeError) && (
              <p role="alert" className="mt-1.5 text-xs text-rose-700">
                {formError ?? analyzeError}
              </p>
            )}
          </form>

          <div className="relative w-full lg:w-72 shrink-0">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            <label htmlFor="wallet-filter-search" className="sr-only">
              Filter wallets by address or asset
            </label>
            <input
              id="wallet-filter-search"
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search address or BTC, xyz:..."
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-teal-600 focus:outline-none"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 border-t border-slate-100 pt-3">
          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1" role="group" aria-label="Filter by behavior classification">
            {(['all', 'bot', 'mixed', 'human'] as const).map((status) => (
              <button
                key={status}
                type="button"
                onClick={() => setLabelFilter(status)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  labelFilter === status
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {status === 'all' ? 'All Types' : status.charAt(0).toUpperCase() + status.slice(1)}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1" role="group" aria-label="Filter by frequency tier">
            {(['all', 'MFT', 'HFT', 'LFT'] as const).map((tier) => (
              <button
                key={tier}
                type="button"
                onClick={() => setFreqFilter(tier)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  freqFilter === tier
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tier === 'all' ? 'All Freq' : tier === 'MFT' ? 'MFT (Target)' : tier}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1" role="group" aria-label="Filter by asset category">
            {(
              [
                ['all', 'All Assets'],
                ['mainstream', 'Mainstream'],
                ['hip3_rwa', 'HIP-3 / RWA'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFocusFilter(key)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  focusFilter === key
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* High-Density Screened Wallets Table */}
        <div className="overflow-x-auto border-t border-slate-200 pt-2">
          {filtered.length === 0 ? (
            <div className="py-12 text-center">
              <p className="text-sm font-medium text-slate-800">No wallets match the active filters</p>
              <p className="mt-1 text-xs text-slate-500">
                Reset filters or run Live Discovery to pull additional Hyperliquid wallets.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setLabelFilter('all');
                  setFreqFilter('all');
                  setFocusFilter('all');
                }}
                className="mt-3 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Reset Filters
              </button>
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-2.5 pr-4 font-medium">Wallet Address</th>
                  <th className="px-3 py-2.5 font-medium">Classification</th>
                  <th className="px-3 py-2.5 font-medium">Freq Tier</th>
                  <th className="px-3 py-2.5 font-medium text-right">Bot Score</th>
                  <th className="px-3 py-2.5 font-medium text-right">Quality</th>
                  <th className="px-3 py-2.5 font-medium text-right">Month PnL</th>
                  <th className="px-3 py-2.5 font-medium text-right">Orders / Day</th>
                  <th className="px-3 py-2.5 font-medium">Top Assets</th>
                  <th className="py-2.5 pl-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((bundle) => {
                  const { wallet, features, top_assets } = bundle;
                  const topSummary = top_assets
                    .slice(0, 3)
                    .map((a) => a.asset)
                    .join(' · ');

                  const labelTone =
                    wallet.label === 'bot'
                      ? 'text-teal-700 font-semibold'
                      : wallet.label === 'mixed'
                      ? 'text-amber-700 font-semibold'
                      : 'text-slate-700 font-medium';

                  const freqTone =
                    features.freq_tier === 'MFT'
                      ? 'text-teal-700 font-semibold'
                      : features.freq_tier === 'HFT' || features.freq_tier === 'UHFT'
                      ? 'text-amber-700 font-medium'
                      : 'text-slate-600 font-medium';

                  return (
                    <tr
                      key={wallet.address}
                      className="transition-colors hover:bg-slate-50/90"
                    >
                      <td className="py-3 pr-4">
                        <div className="font-mono text-xs font-medium text-slate-900">
                          {shortAddress(wallet.address)}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-500">
                          {focusDisplay(wallet.asset_focus)} · {features.unique_orders} orders / {features.sample_trades} fills
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        <span className={labelTone}>{labelDisplay(wallet.label)}</span>
                        <div className="mt-0.5 text-[11px] text-slate-500">
                          {features.maker_ratio >= 0.7
                            ? 'Maker quoting'
                            : features.maker_ratio <= 0.25
                            ? 'Taker sweeping'
                            : 'Balanced book'}
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        <span className={freqTone}>{features.freq_tier}</span>
                        <div className="mt-0.5 text-[11px] text-slate-500">
                          {features.freq_tier === 'MFT'
                            ? 'Intraday · Replicable'
                            : features.freq_tier === 'HFT'
                            ? 'Low-latency infra'
                            : features.freq_tier === 'UHFT'
                            ? 'Colocated HFT'
                            : 'Multi-day swing'}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {features.bot_score.toFixed(2)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-slate-800">
                        {features.quality_score.toFixed(1)}
                      </td>
                      <td
                        className={`px-3 py-3 text-right font-mono tabular-nums font-medium ${
                          wallet.total_pnl_usd >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {formatSignedUsd(wallet.total_pnl_usd, true)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-slate-700">
                        {features.orders_per_day.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                      </td>
                      <td className="px-3 py-3 text-slate-700 max-w-[200px] truncate">
                        {topSummary || '—'}
                      </td>
                      <td className="py-3 pl-3 text-right">
                        <button
                          type="button"
                          onClick={() => onInspectWallet(wallet.address)}
                          aria-label={`Inspect ${shortAddress(wallet.address)}`}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-100 whitespace-nowrap"
                        >
                          <span>Inspect</span>
                          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {/* Live HIP-3 Builder Perpetual Universe */}
      {hip3Dexs.length > 0 && (
        <section className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                HIP-3 Builder-Deployed Perpetual DEXs (Live RWA &amp; Equity Markets)
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Direct query from Hyperliquid <span className="font-mono">perpDexs</span> endpoint. Wallets trading prefixed tickers such as{' '}
                <span className="font-mono text-slate-700">xyz:XYZ100</span> or <span className="font-mono text-slate-700">xyz:SILVER</span> are automatically tagged as HIP-3 / RWA.
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {hip3Dexs.length} active deployers
            </span>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
            {hip3Dexs.slice(0, 6).map((dex) => (
              <div key={dex.name} className="border-t border-slate-100 pt-2.5 text-xs">
                <div className="flex items-center justify-between font-medium text-slate-800">
                  <span>{dex.fullName || dex.name}</span>
                  <span className="font-mono text-[11px] text-slate-500">{dex.name}:*</span>
                </div>
                <div className="mt-1 text-[11px] text-slate-500 truncate">
                  {dex.assets.length > 0
                    ? dex.assets.slice(0, 5).map((a) => a.asset).join(' · ')
                    : `Deployer ${shortAddress(dex.deployer)}`}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
