import { DEFAULT_EXPIRY_LEADS, type CommandContext } from '@dawa/core';
import type { Severity } from '@dawa/notify';
import { useCallback, useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { DAYS_PER_MONTH, leadsFromMonths } from './leads.js';
import { currentUserId } from './user.js';

interface RuleView {
  kind: 'expiry' | 'stock';
  scopeType: 'global' | 'category' | 'product';
  scopeId: string;
  active: boolean;
  params: Record<string, unknown>;
  scopeLabel: string;
}

interface ProductHit {
  id: string;
  name: string;
}

function describe(r: RuleView): string {
  if (r.kind === 'expiry') {
    const leads = (r.params['leads'] as { days: number }[])
      .map((l) => l.days)
      .sort((a, b) => b - a);
    const months = leads.map((d) => `${String(Math.round((d / DAYS_PER_MONTH) * 10) / 10)}`);
    return `Alert ${months.join(', ')} months before expiry`;
  }
  return `Alert when below ${String(r.params['minQty'])} ${String(r.params['unitLevel'])}`;
}

/**
 * Owner alert rules (PLAN §8.1): expiry lead times and fixed stock minimums, global, per
 * category or per product. The most specific rule wins; a muted rule switches that scope off.
 */
export function RulesTab({ onChanged }: { onChanged: () => void }) {
  const [rules, setRules] = useState<RuleView[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [levels, setLevels] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const [kind, setKind] = useState<'expiry' | 'stock'>('expiry');
  const [scopeType, setScopeType] = useState<'global' | 'category' | 'product'>('global');
  const [category, setCategory] = useState('');
  const [productQuery, setProductQuery] = useState('');
  const [product, setProduct] = useState<ProductHit | null>(null);
  const [hits, setHits] = useState<ProductHit[]>([]);
  const [monthsText, setMonthsText] = useState('6, 3, 1');
  const [minQty, setMinQty] = useState('5');
  const [unitLevel, setUnitLevel] = useState('box');

  const load = useCallback(async () => {
    const { db } = await getAppLedger();
    const rows = await db.selectFrom('alert_rules').selectAll().execute();
    const productIds = rows.filter((r) => r.scope_type === 'product').map((r) => r.scope_id);
    const names = new Map<string, string>();
    if (productIds.length > 0) {
      const ps = await db
        .selectFrom('products')
        .select(['id', 'brand_name'])
        .where('id', 'in', productIds)
        .execute();
      for (const p of ps) names.set(p.id, p.brand_name);
    }
    setRules(
      rows.map((r) => ({
        kind: r.kind as RuleView['kind'],
        scopeType: r.scope_type as RuleView['scopeType'],
        scopeId: r.scope_id,
        active: r.active === 1,
        params: JSON.parse(r.params_json) as Record<string, unknown>,
        scopeLabel:
          r.scope_type === 'global'
            ? 'All products'
            : r.scope_type === 'category'
              ? `Category: ${r.scope_id}`
              : `Product: ${names.get(r.scope_id) ?? r.scope_id}`,
      })),
    );
    const cats = await db
      .selectFrom('products')
      .select('therapeutic_class')
      .distinct()
      .where('therapeutic_class', 'is not', null)
      .orderBy('therapeutic_class')
      .execute();
    setCategories(cats.map((c) => c.therapeutic_class ?? '').filter((c) => c !== ''));
    const lv = await db.selectFrom('product_units').select('level').distinct().execute();
    const list = lv.map((l) => l.level).sort();
    setLevels(list);
    setUnitLevel((cur) => (list.includes(cur) ? cur : (list[0] ?? cur)));
  }, []);

  useEffect(() => {
    void load().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [load]);

  useEffect(() => {
    if (scopeType !== 'product' || productQuery.trim().length < 2 || product) {
      setHits([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const { db } = await getAppLedger();
      const rows = await db
        .selectFrom('products')
        .select(['id', 'brand_name'])
        .where('brand_name', 'like', `%${productQuery.trim()}%`)
        .orderBy('brand_name')
        .limit(8)
        .execute();
      if (!cancelled) setHits(rows.map((r) => ({ id: r.id, name: r.brand_name })));
    })();
    return () => {
      cancelled = true;
    };
  }, [productQuery, scopeType, product]);

  const ctx = async (): Promise<{
    handle: Awaited<ReturnType<typeof getAppLedger>>;
    ctx: CommandContext;
  }> => {
    const handle = await getAppLedger();
    return {
      handle,
      ctx: {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId: handle.deviceId,
        actorUserId: currentUserId(),
        nowMs: Date.now(),
      },
    };
  };

  const scopeId = (): string | null =>
    scopeType === 'global'
      ? null
      : scopeType === 'category'
        ? category || null
        : (product?.id ?? null);

  const run = async (fn: () => Promise<void>, message: string) => {
    setError(null);
    setSaved(null);
    try {
      await fn();
      setSaved(message);
      await load();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const save = () =>
    run(async () => {
      const sid = scopeId();
      if (scopeType !== 'global' && !sid) throw new Error('Choose the category or product first.');
      const { handle, ctx: c } = await ctx();
      if (kind === 'expiry') {
        const leads = leadsFromMonths(monthsText);
        if (!leads) throw new Error('Enter the months before expiry, for example 6, 3, 1.');
        await handle.bus.dispatch(
          {
            type: 'alert_rule.set',
            payload: { kind: 'expiry', scopeType, scopeId: sid, active: true, params: { leads } },
          },
          c,
        );
      } else {
        const qty = Number.parseInt(minQty, 10);
        if (!Number.isSafeInteger(qty) || qty < 0) throw new Error('Enter a whole-number minimum.');
        await handle.bus.dispatch(
          {
            type: 'alert_rule.set',
            payload: {
              kind: 'stock',
              scopeType,
              scopeId: sid,
              active: true,
              params: { minQty: qty, unitLevel },
            },
          },
          c,
        );
      }
    }, 'Rule saved');

  const toggle = (r: RuleView) =>
    run(
      async () => {
        const { handle, ctx: c } = await ctx();
        const scope = {
          scopeType: r.scopeType,
          scopeId: r.scopeType === 'global' ? null : r.scopeId,
          active: !r.active,
        };
        if (r.kind === 'expiry') {
          await handle.bus.dispatch(
            {
              type: 'alert_rule.set',
              payload: {
                kind: 'expiry',
                ...scope,
                params: r.params as { leads: { days: number; severity: Severity }[] },
              },
            },
            c,
          );
        } else {
          await handle.bus.dispatch(
            {
              type: 'alert_rule.set',
              payload: {
                kind: 'stock',
                ...scope,
                params: r.params as { minQty: number; unitLevel: string },
              },
            },
            c,
          );
        }
      },
      r.active ? 'Rule muted' : 'Rule switched on',
    );

  const remove = (r: RuleView) =>
    run(async () => {
      const { handle, ctx: c } = await ctx();
      await handle.bus.dispatch(
        {
          type: 'alert_rule.removed',
          payload: {
            kind: r.kind,
            scopeType: r.scopeType,
            scopeId: r.scopeType === 'global' ? null : r.scopeId,
          },
        },
        c,
      );
    }, 'Rule removed');

  const defaultMonths = DEFAULT_EXPIRY_LEADS.map((l) => l.days / DAYS_PER_MONTH).join(', ');

  return (
    <div className="space-y-5" data-testid="alerts-rules">
      <p className="text-sm text-slate-600">
        With no expiry rule, alerts start {defaultMonths} months before expiry. Stock alerts need a
        minimum; there is no default. The most specific rule applies: product, then category, then
        all products. The warning banner shown on every screen is separate: it always uses fixed
        tiers (within 1 month red, 2 months orange, 3 months yellow; expired stock deep red),
        whatever rules you set here. A rule switched off for a product also keeps that product off
        the banner, except for expired stock.
      </p>

      <div className="space-y-3 rounded border border-slate-200 p-4">
        <h3 className="text-sm font-semibold">Add or change a rule</h3>
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label className="space-y-1">
            <span className="block text-xs text-slate-500">Alert about</span>
            <select
              data-testid="rule-kind"
              value={kind}
              onChange={(e) => setKind(e.target.value as 'expiry' | 'stock')}
              className="rounded border border-slate-300 px-2 py-1.5"
            >
              <option value="expiry">Expiry</option>
              <option value="stock">Low stock</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-xs text-slate-500">Applies to</span>
            <select
              data-testid="rule-scope"
              value={scopeType}
              onChange={(e) => {
                setScopeType(e.target.value as 'global' | 'category' | 'product');
                setProduct(null);
                setProductQuery('');
              }}
              className="rounded border border-slate-300 px-2 py-1.5"
            >
              <option value="global">All products</option>
              <option value="category">A category</option>
              <option value="product">One product</option>
            </select>
          </label>
          {scopeType === 'category' && (
            <label className="space-y-1">
              <span className="block text-xs text-slate-500">Category</span>
              <select
                data-testid="rule-category"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="rounded border border-slate-300 px-2 py-1.5"
              >
                <option value="">Choose…</option>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
          )}
          {scopeType === 'product' && (
            <div className="relative space-y-1">
              <span className="block text-xs text-slate-500">Product</span>
              <input
                data-testid="rule-product"
                value={product ? product.name : productQuery}
                onChange={(e) => {
                  setProduct(null);
                  setProductQuery(e.target.value);
                }}
                placeholder="Type 2+ letters"
                className="w-56 rounded border border-slate-300 px-2 py-1.5"
              />
              {hits.length > 0 && (
                <ul className="absolute z-10 mt-1 w-56 rounded border border-slate-200 bg-white shadow">
                  {hits.map((h) => (
                    <li key={h.id}>
                      <button
                        type="button"
                        data-testid="rule-product-hit"
                        onClick={() => setProduct(h)}
                        className="block w-full px-2 py-1 text-left hover:bg-slate-100"
                      >
                        {h.name}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {kind === 'expiry' ? (
            <label className="space-y-1">
              <span className="block text-xs text-slate-500">Months before expiry</span>
              <input
                data-testid="rule-months"
                value={monthsText}
                onChange={(e) => setMonthsText(e.target.value)}
                className="w-32 rounded border border-slate-300 px-2 py-1.5 font-mono"
              />
            </label>
          ) : (
            <>
              <label className="space-y-1">
                <span className="block text-xs text-slate-500">Alert below</span>
                <input
                  data-testid="rule-min-qty"
                  type="number"
                  min={0}
                  value={minQty}
                  onChange={(e) => setMinQty(e.target.value)}
                  className="w-24 rounded border border-slate-300 px-2 py-1.5 text-right font-mono"
                />
              </label>
              <label className="space-y-1">
                <span className="block text-xs text-slate-500">Unit</span>
                <select
                  data-testid="rule-unit"
                  value={unitLevel}
                  onChange={(e) => setUnitLevel(e.target.value)}
                  className="rounded border border-slate-300 px-2 py-1.5"
                >
                  {(levels.length > 0 ? levels : ['box']).map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          <button
            type="button"
            data-testid="rule-save"
            onClick={() => void save()}
            className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-1.5 font-medium text-white"
          >
            Save rule
          </button>
        </div>
        {kind === 'stock' && (
          <p className="text-xs text-slate-500">
            If a demand forecast later suggests a higher reorder point, the higher of the two is
            used.
          </p>
        )}
        {error && (
          <div
            role="alert"
            className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {error}
          </div>
        )}
        {saved && (
          <div data-testid="rule-saved" className="text-sm text-teal-700">
            {saved}
          </div>
        )}
      </div>

      <table className="w-full text-sm" data-testid="rules-table">
        <thead>
          <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
            <th className="py-1">Type</th>
            <th>Applies to</th>
            <th>Rule</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rules.length === 0 && (
            <tr>
              <td colSpan={4} className="py-3 text-slate-500">
                No rules yet. Built-in expiry alerts apply.
              </td>
            </tr>
          )}
          {rules.map((r) => (
            <tr
              key={`${r.kind}:${r.scopeType}:${r.scopeId}`}
              data-testid="rule-row"
              className="border-b border-slate-100"
            >
              <td className="py-1.5">{r.kind === 'expiry' ? 'Expiry' : 'Low stock'}</td>
              <td>{r.scopeLabel}</td>
              <td className={r.active ? '' : 'text-slate-400 line-through'}>
                {describe(r)}
                {!r.active && <span className="ml-2 text-xs no-underline">(muted)</span>}
              </td>
              <td className="space-x-1 text-right">
                <button
                  type="button"
                  data-testid="rule-toggle"
                  onClick={() => void toggle(r)}
                  className="rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50"
                >
                  {r.active ? 'Mute' : 'Switch on'}
                </button>
                <button
                  type="button"
                  data-testid="rule-remove"
                  onClick={() => void remove(r)}
                  className="rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50"
                >
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
