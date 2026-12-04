import { formatUgx, generateUlid, ugx } from '@dawa/core';
import type { PriceListItemsTable, PriceListsTable } from '@dawa/db';
import { useCallback, useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { searchProducts, type WsProduct } from './data.js';
import { deskContext, errorMessage } from './ledger-ctx.js';

/** Price lists with quantity breaks. Every change is a ledger op (price-list changes are logged). */
export function PriceListsPanel({
  products,
  onLedgerChanged,
}: {
  products: readonly WsProduct[];
  onLedgerChanged: () => void;
}) {
  const [lists, setLists] = useState<PriceListsTable[]>([]);
  const [selected, setSelected] = useState('');
  const [items, setItems] = useState<PriceListItemsTable[]>([]);
  const [newName, setNewName] = useState('');
  const [kind, setKind] = useState<'retail' | 'wholesale' | 'contract'>('wholesale');
  const [query, setQuery] = useState('');
  const [productId, setProductId] = useState('');
  const [unitLevel, setUnitLevel] = useState('');
  const [minQty, setMinQty] = useState('1');
  const [price, setPrice] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { db } = await getAppLedger();
    setLists(
      await db
        .selectFrom('price_lists')
        .selectAll()
        .where('active', '=', 1)
        .orderBy('name')
        .execute(),
    );
    if (selected) {
      setItems(
        await db
          .selectFrom('price_list_items')
          .selectAll()
          .where('price_list_id', '=', selected)
          .orderBy('product_id')
          .orderBy('unit_level')
          .orderBy('min_qty')
          .execute(),
      );
    } else {
      setItems([]);
    }
  }, [selected]);

  useEffect(() => {
    void load();
  }, [load]);

  const productById = new Map(products.map((p) => [p.id, p]));
  const chosen = productById.get(productId);
  const hits = productId ? [] : searchProducts(products, query, 5);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
      onLedgerChanged();
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const createList = () =>
    run(async () => {
      if (newName.trim() === '') throw new Error('Name the price list.');
      const { handle, ctx } = await deskContext();
      const id = `pl-${generateUlid()}`;
      await handle.bus.dispatch(
        {
          type: 'price_list.upserted',
          payload: { priceListId: id, fields: { name: newName.trim(), kind } },
        },
        ctx,
      );
      setNewName('');
      setSelected(id);
    });

  const setBreak = (priceUgx: number | null, forItem?: PriceListItemsTable) =>
    run(async () => {
      const target = forItem ?? {
        price_list_id: selected,
        product_id: productId,
        unit_level: unitLevel,
        min_qty: Number.parseInt(minQty, 10) || 1,
        price: 0,
      };
      if (!target.price_list_id || !target.product_id || !target.unit_level) {
        throw new Error('Choose a price list, product and unit.');
      }
      const { handle, ctx } = await deskContext();
      await handle.bus.dispatch(
        {
          type: 'price_list_item.set',
          payload: {
            priceListId: target.price_list_id,
            productId: target.product_id,
            unitLevel: target.unit_level,
            minQty: Math.max(1, target.min_qty),
            priceUgx,
          },
        },
        ctx,
      );
    });

  const input = 'rounded border border-slate-300 px-2 py-1.5 text-sm';
  return (
    <div className="space-y-4" data-testid="ws-pricelists">
      <section className="flex flex-wrap items-end gap-2">
        <input
          data-testid="ws-pl-name"
          className={input}
          placeholder="New price list name"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
        />
        <select
          className={input}
          value={kind}
          onChange={(e) => setKind(e.target.value as typeof kind)}
        >
          <option value="wholesale">Wholesale</option>
          <option value="contract">Contract</option>
          <option value="retail">Retail</option>
        </select>
        <button
          type="button"
          data-testid="ws-pl-create"
          onClick={() => void createList()}
          className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-1.5 text-sm font-medium text-white"
        >
          Create
        </button>
        <select
          data-testid="ws-pl-select"
          className={`${input} ml-4`}
          value={selected}
          onChange={(e) => setSelected(e.target.value)}
        >
          <option value="">Select a price list…</option>
          {lists.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name} ({l.kind})
            </option>
          ))}
        </select>
      </section>
      {selected && (
        <>
          <section className="space-y-2 rounded-xl border border-slate-200 p-3">
            <h3 className="text-sm font-semibold">Add / change a quantity break</h3>
            <div className="flex flex-wrap items-center gap-2">
              {chosen ? (
                <button
                  type="button"
                  onClick={() => {
                    setProductId('');
                    setUnitLevel('');
                  }}
                  className="rounded border border-slate-300 px-2 py-1 text-sm"
                >
                  {chosen.brandName} {chosen.strengthLabel} ×
                </button>
              ) : (
                <div className="relative">
                  <input
                    data-testid="ws-pl-search"
                    className={input}
                    placeholder="Search product"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  {hits.length > 0 && (
                    <ul className="absolute z-10 mt-1 w-72 rounded-lg border border-slate-200 bg-white shadow-lg">
                      {hits.map((h) => (
                        <li key={h.id}>
                          <button
                            type="button"
                            data-testid="ws-pl-hit"
                            className="w-full px-3 py-1.5 text-left text-sm hover:bg-teal-50"
                            onClick={() => {
                              setProductId(h.id);
                              setUnitLevel(h.units[0]?.level ?? '');
                              setQuery('');
                            }}
                          >
                            {h.brandName} {h.strengthLabel}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              <select
                className={input}
                value={unitLevel}
                onChange={(e) => setUnitLevel(e.target.value)}
                disabled={!chosen}
              >
                {chosen?.units.map((u) => (
                  <option key={u.level} value={u.level}>
                    {u.name}
                  </option>
                ))}
              </select>
              <input
                data-testid="ws-pl-minqty"
                className={`${input} w-24 text-right`}
                type="number"
                min={1}
                placeholder="Min qty"
                value={minQty}
                onChange={(e) => setMinQty(e.target.value)}
              />
              <input
                data-testid="ws-pl-price"
                className={`${input} w-32 text-right font-mono`}
                type="number"
                min={0}
                placeholder="Price (UGX)"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
              />
              <button
                type="button"
                data-testid="ws-pl-add"
                className="rounded-lg border border-slate-400 px-3 py-1.5 text-sm"
                onClick={() => {
                  // capture then clear first, so typing the next break never races the save
                  const value = Math.max(0, Number.parseInt(price, 10) || 0);
                  setPrice('');
                  void setBreak(value);
                }}
              >
                Save break
              </button>
            </div>
          </section>
          <table className="w-full text-sm" data-testid="ws-pl-items">
            <thead>
              <tr className="border-b border-slate-300 text-left text-xs uppercase text-slate-500">
                <th className="py-1">Product</th>
                <th>Unit</th>
                <th className="text-right">From qty</th>
                <th className="text-right">Price</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr
                  key={`${i.product_id}:${i.unit_level}:${String(i.min_qty)}`}
                  className="border-b border-slate-100"
                >
                  <td className="py-1">
                    {productById.get(i.product_id)?.brandName ?? i.product_id}
                  </td>
                  <td>{i.unit_level}</td>
                  <td className="text-right">{i.min_qty}+</td>
                  <td className="text-right font-mono">{formatUgx(ugx(i.price))}</td>
                  <td className="text-right">
                    <button
                      type="button"
                      className="text-xs text-red-700"
                      onClick={() => void setBreak(null, i)}
                    >
                      remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {error && (
        <div role="alert" className="text-sm text-red-700">
          {error}
        </div>
      )}
    </div>
  );
}
