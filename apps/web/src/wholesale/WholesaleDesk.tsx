import { loadSettings, toKampalaIsoDate, cloneDefaultSettings, type AppSettings } from '@dawa/core';
import { useCallback, useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { CustomersPanel } from './CustomersPanel.js';
import { loadCustomers, loadWholesaleCatalogue, type WsCustomer, type WsProduct } from './data.js';
import { InvoiceBuilder } from './InvoiceBuilder.js';
import { PriceListsPanel } from './PriceListsPanel.js';
import { ReceivablesPanel } from './ReceivablesPanel.js';
import { ReturnsPanel } from './ReturnsPanel.js';
import { SettingsPanel } from './SettingsPanel.js';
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

/** Wholesale desk: B2B invoices, accounts, receivables, returns, price lists and settings. */
export function WholesaleDesk({
  catalogVersion,
  onActiveChange,
  onCatalogMutated,
}: {
  catalogVersion: number;
  onActiveChange: (active: boolean) => void;
  onCatalogMutated: () => void;
}) {
  const [tab, setTab] = useState<Tab>('invoice');
  const [version, setVersion] = useState(0);
  const [settings, setSettings] = useState<AppSettings>(cloneDefaultSettings());
  const [products, setProducts] = useState<WsProduct[]>([]);
  const [customers, setCustomers] = useState<WsCustomer[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const { db } = await getAppLedger();
      const [s, p, c] = await Promise.all([
        loadSettings(db),
        loadWholesaleCatalogue(toKampalaIsoDate(Date.now())),
        loadCustomers(),
      ]);
      setSettings(s);
      setProducts(p);
      setCustomers(c);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, catalogVersion, version]);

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
      {tab === 'settings' && <SettingsPanel settings={settings} onLedgerChanged={changed} />}
    </section>
  );
}
