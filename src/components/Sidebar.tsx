import { Activity, Code2, Compass, Layers } from 'lucide-react';

export type ActiveTab = 'screening' | 'inspector' | 'blueprints';

interface SidebarProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  walletCount: number;
  botCount: number;
  hip3DexCount: number;
  birdeyeConfigured: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export function Sidebar({
  activeTab,
  onSelectTab,
  walletCount,
  botCount,
  hip3DexCount,
  birdeyeConfigured,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const navItems: Array<{
    id: ActiveTab;
    label: string;
    detail: string;
    icon: typeof Compass;
  }> = [
    {
      id: 'screening',
      label: 'Screening',
      detail: `${walletCount} indexed`,
      icon: Compass,
    },
    {
      id: 'inspector',
      label: 'Behavior & Fills',
      detail: `${botCount} bots`,
      icon: Activity,
    },
    {
      id: 'blueprints',
      label: 'Specs (A/B/C)',
      detail: 'Python',
      icon: Code2,
    },
  ];

  const handleSelect = (id: ActiveTab) => {
    onSelectTab(id);
    onCloseMobile();
  };

  return (
    <>
      {mobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-slate-900/30 lg:hidden"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-[260px] shrink-0 flex-col border-r border-slate-200 bg-white transition-transform duration-150 lg:static lg:translate-x-0 ${
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex h-14 items-center gap-2.5 border-b border-slate-200 px-5">
          <Layers className="h-5 w-5 shrink-0 text-teal-700" aria-hidden="true" />
          <span className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
            AlphaFlow Engine
          </span>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="Primary Navigation">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelect(item.id)}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${
                  active
                    ? 'bg-slate-900 font-medium text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <span className="flex items-center gap-2.5 whitespace-nowrap min-w-0 truncate">
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                </span>
                <span
                  className={`shrink-0 text-xs tabular-nums whitespace-nowrap ${
                    active ? 'text-slate-300' : 'text-slate-400'
                  }`}
                >
                  {item.detail}
                </span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 p-4 text-xs text-slate-600 space-y-2.5">
          <div className="font-medium text-slate-800">Active Data Feeds</div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span>Hyperliquid Public</span>
              <span className="font-medium text-emerald-700">No-Auth Ready</span>
            </div>
            <div className="flex items-center justify-between">
              <span>HIP-3 Perp DEXs</span>
              <span className="font-mono tabular-nums text-slate-800">
                {hip3DexCount > 0 ? `${hip3DexCount} live` : 'On-demand'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span>Birdeye Solana</span>
              <span className={birdeyeConfigured ? 'font-medium text-emerald-700' : 'text-slate-500'}>
                {birdeyeConfigured ? 'Key Active' : 'Env Secret Optional'}
              </span>
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
