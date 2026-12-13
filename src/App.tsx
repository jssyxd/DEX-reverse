import { Download, Menu, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { BlueprintsView } from './components/BlueprintsView';
import { DiscoveryModal } from './components/DiscoveryModal';
import { ScreeningView, type Hip3DexInfo } from './components/ScreeningView';
import { Sidebar, type ActiveTab } from './components/Sidebar';
import { WalletInspectorView } from './components/WalletInspectorView';
import type { ExperimentDataset } from './engine/types';

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('screening');
  const [dataset, setDataset] = useState<ExperimentDataset | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedAddress, setSelectedAddress] = useState<string>('');
  const [hip3Dexs, setHip3Dexs] = useState<Hip3DexInfo[]>([]);
  const [birdeyeConfigured, setBirdeyeConfigured] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [analyzingAddress, setAnalyzingAddress] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);

  const fetchInitialData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [dsRes, hipRes, beRes] = await Promise.all([
        fetch('/api/dataset'),
        fetch('/api/hip3-dexs').catch(() => null),
        fetch('/api/birdeye/status').catch(() => null),
      ]);
      if (!dsRes.ok) {
        throw new Error(`Dataset fetch failed (${dsRes.status})`);
      }
      const ds = (await dsRes.json()) as ExperimentDataset;
      setDataset(ds);
      if (ds.wallets.length > 0) {
        setSelectedAddress((prev) => prev || ds.wallets[0].wallet.address);
      }
      if (hipRes && hipRes.ok) {
        const hipJson = await hipRes.json();
        setHip3Dexs(hipJson.dexs ?? []);
      }
      if (beRes && beRes.ok) {
        const beJson = await beRes.json();
        setBirdeyeConfigured(Boolean(beJson.configured));
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load wallet dataset');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchInitialData();
  }, [fetchInitialData]);

  const handleInspectWallet = (address: string) => {
    setSelectedAddress(address);
    setActiveTab('inspector');
  };

  const handleAnalyzeAddress = async (address: string) => {
    setAnalyzingAddress(true);
    setAnalyzeError(null);
    setStatusNotice(null);
    try {
      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error ?? 'Failed to analyze wallet');
      }
      setDataset(json.dataset);
      setSelectedAddress(json.bundle.wallet.address);
      setStatusNotice(
        `Analyzed ${json.bundle.wallet.address.slice(0, 10)}... (${json.bundle.wallet.label.toUpperCase()}, Bot ${json.bundle.features.bot_score.toFixed(2)})`
      );
      setActiveTab('inspector');
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Wallet lookup failed');
    } finally {
      setAnalyzingAddress(false);
    }
  };

  const handleRunDiscovery = async (params: {
    window: 'day' | 'week' | 'month';
    minPnl: number;
    assetFilter: 'all' | 'mainstream' | 'hip3_rwa';
    freqFilter: 'all' | 'MFT' | 'HFT' | 'LFT';
    count: number;
  }) => {
    setDiscovering(true);
    setDiscoveryError(null);
    setStatusNotice(null);
    try {
      const res = await fetch('/api/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error ?? 'Discovery failed');
      }
      setDataset(json.dataset);
      setDiscoveryOpen(false);
      setStatusNotice(
        `Discovery complete: added ${json.discoveredCount} new wallet(s) from ${json.totalCandidatesMatching} matching leaderboard entries.`
      );
    } catch (err) {
      setDiscoveryError(err instanceof Error ? err.message : 'Discovery failed');
    } finally {
      setDiscovering(false);
    }
  };

  const wallets = dataset?.wallets ?? [];
  const botCount = wallets.filter((w) => w.wallet.label === 'bot').length;

  const breadcrumbSuffix =
    activeTab === 'screening'
      ? 'Wallet Screening'
      : activeTab === 'inspector'
      ? 'Behavior & Fills'
      : 'Engine Specs (A/B/C)';

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        walletCount={wallets.length}
        botCount={botCount}
        hip3DexCount={hip3Dexs.length}
        birdeyeConfigured={birdeyeConfigured}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100 lg:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-2 text-xs sm:text-sm truncate">
              <span className="text-slate-400 hidden sm:inline">Mainstream &amp; HIP-3</span>
              <span className="text-slate-300 hidden sm:inline">/</span>
              <h1 className="font-semibold text-slate-900 truncate">{breadcrumbSuffix}</h1>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <a
              href="/api/export/dataset.json"
              className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Export JSON</span>
            </a>
            <button
              type="button"
              onClick={() => {
                setDiscoveryError(null);
                setDiscoveryOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Run Live Discovery</span>
            </button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1280px] flex-1 p-4 sm:p-6 space-y-5">
          {statusNotice && (
            <div
              role="status"
              className="flex items-center justify-between rounded-lg border border-teal-200 bg-teal-50/70 px-4 py-2.5 text-xs text-teal-900"
            >
              <span>{statusNotice}</span>
              <button
                type="button"
                onClick={() => setStatusNotice(null)}
                className="font-medium text-teal-800 hover:underline"
              >
                Dismiss
              </button>
            </div>
          )}

          {loading ? (
            <div className="space-y-4" aria-busy="true" aria-label="Loading wallet dataset">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-24 animate-pulse rounded-lg border border-slate-200 bg-white p-4" />
                ))}
              </div>
              <div className="h-80 animate-pulse rounded-lg border border-slate-200 bg-white" />
            </div>
          ) : loadError ? (
            <div role="alert" className="rounded-lg border border-rose-200 bg-white p-6 text-center">
              <p className="text-sm font-semibold text-rose-800">Failed to load behavioral dataset</p>
              <p className="mt-1 text-xs text-slate-600">{loadError}</p>
              <button
                type="button"
                onClick={fetchInitialData}
                className="mt-3 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800"
              >
                Retry
              </button>
            </div>
          ) : (
            <>
              {activeTab === 'screening' && (
                <ScreeningView
                  wallets={wallets}
                  hip3Dexs={hip3Dexs}
                  onInspectWallet={handleInspectWallet}
                  onAnalyzeAddress={handleAnalyzeAddress}
                  analyzingAddress={analyzingAddress}
                  analyzeError={analyzeError}
                />
              )}

              {activeTab === 'inspector' && (
                <WalletInspectorView
                  wallets={wallets}
                  selectedAddress={selectedAddress}
                  onSelectAddress={setSelectedAddress}
                />
              )}

              {activeTab === 'blueprints' && dataset && (
                <BlueprintsView dataset={dataset} birdeyeConfigured={birdeyeConfigured} />
              )}
            </>
          )}
        </main>
      </div>

      <DiscoveryModal
        open={discoveryOpen}
        onClose={() => setDiscoveryOpen(false)}
        onRunDiscovery={handleRunDiscovery}
        running={discovering}
        error={discoveryError}
      />
    </div>
  );
}
