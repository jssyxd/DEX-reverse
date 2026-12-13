import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ExperimentDataset } from '../engine/types';
import { formatSignedUsd, labelDisplay, shortAddress } from '../utils/format';

interface BlueprintsViewProps {
  dataset: ExperimentDataset;
  birdeyeConfigured: boolean;
}

type SpecSection = 'spec_a' | 'spec_b' | 'spec_c' | 'experiment';

const DIR_TREE = `python_engine/
├── models.py          # Phase 1 dataclasses + SQLite schema (wallets, trades, features)
├── features.py        # Order-aggregated behavioral features + BotProbability + QualityScore
├── fetchers.py        # HyperliquidPublicClient (no-auth) + BirdeyeFreeClient (env key)
└── run_experiment.py  # End-to-end 5-address discovery -> fills -> SQLite/JSON pipeline
data/
├── wallets.db         # Local SQLite database (incremental upserts)
└── experiment_wallets.json`;

export function BlueprintsView({ dataset, birdeyeConfigured }: BlueprintsViewProps) {
  const [section, setSection] = useState<SpecSection>('spec_a');
  const [pyFiles, setPyFiles] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/python-files')
      .then((r) => r.json())
      .then((d) => {
        if (d?.files) setPyFiles(d.files);
      })
      .catch(() => {});
  }, []);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Phase 1 Architecture &amp; Runnable Python Engine (A / B / C)
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              All Python modules below reside in <span className="font-mono text-slate-700">/python_engine/</span> and executed live against Hyperliquid in this sandbox.
            </p>
          </div>

          <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 self-start" role="tablist" aria-label="Blueprint Sections">
            {(
              [
                ['spec_a', 'A. Schema & Flow'],
                ['spec_b', 'B. Feature Engine'],
                ['spec_c', 'C. Data Fetchers'],
                ['experiment', 'Experiment Trace'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={section === id}
                onClick={() => setSection(id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  section === id
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {section === 'spec_a' && (
          <div className="space-y-4 border-t border-slate-200 pt-4">
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="space-y-2">
                <h3 className="text-xs font-semibold text-slate-800">Project Directory Layout</h3>
                <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
                  {DIR_TREE}
                </pre>
              </div>
              <div className="space-y-2 text-xs text-slate-600">
                <h3 className="text-xs font-semibold text-slate-800">Pipeline Data Contracts</h3>
                <ul className="space-y-2 border-t border-slate-100 pt-2">
                  <li>
                    <strong className="text-slate-900">1. Discovery Layer:</strong>{' '}
                    Polls Hyperliquid public leaderboard (<span className="font-mono">stats-data.hyperliquid.xyz</span>) without keys and optional Birdeye Solana token top traders (<span className="font-mono">BIRDEYE_API_KEY</span> status: {birdeyeConfigured ? 'active' : 'optional env secret'}).
                  </li>
                  <li>
                    <strong className="text-slate-900">2. Trade Normalization:</strong>{' '}
                    Fetches up to 2,000 fills per address via <span className="font-mono">POST /info &#123;type: &quot;userFills&quot;&#125;</span>, tags mainstream vs HIP-3/RWA (<span className="font-mono">xyz:*</span>, <span className="font-mono">PAXG</span>, <span className="font-mono">USDY</span>), and preserves <span className="font-mono">oid</span>, <span className="font-mono">cloid</span>, <span className="font-mono">crossed</span>, and <span className="font-mono">twapId</span>.
                  </li>
                  <li>
                    <strong className="text-slate-900">3. Order-Level Aggregation:</strong>{' '}
                    Groups partial orderbook fills by <span className="font-mono">oid</span> before computing timing CV and sizing CV, preventing manual whale sweeps from triggering false-positive HFT scores.
                  </li>
                </ul>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-slate-800">python_engine/models.py</h3>
                <button
                  type="button"
                  onClick={() => copyText('models.py', pyFiles['models.py'] ?? '')}
                  className="inline-flex items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
                >
                  {copiedKey === 'models.py' ? <Check className="h-3.5 w-3.5 text-emerald-700" /> : <Copy className="h-3.5 w-3.5" />}
                  <span>{copiedKey === 'models.py' ? 'Copied' : 'Copy Code'}</span>
                </button>
              </div>
              <pre className="max-h-[420px] overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
                {pyFiles['models.py'] ?? 'Loading models.py...'}
              </pre>
            </div>
          </div>
        )}

        {section === 'spec_b' && (
          <div className="space-y-3 border-t border-slate-200 pt-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-slate-800">
                python_engine/features.py — Order-Grouped Behavioral Feature Extractor &amp; Dual Scorer
              </h3>
              <button
                type="button"
                onClick={() => copyText('features.py', pyFiles['features.py'] ?? '')}
                className="inline-flex items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
              >
                {copiedKey === 'features.py' ? <Check className="h-3.5 w-3.5 text-emerald-700" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedKey === 'features.py' ? 'Copied' : 'Copy Code'}</span>
              </button>
            </div>
            <pre className="max-h-[520px] overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
              {pyFiles['features.py'] ?? 'Loading features.py...'}
            </pre>
          </div>
        )}

        {section === 'spec_c' && (
          <div className="space-y-3 border-t border-slate-200 pt-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-slate-800">
                python_engine/fetchers.py — Hyperliquid Public Client + Birdeye Free Tier Adapter
              </h3>
              <button
                type="button"
                onClick={() => copyText('fetchers.py', pyFiles['fetchers.py'] ?? '')}
                className="inline-flex items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
              >
                {copiedKey === 'fetchers.py' ? <Check className="h-3.5 w-3.5 text-emerald-700" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedKey === 'fetchers.py' ? 'Copied' : 'Copy Code'}</span>
              </button>
            </div>
            <pre className="max-h-[520px] overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
              {pyFiles['fetchers.py'] ?? 'Loading fetchers.py...'}
            </pre>
          </div>
        )}

        {section === 'experiment' && (
          <div className="space-y-4 border-t border-slate-200 pt-4 text-xs">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="text-slate-500">Data Source</div>
                <div className="mt-1 font-medium text-slate-900">{dataset.source}</div>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="text-slate-500">Leaderboard Candidates Scanned</div>
                <div className="mt-1 font-mono font-semibold text-slate-900 tabular-nums">
                  {dataset.scanned_candidates} scanned · {dataset.analyzed_with_fills} profiled
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="text-slate-500">Local Persistence</div>
                <div className="mt-1 font-mono font-medium text-slate-900">
                  data/wallets.db &amp; experiment_wallets.json
                </div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3 font-medium">Address</th>
                    <th className="px-3 py-2 font-medium">Result</th>
                    <th className="px-3 py-2 font-medium text-right">Orders / Fills</th>
                    <th className="px-3 py-2 font-medium text-right">Span (h)</th>
                    <th className="px-3 py-2 font-medium text-right">Month PnL</th>
                    <th className="py-2 pl-3 font-medium">Primary Behavioral Evidence</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {dataset.wallets.map((b) => (
                    <tr key={b.wallet.address}>
                      <td className="py-2.5 pr-3 font-mono text-slate-900">
                        {shortAddress(b.wallet.address)}
                      </td>
                      <td className="px-3 py-2.5 font-medium text-slate-800">
                        {labelDisplay(b.wallet.label)} ({b.features.bot_score.toFixed(2)})
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                        {b.features.unique_orders} / {b.features.sample_trades}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                        {b.features.span_hours.toFixed(1)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-emerald-700">
                        {formatSignedUsd(b.wallet.total_pnl_usd, true)}
                      </td>
                      <td className="py-2.5 pl-3 text-slate-600">
                        {b.features.signals.slice(0, 2).join(' · ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
