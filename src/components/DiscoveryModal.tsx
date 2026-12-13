import { X } from 'lucide-react';
import { useState, type FormEvent } from 'react';

interface DiscoveryModalProps {
  open: boolean;
  onClose: () => void;
  onRunDiscovery: (params: {
    window: 'day' | 'week' | 'month';
    minPnl: number;
    assetFilter: 'all' | 'mainstream' | 'hip3_rwa';
    freqFilter: 'all' | 'MFT' | 'HFT' | 'LFT';
    count: number;
  }) => Promise<void>;
  running: boolean;
  error: string | null;
}

export function DiscoveryModal({
  open,
  onClose,
  onRunDiscovery,
  running,
  error,
}: DiscoveryModalProps) {
  const [windowKey, setWindowKey] = useState<'day' | 'week' | 'month'>('month');
  const [minPnl, setMinPnl] = useState('50000');
  const [assetFilter, setAssetFilter] = useState<'all' | 'mainstream' | 'hip3_rwa'>('all');
  const [freqFilter, setFreqFilter] = useState<'all' | 'MFT' | 'HFT' | 'LFT'>('MFT');
  const [count, setCount] = useState('3');
  const [validationError, setValidationError] = useState<string | null>(null);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const pnlNum = Number(minPnl);
    const countNum = Number(count);
    if (!Number.isFinite(pnlNum) || pnlNum < 0) {
      setValidationError('Minimum PnL must be a valid non-negative USD number.');
      return;
    }
    if (!Number.isFinite(countNum) || countNum < 1 || countNum > 8) {
      setValidationError('Fetch count must be between 1 and 8 wallets.');
      return;
    }
    setValidationError(null);
    await onRunDiscovery({
      window: windowKey,
      minPnl: pnlNum,
      assetFilter,
      freqFilter,
      count: countNum,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="discovery-dialog-title"
    >
      <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-6 shadow-lg">
        <div className="flex items-center justify-between border-b border-slate-200 pb-3">
          <h2 id="discovery-dialog-title" className="text-base font-semibold text-slate-900">
            Run Live Hyperliquid Discovery
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close discovery dialog"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4" noValidate>
          <div>
            <label htmlFor="disc-window" className="block text-xs font-medium text-slate-700">
              Leaderboard Time Window
            </label>
            <select
              id="disc-window"
              value={windowKey}
              onChange={(e) => setWindowKey(e.target.value as 'day' | 'week' | 'month')}
              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
            >
              <option value="month">30 Days (Month)</option>
              <option value="week">7 Days (Week)</option>
              <option value="day">24 Hours (Day)</option>
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="disc-min-pnl" className="block text-xs font-medium text-slate-700">
                Min Realized PnL (USD)
              </label>
              <input
                id="disc-min-pnl"
                type="number"
                value={minPnl}
                onChange={(e) => setMinPnl(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="disc-count" className="block text-xs font-medium text-slate-700">
                New Wallets to Pull
              </label>
              <input
                id="disc-count"
                type="number"
                min={1}
                max={8}
                value={count}
                onChange={(e) => setCount(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="disc-asset-filter" className="block text-xs font-medium text-slate-700">
                Asset Universe Filter
              </label>
              <select
                id="disc-asset-filter"
                value={assetFilter}
                onChange={(e) =>
                  setAssetFilter(e.target.value as 'all' | 'mainstream' | 'hip3_rwa')
                }
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
              >
                <option value="all">All Mainstream &amp; HIP-3 / RWA</option>
                <option value="mainstream">Mainstream Only (BTC / ETH / SOL)</option>
                <option value="hip3_rwa">HIP-3 &amp; RWA Focus Only</option>
              </select>
            </div>

            <div>
              <label htmlFor="disc-freq-filter" className="block text-xs font-medium text-slate-700">
                Frequency Tier Filter
              </label>
              <select
                id="disc-freq-filter"
                value={freqFilter}
                onChange={(e) =>
                  setFreqFilter(e.target.value as 'all' | 'MFT' | 'HFT' | 'LFT')
                }
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
              >
                <option value="MFT">MFT Only (20–2,000/day · Priority)</option>
                <option value="all">All Frequency Tiers</option>
                <option value="HFT">HFT Only (2,000–100k/day)</option>
                <option value="LFT">LFT Only (&lt;20/day)</option>
              </select>
            </div>
          </div>

          {(validationError || error) && (
            <p role="alert" className="text-xs text-rose-700">
              {validationError ?? error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={running}
              className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {running ? 'Crawling & Scoring...' : 'Fetch & Score Wallets'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
