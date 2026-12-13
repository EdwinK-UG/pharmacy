import { loadSettings, toKampalaIsoDate, cloneDefaultSettings, type AppSettings } from '@dawa/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { CustomersPanel } from './CustomersPanel.js';
import {
  loadCustomers,
  loadWholesaleCatalogue,
  reloadWholesaleStock,
  type WsCustomer,
  type WsProduct,
} from './data.js';
import { InvoiceBuilder } from './InvoiceBuilder.js';
import { PriceListsPanel } from './PriceListsPanel.js';
import { ReceivablesPanel } from './ReceivablesPanel.js';
import { ReturnsPanel } from './ReturnsPanel.js';
import { SettingsPanel } from './SettingsPanel.js';
import { OwnerConfirm } from '../auth/OwnerConfirm.js';
import { InfoTip } from '../ui/InfoTip.js';

type Tab = 'invoice' | 'customers' | 'receivables' | 'returns' | 'pricelists' | 'settings';

const TABS: readonly [Tab, string][] = [
  ['invoice', 'New invoice'],
  ['customers', 'Customers'],
  ['receivables', 'Receivables'],
  ['returns', 'Returns'],
  ['pricelists', 'Price lists'],
  ['settings', 'Settings'],
];

/** Changes that arrive together (another device's, a page at a time) are read once. */
const RELOAD_DEBOUNCE_MS = 300;

/** Wholesale desk: B2B invoices, accounts, receivables, returns, price lists and settings. */
export function WholesaleDesk({
  catalogVersion,
  stockVersion = 0,
  onActiveChange,
  onCatalogMutated,
}: {
  /** Bumps when products, units, prices or generics change (here or on another device). */
  catalogVersion: number;
  /** Bumps when stock moves (an invoice, a sale on the till, another device's sale). */
  stockVersion?: number;
  onActiveChange: (active: boolean) => void;
  onCatalogMutated: () => void;
}) {
  const [tab, setTab] = useState<Tab>('invoice');
  const [version, setVersion] = useState(0);
  const [settings, setSettings] = useState<AppSettings>(cloneDefaultSettings());
  const [products, setProducts] = useState<WsProduct[]>([]);
  const [customers, setCustomers] = useState<WsCustomer[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Reads run one after another, so an older one never overwrites a newer one.
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const productsRef = useRef<WsProduct[] | null>(null);
  const run = useCallback((work: () => Promise<void>) => {
    const next = chain.current.then(work).catch((err: unknown) => {
      setLoadError(err instanceof Error ? err.message : String(err));
    });
    chain.current = next;
    return next;
  }, []);

  /** Settings and customer accounts (cheap): after anything done on this desk. */
  const loadAccounts = useCallback(async () => {
    const { db } = await getAppLedger();
    const [s, c] = await Promise.all([loadSettings(db), loadCustomers()]);
    setSettings(s);
    setCustomers(c);
  }, []);

  // Products, units and prices: on opening, and when the catalogue was edited. Debounced, because
  // another device's changes arrive a page at a time (review R4-P5).
  const loaded = useRef(false);
  useEffect(() => {
    const load = () =>
      void run(async () => {
        const [p] = await Promise.all([
          loadWholesaleCatalogue(toKampalaIsoDate(Date.now())),
          loadAccounts(),
        ]);
        productsRef.current = p;
        setProducts(p);
        setLoadError(null);
      });
    if (!loaded.current) {
      loaded.current = true;
      load();
      return;
    }
    const t = setTimeout(load, RELOAD_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [run, loadAccounts, catalogVersion]);

  // Stock moved, here or on another device: only the stocked batches are read again, not 20,000
  // products and their units. The accounts too (cheap): another device's change can be a customer,
  // a credit limit, a payment or a setting, which bumps only this version (review of #185).
  const stockSeen = useRef(stockVersion);
  useEffect(() => {
    if (stockSeen.current === stockVersion) return;
    stockSeen.current = stockVersion;
    const t = setTimeout(
      () =>
        void run(async () => {
          await loadAccounts();
          if (!productsRef.current) return;
          const p = await reloadWholesaleStock(productsRef.current, toKampalaIsoDate(Date.now()));
          productsRef.current = p;
          setProducts(p);
        }),
      RELOAD_DEBOUNCE_MS,
    );
    return () => clearTimeout(t);
  }, [run, loadAccounts, stockVersion]);

  // Something was done on this desk (an invoice, a payment, a return, a customer, a price list,
  // settings): its accounts are read again now; its stock follows `stockVersion`, which the app bumps.
  useEffect(() => {
    if (version > 0) void run(loadAccounts);
  }, [run, loadAccounts, version]);

  const changed = useCallback(() => {
    setVersion((v) => v + 1);
    onCatalogMutated();
  }, [onCatalogMutated]);

  return (
    <section
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
      data-testid="wholesale-desk"
    >
      <div className="mb-4 flex items-start justify-between">
        <div>
          <div className="flex items-center gap-1">
            <h2 className="text-lg font-semibold">Wholesale Desk</h2>
            <InfoTip>
              B2B invoicing with batch &amp; expiry on every line · same stock pool as the retail
              POS
            </InfoTip>
          </div>
        </div>
      </div>
      <nav className="mb-4 flex flex-wrap gap-1 border-b border-slate-200 pb-2 text-sm">
        {TABS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            data-testid={`ws-tab-${id}`}
            onClick={() => setTab(id)}
            className={`rounded-md px-3 py-1.5 ${tab === id ? 'bg-slate-800 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
          >
            {label}
          </button>
        ))}
      </nav>
      {loadError && (
        <div
          role="alert"
          className="mb-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
        >
          {loadError}
        </div>
      )}
      {tab === 'invoice' && (
        <InvoiceBuilder
          settings={settings}
          products={products}
          customers={customers}
          onLedgerChanged={changed}
          onActiveChange={onActiveChange}
        />
      )}
      {tab === 'customers' && <CustomersPanel customers={customers} onLedgerChanged={changed} />}
      {tab === 'receivables' && (
        <ReceivablesPanel customers={customers} version={version} onLedgerChanged={changed} />
      )}
      {tab === 'returns' && (
        <ReturnsPanel customers={customers} version={version} onLedgerChanged={changed} />
      )}
      {tab === 'pricelists' && <PriceListsPanel products={products} onLedgerChanged={changed} />}
      {tab === 'settings' && (
        <OwnerConfirm permission="settings.manage" what="wholesale settings">
          <SettingsPanel settings={settings} onLedgerChanged={changed} />
        </OwnerConfirm>
      )}
    </section>
  );
}
