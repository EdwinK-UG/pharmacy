import {
  compliancePresetChanges,
  type AppSettings,
  type DefaultSaleUnit,
  type SettingChange,
  type SettingKey,
  type SettingValue,
} from '@dawa/core';
import { useState } from 'react';
import { useAuth } from '../auth/context.js';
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
  const { can, refresh } = useAuth();
  const [error, setError] = useState<string | null>(null);

  const apply = async (changes: SettingChange[]) => {
    setError(null);
    try {
      const { handle, ctx } = await deskContext();
      for (const c of changes) {
        await handle.bus.dispatch(
          { type: 'setting.changed', payload: { key: c.key, value: c.value } },
          ctx,
        );
      }
      onLedgerChanged();
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  const change = (key: SettingKey, value: SettingValue) => void apply([{ key, value }]);

  if (!can('settings.manage')) {
    return (
      <div className="max-w-sm space-y-2" data-testid="ws-settings-locked">
        <p className="text-sm text-slate-600">
          Owner settings can be changed by the owner only. Sign in as the owner to change them.
        </p>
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
              A customer return worth more than the invoice still owes
            </span>
            <select
              data-testid="ws-set-return-excess"
              className={sel}
              value={w.returnExcess}
              onChange={(e) => change('wholesale.returnExcess', e.target.value)}
            >
              <option value="pay_back">Pay the excess back (default)</option>
              <option value="account_credit">Keep the excess as account credit</option>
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
        <h3 className="font-semibold">Selling at the till</h3>
        <label className="mt-1 flex items-center gap-2 text-sm">
          The till sells by
          <select
            data-testid="ws-set-sale-unit"
            className={sel}
            value={settings.pos.defaultSaleUnit}
            onChange={(e) => change('pos.defaultSaleUnit', e.target.value as DefaultSaleUnit)}
          >
            <option value="strip">The strip (default)</option>
            <option value="pack">The whole pack</option>
            <option value="single">One tablet or capsule</option>
          </select>
        </label>
        <p className="mt-1 text-xs text-slate-500">
          This is the unit added when a product is searched. Each product keeps its own strip size,
          set when it is added. A product with no strip sells by the whole pack. A scanned barcode
          still adds the whole pack, and the unit can be changed on any line.
        </p>
      </section>
      <section>
        <h3 className="font-semibold">Receiving</h3>
        <label className="mt-1 flex items-center gap-2 text-sm">
          <input
            data-testid="ws-set-auto-batch"
            type="checkbox"
            checked={settings.receiving.autoBatchId}
            onChange={(e) => change('receiving.autoBatchId', e.target.checked)}
          />
          Allow automatic batch ids when the invoice and the pack show no batch number (on by
          default)
        </label>
        <p className="mt-1 text-xs text-slate-500">
          The id looks like NB-KAMP-20261202-1 and is flagged as automatic. The expiry date is still
          required. A recall cannot find an automatic batch by its number, so such stock is recalled
          by product and delivery date instead. With this off, every line needs a real batch number.
        </p>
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
