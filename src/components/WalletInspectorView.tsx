import { Check, Copy, Download } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { AnalyzedWalletBundle } from '../engine/types';
import {
  focusDisplay,
  formatPct,
  formatSignedUsd,
  formatUsd,
  formatUtcTimestamp,
  labelDisplay,
  shortAddress,
} from '../utils/format';

interface WalletInspectorViewProps {
  wallets: AnalyzedWalletBundle[];
  selectedAddress: string;
  onSelectAddress: (addr: string) => void;
}

export function WalletInspectorView({
  wallets,
  selectedAddress,
  onSelectAddress,
}: WalletInspectorViewProps) {
  const [copied, setCopied] = useState(false);
  const [assetFilter, setAssetFilter] = useState<string>('ALL');
  const [sideFilter, setSideFilter] = useState<'ALL' | 'MAKER' | 'TAKER'>('ALL');

  const bundle = useMemo(
    () =>
      wallets.find((w) => w.wallet.address.toLowerCase() === selectedAddress.toLowerCase()) ??
      wallets[0],
    [wallets, selectedAddress]
  );

  const filteredTrades = useMemo(() => {
    if (!bundle) return [];
    return bundle.trades.filter((t) => {
      if (assetFilter !== 'ALL' && t.asset !== assetFilter) return false;
      if (sideFilter === 'MAKER' && !t.is_maker) return false;
      if (sideFilter === 'TAKER' && t.is_maker) return false;
      return true;
    });
  }, [bundle, assetFilter, sideFilter]);

  if (!bundle) {
    return (
      <div className="rounded-lg border border-slate-200 bg-white p-8 text-center text-sm text-slate-600">
        No analyzed wallet selected. Return to Wallet Screening to discover or analyze an address.
      </div>
    );
  }

  const { wallet, features, hourly_counts, top_assets } = bundle;
  const maxHourly = Math.max(1, ...hourly_counts);

  const handleCopyAddress = async () => {
    try {
      await navigator.clipboard.writeText(wallet.address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in non-HTTPS contexts
    }
  };

  return (
    <div className="space-y-6">
      {/* Wallet Switcher + Identity Header */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="font-mono text-base font-semibold text-slate-900 break-all">
                {wallet.address}
              </h2>
              <button
                type="button"
                onClick={handleCopyAddress}
                aria-label="Copy wallet address"
                className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-700" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span
                className={
                  wallet.label === 'bot'
                    ? 'font-semibold text-teal-700'
                    : wallet.label === 'mixed'
                    ? 'font-semibold text-amber-700'
                    : 'font-semibold text-slate-700'
                }
              >
                {labelDisplay(wallet.label)}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono font-medium text-slate-700">{features.freq_tier}</span>
              <span aria-hidden="true">·</span>
              <span>{focusDisplay(wallet.asset_focus)}</span>
              <span aria-hidden="true">·</span>
              <span>Source: {wallet.source}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">Span: {features.span_hours.toFixed(1)}h</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <label htmlFor="inspector-wallet-select" className="sr-only">
              Select analyzed wallet
            </label>
            <select
              id="inspector-wallet-select"
              value={wallet.address}
              onChange={(e) => {
                setAssetFilter('ALL');
                onSelectAddress(e.target.value);
              }}
              className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
            >
              {wallets.map((w) => (
                <option key={w.wallet.address} value={w.wallet.address}>
                  {shortAddress(w.wallet.address)} · {w.wallet.label.toUpperCase()} (Bot {w.features.bot_score.toFixed(2)})
                </option>
              ))}
            </select>

            <a
              href={`/api/export/wallet/${wallet.address}.csv`}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Export CSV</span>
            </a>
          </div>
        </div>

        {/* Summary Metrics Row */}
        <div className="grid grid-cols-2 gap-4 border-t border-slate-200 pt-4 sm:grid-cols-3 lg:grid-cols-6">
          <div>
            <div className="text-xs text-slate-500">Bot Probability</div>
            <div className="mt-1 font-mono text-lg font-semibold text-teal-700 tabular-nums">
              {features.bot_score.toFixed(2)}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Quality Score</div>
            <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
              {features.quality_score.toFixed(1)} / 100
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Month PnL</div>
            <div
              className={`mt-1 font-mono text-lg font-semibold tabular-nums ${
                wallet.total_pnl_usd >= 0 ? 'text-emerald-700' : 'text-rose-700'
              }`}
            >
              {formatSignedUsd(wallet.total_pnl_usd, true)}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Account Value</div>
            <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
              {formatUsd(wallet.account_value_usd, true)}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Unique Orders / Fills</div>
            <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
              {features.unique_orders} / {features.sample_trades}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Win Rate (Closed)</div>
            <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
              {formatPct(features.win_rate, 1)}
            </div>
          </div>
        </div>
      </section>

      {/* Two-Column Diagnostic: Circadian Rhythm + Feature Matrix */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="rounded-lg border border-slate-200 bg-white p-5 lg:col-span-7 flex flex-col justify-between">
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                24-Hour UTC Circadian Execution Distribution
              </h3>
              <span className="font-mono text-xs text-slate-500 tabular-nums">
                Entropy {features.active_hours_entropy.toFixed(2)} · {features.active_hours_count}/24 active hrs
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Continuous activity across all 24 UTC hours indicates automated scheduling; clustered windows indicate human sessions or single-batch execution.
            </p>

            {/* Clean SVG Hourly Bar Chart */}
            <div className="mt-5">
              <div className="flex h-36 items-end gap-1 border-b border-slate-200 pb-1">
                {hourly_counts.map((cnt, hour) => {
                  const pct = Math.max(cnt > 0 ? 6 : 0, Math.round((cnt / maxHourly) * 100));
                  return (
                    <div
                      key={hour}
                      className="group relative flex flex-1 flex-col items-center justify-end h-full"
                      title={`${String(hour).padStart(2, '0')}:00 UTC — ${cnt} fills`}
                    >
                      <div
                        className={`w-full rounded-t-sm transition-colors ${
                          cnt === 0
                            ? 'bg-slate-100 h-1'
                            : wallet.label === 'bot'
                            ? 'bg-teal-600 hover:bg-teal-700'
                            : wallet.label === 'mixed'
                            ? 'bg-amber-600 hover:bg-amber-700'
                            : 'bg-slate-700 hover:bg-slate-900'
                        }`}
                        style={{ height: cnt === 0 ? '2px' : `${pct}%` }}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="mt-1.5 flex justify-between font-mono text-[10px] text-slate-400 tabular-nums">
                <span>00:00</span>
                <span>06:00</span>
                <span>12:00</span>
                <span>18:00</span>
                <span>23:00 UTC</span>
              </div>
            </div>
          </div>

          <div className="mt-5 border-t border-slate-200 pt-4">
            <h4 className="text-xs font-semibold text-slate-800">Triggered Behavioral Signals</h4>
            <ol className="mt-2 space-y-1.5 text-xs text-slate-600">
              {features.signals.map((sig, i) => (
                <li key={i} className="flex items-baseline gap-2">
                  <span className="font-mono text-[11px] font-medium text-teal-700 tabular-nums shrink-0">
                    {String(i + 1).padStart(2, '0')}.
                  </span>
                  <span>{sig}</span>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="rounded-lg border border-slate-200 bg-white p-5 lg:col-span-5 space-y-5">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Quantitative Feature Vector</h3>
            <dl className="mt-3 divide-y divide-slate-100 text-xs">
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Frequency Tier</dt>
                <dd className="font-mono tabular-nums font-semibold text-teal-700">
                  {features.freq_tier} ({features.orders_per_day.toLocaleString(undefined, { maximumFractionDigits: 0 })} orders/day)
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Order Throughput</dt>
                <dd className="font-mono tabular-nums font-medium text-slate-900">
                  {features.orders_per_hour.toFixed(2)} orders/hr
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Inter-Order Interval CV</dt>
                <dd className="font-mono tabular-nums font-medium text-slate-900">
                  {features.inter_trade_cv.toFixed(3)} (median {features.inter_trade_median_sec}s)
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Sub-5s Burst Ratio</dt>
                <dd className="font-mono tabular-nums font-medium text-slate-900">
                  {formatPct(features.sub_5s_burst_ratio)}
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Order Notional Size CV</dt>
                <dd className="font-mono tabular-nums font-medium text-slate-900">
                  {features.size_cv.toFixed(3)}
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Client Order ID (CLOID) Ratio</dt>
                <dd className="font-mono tabular-nums font-medium text-slate-900">
                  {formatPct(features.cloid_ratio)}
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Maker / Resting Quote Ratio</dt>
                <dd className="font-mono tabular-nums font-medium text-slate-900">
                  {formatPct(features.maker_ratio)}
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Median Hold Horizon</dt>
                <dd className="font-mono tabular-nums font-medium text-slate-900">
                  {features.hold_time_median_hours.toFixed(2)} hrs
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Mainstream / HIP-3 Share</dt>
                <dd className="font-mono tabular-nums font-medium text-slate-900">
                  {formatPct(features.mainstream_share, 0)} / {formatPct(features.hip3_rwa_share, 0)}
                </dd>
              </div>
            </dl>
          </div>

          <div className="border-t border-slate-200 pt-4">
            <h4 className="text-xs font-semibold text-slate-800">Sampled Volume by Asset</h4>
            <div className="mt-2 divide-y divide-slate-100 text-xs">
              {top_assets.slice(0, 5).map((a) => (
                <div key={a.asset} className="flex items-center justify-between py-1.5">
                  <div>
                    <span className="font-mono font-medium text-slate-900">{a.asset}</span>
                    <span className="ml-2 text-[11px] text-slate-400">
                      {a.category === 'hip3_rwa' ? 'HIP-3 / RWA' : a.category}
                    </span>
                  </div>
                  <div className="text-right font-mono tabular-nums">
                    <span className="text-slate-800">{formatUsd(a.notional_usd, true)}</span>
                    <span className="ml-2 text-[11px] text-slate-400">{a.trades} fills</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* Trade-by-Trade Execution Ledger */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Trade-by-Trade Execution Ledger
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Most recent {filteredTrades.length} fills displayed (grouped by <span className="font-mono">oid</span> for timing metrics).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="trade-asset-filter" className="sr-only">
              Filter trades by asset
            </label>
            <select
              id="trade-asset-filter"
              value={assetFilter}
              onChange={(e) => setAssetFilter(e.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-teal-600 focus:outline-none"
            >
              <option value="ALL">All Assets</option>
              {top_assets.map((a) => (
                <option key={a.asset} value={a.asset}>
                  {a.asset} ({a.trades})
                </option>
              ))}
            </select>

            <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
              {(['ALL', 'MAKER', 'TAKER'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setSideFilter(mode)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    sideFilter === mode
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {mode === 'ALL' ? 'All Execution' : mode === 'MAKER' ? 'Maker' : 'Taker'}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto border-t border-slate-200">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2.5 pr-3 font-medium">Time (UTC)</th>
                <th className="px-3 py-2.5 font-medium">Asset</th>
                <th className="px-3 py-2.5 font-medium">Direction</th>
                <th className="px-3 py-2.5 font-medium text-right">Price</th>
                <th className="px-3 py-2.5 font-medium text-right">Size</th>
                <th className="px-3 py-2.5 font-medium text-right">Notional</th>
                <th className="px-3 py-2.5 font-medium text-right">Closed PnL</th>
                <th className="px-3 py-2.5 font-medium">Execution</th>
                <th className="py-2.5 pl-3 font-medium text-right">Order ID</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredTrades.slice(0, 80).map((t, idx) => (
                <tr key={`${t.tid}-${idx}`} className="hover:bg-slate-50/80">
                  <td className="py-2 pr-3 font-mono text-[11px] text-slate-600 tabular-nums whitespace-nowrap">
                    {formatUtcTimestamp(t.timestamp_ms)}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <span className="font-mono font-medium text-slate-900">{t.asset}</span>
                    {t.is_rwa && (
                      <span className="ml-1.5 text-[10px] font-medium text-teal-700">HIP-3</span>
                    )}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <span
                      className={
                        t.side.includes('long') || t.side === 'buy'
                          ? 'text-emerald-700 font-medium'
                          : 'text-rose-700 font-medium'
                      }
                    >
                      {t.side.replace(/_/g, ' ')}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800">
                    ${t.price_usd.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                  </td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700">
                    {t.size_base.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                  </td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums font-medium text-slate-900">
                    {formatUsd(t.notional_usd)}
                  </td>
                  <td
                    className={`px-3 py-2 text-right font-mono tabular-nums ${
                      t.closed_pnl_usd > 0
                        ? 'text-emerald-700 font-medium'
                        : t.closed_pnl_usd < 0
                        ? 'text-rose-700 font-medium'
                        : 'text-slate-400'
                    }`}
                  >
                    {Math.abs(t.closed_pnl_usd) > 0.001 ? formatSignedUsd(t.closed_pnl_usd) : '—'}
                  </td>
                  <td className="px-3 py-2 text-[11px] text-slate-600 whitespace-nowrap">
                    {t.is_maker ? 'Maker' : 'Taker'}
                    {t.has_cloid ? ' · CLOID' : ''}
                    {t.is_twap ? ' · TWAP' : ''}
                  </td>
                  <td className="py-2 pl-3 text-right font-mono text-[11px] text-slate-400 tabular-nums">
                    {t.oid ? t.oid.slice(-8) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
