import {
  compliancePresetChanges,
  type AppSettings,
  type SettingChange,
  type SettingKey,
  type SettingValue,
} from '@dawa/core';
import { useState } from 'react';
import { MANAGER_PIN } from '../manager-pin.js';
import { deskContext, errorMessage } from './ledger-ctx.js';

const CLASSES = [
  ['classA', 'Class A'],
  ['classB', 'Class B'],
  ['classC2', 'Class C (Group II)'],
  ['pom', 'Other prescription-only'],
  ['otc', 'OTC'],
] as const;

/**
 * Owner-controlled wholesale settings. Every compliance check defaults to `off`: with a check
 * off there is no prompt and nothing is recorded (PLAN §3.1 principle 6, §10.3).
 */
export function SettingsPanel({
  settings,
  onLedgerChanged,
}: {
  settings: AppSettings;
  onLedgerChanged: () => void;
}) {
  const [pin, setPin] = useState('');
  const [unlocked, setUnlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = async (changes: SettingChange[]) => {
    setError(null);
    try {
      const { handle, ctx } = await deskContext({ approverUserId: 'usr-manager' });
      for (const c of changes) {
        await handle.bus.dispatch(
          { type: 'setting.changed', payload: { key: c.key, value: c.value } },
          ctx,
        );
      }
      onLedgerChanged();
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  const change = (key: SettingKey, value: SettingValue) => void apply([{ key, value }]);

  if (!unlocked) {
    return (
      <div className="max-w-sm space-y-2" data-testid="ws-settings-locked">
        <p className="text-sm text-slate-600">Owner settings are protected by the manager PIN.</p>
        <div className="flex gap-2">
          <input
            data-testid="ws-settings-pin"
            type="password"
            inputMode="numeric"
            placeholder="Manager PIN"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            className="rounded border border-slate-300 px-2 py-1.5 text-sm"
          />
          <button
            type="button"
            data-testid="ws-settings-unlock"
            onClick={() => {
              if (pin === MANAGER_PIN) {
                setUnlocked(true);
                setError(null);
              } else setError('Invalid manager PIN.');
            }}
            className="rounded-lg bg-slate-800 px-3 py-1.5 text-sm text-white"
          >
            Unlock
          </button>
        </div>
        {error && (
          <div role="alert" className="text-sm text-red-700">
            {error}
          </div>
        )}
      </div>
    );
  }

  const sel = 'rounded border border-slate-300 px-2 py-1 text-sm';
  const w = settings.wholesale;
  return (
    <div className="space-y-6" data-testid="ws-settings">
      <section>
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">Buyer licence checks</h3>
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="ws-preset-on"
              className="rounded border border-slate-400 px-2 py-1 text-xs"
              onClick={() => void apply(compliancePresetChanges(true))}
            >
              Compliance mode preset
            </button>
            <button
              type="button"
              data-testid="ws-preset-off"
              className="rounded border border-slate-300 px-2 py-1 text-xs"
              onClick={() => void apply(compliancePresetChanges(false))}
            >
              Turn all off
            </button>
          </div>
        </div>
        <p className="mb-2 text-xs text-slate-500">
          Off by default. <em>Require</em> blocks a sale unless the customer has a valid licence on
          file; <em>warn</em> asks for one-key acknowledgement. Basis: Cap. 206 s.22, s.24(3), s.27.
          Nothing is prompted or recorded for a class that is off.
        </p>
        <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
          {CLASSES.map(([key, label]) => (
            <label key={key} className="text-sm">
              <span className="block text-xs text-slate-500">{label}</span>
              <select
                data-testid={`ws-set-licence-${key}`}
                className={sel}
                value={w.buyerLicenceCheck[key]}
                onChange={(e) => change(`wholesale.buyerLicenceCheck.${key}`, e.target.value)}
              >
                <option value="off">Off</option>
                <option value="warn">Warn</option>
                <option value="require">Require</option>
              </select>
            </label>
          ))}
        </div>
      </section>
      <section>
        <h3 className="font-semibold">Signed orders (Class A / B / C-II)</h3>
        <p className="mb-2 text-xs text-slate-500">
          Cap. 206 s.24(3). <em>Follow up</em> completes the sale and tracks the written order due
          within 24 h.
        </p>
        <select
          data-testid="ws-set-signed-order"
          className={sel}
          value={w.signedOrder}
          onChange={(e) => change('wholesale.signedOrder', e.target.value)}
        >
          <option value="off">Off</option>
          <option value="follow_up">Follow up within 24 h</option>
          <option value="require">Require before completing</option>
        </select>
      </section>
      <section>
        <h3 className="font-semibold">Credit and stock guards</h3>
        <div className="mt-2 flex flex-wrap gap-4 text-sm">
          <label>
            <span className="block text-xs text-slate-500">When a credit limit is exceeded</span>
            <select
              data-testid="ws-set-credit-mode"
              className={sel}
              value={w.creditLimitMode}
              onChange={(e) => change('wholesale.creditLimitMode', e.target.value)}
            >
              <option value="pin">Manager PIN override</option>
              <option value="warn">Warn only</option>
              <option value="block">Block</option>
            </select>
          </label>
          <label>
            <span className="block text-xs text-slate-500">
              Min shelf life when picking (months, 0 = off)
            </span>
            <input
              data-testid="ws-set-shelf"
              type="number"
              min={0}
              className={`${sel} w-24`}
              defaultValue={w.minShelfLifeMonths}
              onBlur={(e) =>
                change(
                  'wholesale.minShelfLifeMonths',
                  Math.max(0, Number.parseInt(e.target.value, 10) || 0),
                )
              }
            />
          </label>
          <label>
            <span className="block text-xs text-slate-500">Min margin over cost (%, 0 = off)</span>
            <input
              data-testid="ws-set-margin"
              type="number"
              min={0}
              max={100}
              className={`${sel} w-24`}
              defaultValue={w.minMarginPercent}
              onBlur={(e) =>
                change(
                  'wholesale.minMarginPercent',
                  Math.min(100, Math.max(0, Number.parseInt(e.target.value, 10) || 0)),
                )
              }
            />
          </label>
        </div>
      </section>
      <section>
        <h3 className="font-semibold">Override logging</h3>
        <label className="mt-1 flex items-center gap-2 text-sm">
          <input
            data-testid="ws-set-log-overrides"
            type="checkbox"
            checked={settings.compliance.logOverrides}
            onChange={(e) => change('compliance.logOverrides', e.target.checked)}
          />
          Record who overrode a <em>warn</em> rule, and why (off by default)
        </label>
      </section>
      <section className="text-xs text-slate-500">
        Stock pool:{' '}
        {settings.stock.separateWholesalePool
          ? 'separate wholesale pool'
          : 'one shared pool for retail and wholesale'}{' '}
        (set by the licence profile). Cap. 206 s.37(2)(b) expects separate wholesale premises; this
        system never blocks or nags about it.
      </section>
      {error && (
        <div role="alert" className="text-sm text-red-700">
          {error}
        </div>
      )}
    </div>
  );
}
