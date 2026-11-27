import {
  formatUgx,
  quickAddProduct,
  SEED_GENERICS,
  ugx,
  type QuickAddProductInput,
} from '@dawa/core';
import { hasRetailPos, hasWholesaleDesk } from '@dawa/licensing';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { QuickAddProductModal } from './components/QuickAddProductModal.js';
import { getAppLedger } from './db/client.js';
import { useServiceWorker } from './pwa.js';
import { getActiveTenantIdentity } from './tenant.js';

const SpikeHarness = __DAWA_ENABLE_SPIKES__
  ? lazy(() => import('virtual:dawa-spike-harness'))
  : null;

type DeskMode = 'retail_pos' | 'wholesale_desk';

interface CataloguePreviewItem {
  id: string;
  brandName: string;
  genericName: string | null;
  strengthLabel: string;
  dosageForm: string;
  regClass: string;
  packPriceUgx: number;
  barcode: string | null;
}

export function App() {
  const brand = __DAWA_BRAND__;
  const tenant = getActiveTenantIdentity();
  const retailEnabled = hasRetailPos(brand.licenceProfile);
  const wholesaleEnabled = hasWholesaleDesk(brand.licenceProfile);
  const showSpikeHarness =
    SpikeHarness !== null &&
    typeof window !== 'undefined' &&
    window.location.search.includes('spike=1');

  const [desk, setDesk] = useState<DeskMode>(() => {
    if (brand.homeScreen === 'wholesale_desk' && wholesaleEnabled) {
      return 'wholesale_desk';
    }
    return retailEnabled ? 'retail_pos' : 'wholesale_desk';
  });
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [catalogueItems, setCatalogueItems] = useState<CataloguePreviewItem[]>([]);
  const [ledgerError, setLedgerError] = useState<string | null>(null);

  const refreshCatalogue = useCallback(async () => {
    if (showSpikeHarness) return;
    try {
      const { db } = await getAppLedger();
      const products = await db
        .selectFrom('products')
        .selectAll()
        .where('active', '=', 1)
        .orderBy('brand_name', 'asc')
        .limit(50)
        .execute();
      const units = await db.selectFrom('product_units').selectAll().execute();
      const barcodes = await db.selectFrom('product_barcodes').selectAll().execute();
      const generics = await db.selectFrom('generics').selectAll().execute();

      const genericById = new Map(generics.map((g) => [g.id, g.inn_name]));
      const items: CataloguePreviewItem[] = products.map((p) => {
        const pUnits = units
          .filter((u) => u.product_id === p.id)
          .sort((a, b) => b.base_qty - a.base_qty);
        const primaryUnit = pUnits[0];
        const bc = barcodes.find((b) => b.product_id === p.id);
        return {
          id: p.id,
          brandName: p.brand_name,
          genericName: p.generic_id ? (genericById.get(p.generic_id) ?? null) : null,
          strengthLabel: p.strength_value
            ? `${p.strength_value} ${p.strength_unit ?? ''}`.trim()
            : '',
          dosageForm: p.dosage_form ?? 'tablet',
          regClass: p.reg_class,
          packPriceUgx: primaryUnit?.sell_price ?? 0,
          barcode: bc?.code ?? primaryUnit?.barcode ?? null,
        };
      });
      setCatalogueItems(items);
      setLedgerError(null);
    } catch (err) {
      setLedgerError(err instanceof Error ? err.message : String(err));
    }
  }, [showSpikeHarness]);

  useEffect(() => {
    void refreshCatalogue();
  }, [refreshCatalogue]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setQuickAddOpen(true);
      } else if (e.key === 'Escape') {
        setQuickAddOpen(false);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  async function handleQuickAddSave(input: QuickAddProductInput) {
    try {
      const { bus, deviceId } = await getAppLedger();
      await quickAddProduct(bus, input, {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: 'usr-counter',
      });
      await refreshCatalogue();
    } catch (err) {
      setLedgerError(err instanceof Error ? err.message : String(err));
    }
  }

  // No active cart/sale yet in M01–M04; M05 wires live cart-in-progress state here.
  const isIdle = !quickAddOpen;
  const { offlineReady, updateAvailable, applyUpdateIfIdle } = useServiceWorker(isIdle);

  return (
    <div
      className="min-h-screen flex flex-col bg-slate-50 text-slate-900"
      style={{ '--brand-primary': brand.themeColor } as React.CSSProperties}
    >
      <header className="bg-[var(--brand-primary)] text-white px-6 py-4 flex items-center justify-between shadow-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{tenant.tradingName}</h1>
          <p className="text-xs text-teal-100">
            {tenant.legalName} &middot; {tenant.premisesLicenceNo} &middot; {tenant.address}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {offlineReady && (
            <span
              data-testid="offline-badge"
              className="rounded-full bg-teal-900/50 px-3 py-1 text-xs font-medium"
            >
              Offline-First Ready
            </span>
          )}
          {updateAvailable && isIdle && (
            <button
              type="button"
              onClick={applyUpdateIfIdle}
              className="rounded-full bg-amber-400 text-slate-950 px-3 py-1 text-xs font-semibold"
            >
              Update Ready (Idle)
            </button>
          )}
          {retailEnabled && wholesaleEnabled && (
            <div className="flex rounded-lg bg-teal-900/40 p-1 text-sm">
              <button
                type="button"
                onClick={() => setDesk('retail_pos')}
                className={`px-3 py-1 rounded-md font-medium transition ${
                  desk === 'retail_pos' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
                }`}
              >
                Retail POS
              </button>
              <button
                type="button"
                onClick={() => setDesk('wholesale_desk')}
                className={`px-3 py-1 rounded-md font-medium transition ${
                  desk === 'wholesale_desk' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
                }`}
              >
                Wholesale Desk
              </button>
            </div>
          )}
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto p-6 space-y-6">
        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold">
                {desk === 'retail_pos' ? 'Retail Counter POS' : 'Wholesale Desk'}
              </h2>
              <p className="text-sm text-slate-600 mt-1">
                {desk === 'retail_pos'
                  ? 'Single shared stock pool · Keyboard & scanner first · FEFO batch selection'
                  : 'B2B invoicing with batch & expiry per line · Owner opt-in compliance checks'}
              </p>
            </div>
            <div className="text-right">
              <div className="text-xs uppercase tracking-wider text-slate-500">Cart Total</div>
              <div data-testid="cart-total" className="text-2xl font-bold font-mono">
                {formatUgx(ugx(0))}
              </div>
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold">Catalogue &amp; Seed Data</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {SEED_GENERICS.length} WHO INN generics seeded &middot; Integer UGX pricing
              </p>
            </div>
            <button
              type="button"
              data-testid="quick-add-product-btn"
              onClick={() => setQuickAddOpen(true)}
              className="rounded-lg bg-[var(--brand-primary)] px-3.5 py-2 text-sm font-medium text-white hover:opacity-95"
            >
              + Quick Add Product (Alt+N)
            </button>
          </div>

          {ledgerError && (
            <div
              role="alert"
              className="mt-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700"
            >
              {ledgerError}
            </div>
          )}

          {catalogueItems.length > 0 && (
            <ul data-testid="catalogue-list" className="mt-4 divide-y divide-slate-100 text-sm">
              {catalogueItems.map((item) => (
                <li key={item.id} className="py-2.5 flex items-center justify-between">
                  <div>
                    <span className="font-medium text-slate-900">{item.brandName}</span>
                    {item.strengthLabel && (
                      <span className="ml-2 text-slate-600">{item.strengthLabel}</span>
                    )}
                    <span className="ml-2 text-xs text-slate-500">
                      {item.dosageForm}
                      {item.genericName ? ` · ${item.genericName}` : ''} · {item.regClass}
                    </span>
                  </div>
                  <div className="text-right font-mono text-slate-800">
                    {formatUgx(ugx(item.packPriceUgx))}
                    {item.barcode && (
                      <span className="ml-2 text-xs text-slate-400">{item.barcode}</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>

      <QuickAddProductModal
        open={quickAddOpen}
        onClose={() => setQuickAddOpen(false)}
        onSave={(input) => {
          void handleQuickAddSave(input);
        }}
      />

      {showSpikeHarness && SpikeHarness && (
        <Suspense fallback={null}>
          <SpikeHarness />
        </Suspense>
      )}
    </div>
  );
}
