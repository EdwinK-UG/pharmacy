import { formatUgx, ugx } from '@dawa/core';
import { hasRetailPos, hasWholesaleDesk } from '@dawa/licensing';
import { lazy, Suspense, useState } from 'react';
import { useServiceWorker } from './pwa.js';
import { getActiveTenantIdentity } from './tenant.js';

const SpikeHarness = __DAWA_ENABLE_SPIKES__
  ? lazy(() => import('virtual:dawa-spike-harness'))
  : null;

type DeskMode = 'retail_pos' | 'wholesale_desk';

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

  // No active cart/sale yet in M01/M02; M05 wires live cart-in-progress state here.
  const isIdle = true;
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
      </main>
      {showSpikeHarness && SpikeHarness && (
        <Suspense fallback={null}>
          <SpikeHarness />
        </Suspense>
      )}
    </div>
  );
}
