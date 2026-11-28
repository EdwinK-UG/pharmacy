import { useState } from 'react';
import { CentreTab } from './CentreTab.js';
import { OutboxTab } from './OutboxTab.js';
import { PrefsTab } from './PrefsTab.js';
import { RulesTab } from './RulesTab.js';
import type { AlertsEngineState } from './useAlertsEngine.js';

type Tab = 'centre' | 'rules' | 'prefs' | 'outbox';
const TABS: readonly [Tab, string][] = [
  ['centre', 'Notification centre'],
  ['rules', 'Alert rules'],
  ['prefs', 'Preferences & e-mail'],
  ['outbox', 'Outbox'],
];

/** Alerts & notifications desk (PLAN §8): centre, rules, delivery preferences and outbox. */
export function AlertsView({ engine }: { engine: AlertsEngineState }) {
  const [tab, setTab] = useState<Tab>('centre');
  return (
    <section
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
      data-testid="alerts-view"
    >
      <div className="mb-4">
        <h2 className="text-lg font-semibold">Alerts &amp; notifications</h2>
        <p className="mt-1 text-sm text-slate-600">
          Works offline. An alert fires when something changes, not on a timer, and is never
          repeated unless it gets worse.
          {engine.lastRun && (
            <span data-testid="alerts-last-run" className="ml-1 text-slate-400">
              Last checked {new Date(engine.lastRun.at).toLocaleTimeString()}.
            </span>
          )}
        </p>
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
      {tab === 'rules' && <RulesTab onChanged={() => void engine.runNow()} />}
      {tab === 'prefs' && <PrefsTab onChanged={() => void engine.runNow()} />}
      {tab === 'outbox' && (
        <OutboxTab version={engine.version} onChanged={() => void engine.runNow()} />
      )}
    </section>
  );
}
