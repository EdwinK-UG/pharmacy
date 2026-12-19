import type { ExpiryBannerTier } from '@dawa/core';
import { useEffect, useState } from 'react';
import { ExpiryReview } from '../expiry/ExpiryReview.js';
import type { ExpiryBannerHandle } from '../expiry/useExpiryBanner.js';
import { CentreTab } from './CentreTab.js';
import { formatKampalaTime } from './format.js';
import { OutboxTab } from './OutboxTab.js';
import { PrefsTab } from './PrefsTab.js';
import { RulesTab } from './RulesTab.js';
import type { AlertsEngineState } from './useAlertsEngine.js';
import { InfoTip } from '../ui/InfoTip.js';

type Tab = 'centre' | 'expiry' | 'rules' | 'prefs' | 'outbox';
const TABS: readonly [Tab, string][] = [
  ['centre', 'Notification centre'],
  ['expiry', 'Expiry review'],
  ['rules', 'Alert rules'],
  ['prefs', 'Preferences & e-mail'],
  ['outbox', 'Outbox'],
];

/** Alerts & notifications desk (PLAN §8): centre, rules, delivery preferences and outbox. */
export function AlertsView({
  engine,
  expiry,
  reviewRequest,
  onStockChanged,
  onGoProducts,
  canManageMail = false,
}: {
  engine: AlertsEngineState;
  expiry: ExpiryBannerHandle;
  /** The expiry banner's "Review" button: opens the Expiry review, on one tier or all. */
  reviewRequest: { tier: ExpiryBannerTier | null; n: number } | null;
  onStockChanged: () => void;
  onGoProducts: () => void;
  /** Owner settings: may see and change the mail account used for alerts. */
  canManageMail?: boolean;
}) {
  const [tab, setTab] = useState<Tab>(reviewRequest ? 'expiry' : 'centre');
  const [tierFilter, setTierFilter] = useState<ExpiryBannerTier | null>(
    reviewRequest?.tier ?? null,
  );
  useEffect(() => {
    if (!reviewRequest) return;
    setTab('expiry');
    setTierFilter(reviewRequest.tier);
  }, [reviewRequest]);
  return (
    <section
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
      data-testid="alerts-view"
    >
      <div className="mb-4">
        <div className="flex items-center gap-1">
          <h2 className="text-lg font-semibold">Alerts &amp; notifications</h2>
          <InfoTip>
            Works offline. An alert fires when something changes, not on a timer, and is never
            repeated unless it gets worse.
          </InfoTip>
        </div>
        {engine.lastRun && (
          <p className="mt-1 text-sm text-slate-400">
            <span data-testid="alerts-last-run">
              Last checked {formatKampalaTime(engine.lastRun.at)}.
            </span>
          </p>
        )}
      </div>
      <nav className="mb-4 flex flex-wrap gap-1 border-b border-slate-200 pb-2 text-sm">
        {TABS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            data-testid={`alerts-tab-${id}`}
            onClick={() => setTab(id)}
            className={`rounded-md px-3 py-1.5 ${tab === id ? 'bg-slate-800 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
          >
            {label}
          </button>
        ))}
      </nav>
      {engine.error && (
        <div
          role="alert"
          className="mb-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
        >
          {engine.error}
        </div>
      )}
      {tab === 'centre' && (
        <CentreTab
          version={engine.version}
          running={engine.running}
          onRunNow={engine.runNow}
          onChanged={() => void engine.runNow()}
        />
      )}
      {tab === 'expiry' && (
        <ExpiryReview
          expiry={expiry}
          tierFilter={tierFilter}
          onTierFilter={setTierFilter}
          onChanged={() => {
            onStockChanged();
            void engine.runNow();
          }}
          onGoProducts={onGoProducts}
        />
      )}
      {tab === 'rules' && <RulesTab onChanged={() => void engine.runNow()} />}
      {tab === 'prefs' && (
        <PrefsTab onChanged={() => void engine.runNow()} canManageMail={canManageMail} />
      )}
      {tab === 'outbox' && (
        <OutboxTab version={engine.version} onChanged={() => void engine.runNow()} />
      )}
    </section>
  );
}
