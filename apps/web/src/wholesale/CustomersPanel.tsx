import { customerBalanceUgx, formatUgx, generateUlid, ugx } from '@dawa/core';
import type { PriceListsTable } from '@dawa/db';
import { useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import type { WsCustomer } from './data.js';
import { deskContext, errorMessage } from './ledger-ctx.js';
import { parseWholeNumber } from './whole-number.js';

const TYPES = [
  'pharmacy',
  'drug_shop',
  'clinic',
  'hospital',
  'ngo',
  'individual',
  'other',
] as const;

interface FormState {
  id: string | null;
  name: string;
  type: (typeof TYPES)[number];
  contactName: string;
  phone: string;
  address: string;
  route: string;
  tin: string;
  licenceNo: string;
  licenceExpiry: string;
  priceListId: string;
  creditLimit: string;
  termsDays: string;
  minShelfLife: string;
}

const EMPTY: FormState = {
  id: null,
  name: '',
  type: 'pharmacy',
  contactName: '',
  phone: '',
  address: '',
  route: '',
  tin: '',
  licenceNo: '',
  licenceExpiry: '',
  priceListId: '',
  creditLimit: '',
  termsDays: '0',
  minShelfLife: '',
};

function nullable(s: string): string | null {
  return s.trim() === '' ? null : s.trim();
}

/** B2B accounts. Only the name is needed: licence number and TIN are always optional. */
export function CustomersPanel({
  customers,
  onLedgerChanged,
}: {
  customers: readonly WsCustomer[];
  onLedgerChanged: () => void;
}) {
  const [form, setForm] = useState<FormState>(EMPTY);
  const [priceLists, setPriceLists] = useState<PriceListsTable[]>([]);
  const [balances, setBalances] = useState<Map<string, number>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      const { db } = await getAppLedger();
      setPriceLists(
        await db.selectFrom('price_lists').selectAll().where('active', '=', 1).execute(),
      );
      const m = new Map<string, number>();
      for (const c of customers) m.set(c.id, await customerBalanceUgx(db, c.id));
      setBalances(m);
    })();
  }, [customers]);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  const edit = (c: WsCustomer) =>
    setForm({
      id: c.id,
      name: c.name,
      type: (TYPES as readonly string[]).includes(c.type) ? (c.type as FormState['type']) : 'other',
      contactName: c.contact_name ?? '',
      phone: c.phone ?? '',
      address: c.address ?? '',
      route: c.route ?? '',
      tin: c.tin ?? '',
      licenceNo: c.licence_no ?? '',
      licenceExpiry: c.licence_expiry ?? '',
      priceListId: c.price_list_id ?? '',
      creditLimit: c.credit_limit === null ? '' : String(c.credit_limit),
      termsDays: String(c.terms_days),
      minShelfLife: c.min_shelf_life_months === null ? '' : String(c.min_shelf_life_months),
    });

  const save = async () => {
    setError(null);
    setSaved(null);
    if (form.name.trim() === '') {
      setError('Business name is required. Everything else is optional.');
      return;
    }
    // Whole numbers only: "2.5" or "1e6" is refused with a message, never read as 2 or 1 (R4-N2).
    const creditLimitUgx =
      form.creditLimit.trim() === '' ? null : parseWholeNumber(form.creditLimit);
    if (form.creditLimit.trim() !== '' && creditLimitUgx === null) {
      setError(
        'Credit limit must be a whole UGX amount, with no decimals. Leave it empty for none.',
      );
      return;
    }
    const termsDays =
      form.termsDays.trim() === '' ? 0 : parseWholeNumber(form.termsDays, { max: 365 });
    if (termsDays === null) {
      setError('Payment terms must be a whole number of days, from 0 to 365.');
      return;
    }
    const minShelfLifeMonths =
      form.minShelfLife.trim() === '' ? null : parseWholeNumber(form.minShelfLife, { max: 120 });
    if (form.minShelfLife.trim() !== '' && minShelfLifeMonths === null) {
      setError('Minimum shelf life must be a whole number of months, from 0 to 120.');
      return;
    }
    try {
      const { handle, ctx } = await deskContext();
      const customerId = form.id ?? `cus-${generateUlid()}`;
      await handle.bus.dispatch(
        {
          type: 'customer.upserted',
          payload: {
            customerId,
            createdAt: new Date().toISOString(),
            fields: {
              name: form.name.trim(),
              type: form.type,
              contactName: nullable(form.contactName),
              phone: nullable(form.phone),
              address: nullable(form.address),
              route: nullable(form.route),
              tin: nullable(form.tin),
              licenceNo: nullable(form.licenceNo),
              licenceExpiry: nullable(form.licenceExpiry),
              priceListId: nullable(form.priceListId),
              creditLimitUgx,
              termsDays,
              minShelfLifeMonths,
            },
          },
        },
        ctx,
      );
      setSaved(form.name.trim());
      setForm(EMPTY);
      onLedgerChanged();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const input = 'w-full rounded border border-slate-300 px-2 py-1.5 text-sm';
  return (
    <div className="grid gap-6 md:grid-cols-[1fr_1.2fr]" data-testid="ws-customers">
      <section className="space-y-2">
        <h3 className="font-semibold">{form.id ? 'Edit customer' : 'New customer'}</h3>
        <input
          data-testid="ws-cust-name"
          className={input}
          placeholder="Business name *"
          value={form.name}
          onChange={(e) => set('name', e.target.value)}
        />
        <div className="grid grid-cols-2 gap-2">
          <select
            data-testid="ws-cust-type"
            className={input}
            value={form.type}
            onChange={(e) => set('type', e.target.value as FormState['type'])}
          >
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t.replace('_', ' ')}
              </option>
            ))}
          </select>
          <input
            className={input}
            placeholder="Contact person"
            value={form.contactName}
            onChange={(e) => set('contactName', e.target.value)}
          />
          <input
            className={input}
            placeholder="Phone"
            value={form.phone}
            onChange={(e) => set('phone', e.target.value)}
          />
          <input
            className={input}
            placeholder="Route / area"
            value={form.route}
            onChange={(e) => set('route', e.target.value)}
          />
        </div>
        <input
          className={input}
          placeholder="Delivery address"
          value={form.address}
          onChange={(e) => set('address', e.target.value)}
        />
        <fieldset className="rounded border border-dashed border-slate-300 p-2">
          <legend className="px-1 text-xs text-slate-500">All optional</legend>
          <div className="grid grid-cols-3 gap-2">
            <input
              data-testid="ws-cust-tin"
              className={input}
              placeholder="TIN"
              value={form.tin}
              onChange={(e) => set('tin', e.target.value)}
            />
            <input
              data-testid="ws-cust-licence"
              className={input}
              placeholder="Licence no."
              value={form.licenceNo}
              onChange={(e) => set('licenceNo', e.target.value)}
            />
            <input
              className={input}
              type="date"
              title="Licence expiry"
              value={form.licenceExpiry}
              onChange={(e) => set('licenceExpiry', e.target.value)}
            />
          </div>
        </fieldset>
        <div className="grid grid-cols-2 gap-2">
          <select
            data-testid="ws-cust-pricelist"
            className={input}
            value={form.priceListId}
            onChange={(e) => set('priceListId', e.target.value)}
          >
            <option value="">No price list (product prices)</option>
            {priceLists.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <input
            data-testid="ws-cust-credit-limit"
            className={input}
            type="number"
            min={0}
            placeholder="Credit limit (UGX, blank = none)"
            value={form.creditLimit}
            onChange={(e) => set('creditLimit', e.target.value)}
          />
          <select
            className={input}
            value={form.termsDays}
            onChange={(e) => set('termsDays', e.target.value)}
          >
            {[0, 7, 14, 30].map((d) => (
              <option key={d} value={d}>
                {d === 0 ? 'Cash terms' : `${String(d)} days`}
              </option>
            ))}
          </select>
          <input
            data-testid="ws-cust-min-shelf"
            className={input}
            type="number"
            min={0}
            placeholder="Min shelf life (months)"
            value={form.minShelfLife}
            onChange={(e) => set('minShelfLife', e.target.value)}
          />
        </div>
        {error && (
          <div data-testid="ws-cust-error" role="alert" className="text-sm text-red-700">
            {error}
          </div>
        )}
        {saved && (
          <div data-testid="ws-cust-saved" className="text-sm text-teal-700">
            Saved {saved}
          </div>
        )}
        <div className="flex gap-2">
          <button
            type="button"
            data-testid="ws-cust-save"
            onClick={() => void save()}
            className="rounded-lg bg-[var(--brand-primary-700)] px-4 py-2 text-sm font-medium text-white"
          >
            Save customer
          </button>
          {form.id && (
            <button
              type="button"
              onClick={() => setForm(EMPTY)}
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            >
              Cancel
            </button>
          )}
        </div>
      </section>
      <section>
        <h3 className="mb-2 font-semibold">Customers ({customers.length})</h3>
        <ul data-testid="ws-customer-list" className="divide-y divide-slate-100 text-sm">
          {customers.map((c) => (
            <li key={c.id} className="flex items-center justify-between py-2">
              <div>
                <button
                  type="button"
                  className="font-medium hover:underline"
                  onClick={() => edit(c)}
                >
                  {c.name}
                </button>
                <div className="text-xs text-slate-500">
                  {c.type.replace('_', ' ')}
                  {c.licence_no ? ` · licence ${c.licence_no}` : ''}
                  {c.credit_limit !== null ? ` · limit ${formatUgx(ugx(c.credit_limit))}` : ''}
                </div>
              </div>
              <div className="font-mono text-xs">
                {formatUgx(ugx(Math.max(0, balances.get(c.id) ?? 0)))}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
