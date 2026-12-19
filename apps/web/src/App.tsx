import { PoweredBy } from './components/PoweredBy.js';
import {
  addMonthsIso,
  generateDemoCatalogueAndSales,
  mayChangeSetClass,
  NO_EXPIRY_DATE,
  quickAddProduct,
  searchPatients,
  ROLE_LABELS,
  dropCheckpoint,
  takeCheckpoint,
  toKampalaIsoDate,
  verifyLedgerIntegrity,
  type ExpiryBannerTier,
  type QuickAddProductInput,
} from '@dawa/core';
import { hasRetailPos, hasWholesaleDesk } from '@dawa/licensing';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ScreenBoundary } from './components/ScreenBoundary.js';
import type { QuickAddPrefill } from './components/QuickAddProductModal.js';
import { savedFromQuickAdd, type QuickAddSaved } from './receiving/quick-add-prefill.js';
import { TestBuildBanner } from './components/TestBuildBanner.js';
import { DemoBootstrap } from './demo/DemoBootstrap.js';
import { getPosCatalogue } from './pos/catalogue-app.js';
import { BackgroundServices } from './background/BackgroundServices.js';
import { useBackground } from './background/context.js';
import { BackupChip } from './backup/BackupChip.js';
import { currentContentDigest } from './backup/actions.js';
import { AuthProvider } from './auth/AuthProvider.js';
import { useAuth } from './auth/context.js';
import { DutyControl } from './auth/DutyControl.js';
import { OwnerConfirm } from './auth/OwnerConfirm.js';
import { actorId, actorIdOr } from './auth/session.js';
import { addUserHere } from './auth/device-pins.js';
import { getAppLedger } from './db/client.js';
import { RetailPos } from './pos/RetailPos.js';
import { remoteCatalogueEffect } from './pos/remote-change.js';
import { isTauriRuntime, useServiceWorker } from './pwa.js';
import { prefetchQuickAddSoon, prefetchScreensLater } from './screens-prefetch.js';
import { BrandMark } from './brand/BrandMark.js';
import { AppearanceMenu } from './ui/AppearanceMenu.js';
import { PhoneLinkWatcher } from './phone-link/PhoneLinkWatcher.js';
import { Button, GlassPanel, ToastProvider, type NavItem } from './ui/components.js';
import { Icon } from './ui/Icon.js';
import { BottomBar, Sidebar, StatusDot } from './ui/Shell.js';
import { useMedia } from './ui/use-media.js';
import { LayerContext } from './ui/layer-context.js';

// Start-up (PERF1): only the Sell screen is in the first download. Every other screen, and the Add
// product form, loads the first time it is opened (a few milliseconds from the local cache), so the
// sign-in screen does not wait for code nobody is using yet. `prefetchScreens` warms them later.
const AlertsView = lazy(() =>
  import('./alerts/AlertsView.js').then((m) => ({ default: m.AlertsView })),
);
const AuditView = lazy(() => import('./auth/AuditView.js').then((m) => ({ default: m.AuditView })));
const DevicesView = lazy(() =>
  import('./sync/DevicesView.js').then((m) => ({ default: m.DevicesView })),
);
const BackupView = lazy(() =>
  import('./backup/BackupView.js').then((m) => ({ default: m.BackupView })),
);
const DashboardView = lazy(() =>
  import('./dashboard/DashboardView.js').then((m) => ({ default: m.DashboardView })),
);
const PatientsView = lazy(() =>
  import('./patients/PatientsView.js').then((m) => ({ default: m.PatientsView })),
);
const UsersView = lazy(() => import('./auth/UsersView.js').then((m) => ({ default: m.UsersView })));
const ReceivingView = lazy(() =>
  import('./receiving/ReceivingView.js').then((m) => ({ default: m.ReceivingView })),
);
const ReportsView = lazy(() =>
  import('./reports/ReportsView.js').then((m) => ({ default: m.ReportsView })),
);
const ProductsView = lazy(() =>
  import('./products/ProductsView.js').then((m) => ({ default: m.ProductsView })),
);
const LicencePanel = lazy(() =>
  import('./licence/LicencePanel.js').then((m) => ({ default: m.LicencePanel })),
);
const WholesaleDesk = lazy(() =>
  import('./wholesale/WholesaleDesk.js').then((m) => ({ default: m.WholesaleDesk })),
);
const QuickAddProductModal = lazy(() =>
  import('./components/QuickAddProductModal.js').then((m) => ({ default: m.QuickAddProductModal })),
);
// Test builds only: a production bundle must not contain this module at all (`pnpm check:dist`), so
// it is not even declared there.
const SampleDataPanel = __DAWA_TEST_MODE__
  ? lazy(() =>
      import('./components/SampleDataPanel.js').then((m) => ({ default: m.SampleDataPanel })),
    )
  : null;

// The opening stock count is used for a few days at onboarding: it loads when first opened.
const OpeningCountView = lazy(() =>
  import('./stock/OpeningCountView.js').then((m) => ({ default: m.OpeningCountView })),
);

// Experimental guided sale (docs/design/guided-sale/PLAN.md): owner screen, loaded on demand.
const GuidedSaleView = lazy(() =>
  import('./guided-sale/GuidedSaleView.js').then((m) => ({ default: m.GuidedSaleView })),
);
// Experimental voice sale (docs/design/voice-sale/PLAN.md): owner screen, loaded on demand.
const VoiceSaleView = lazy(() =>
  import('./voice-sale/VoiceSaleView.js').then((m) => ({ default: m.VoiceSaleView })),
);
const Gallery = __DAWA_ENABLE_SPIKES__ ? lazy(() => import('./ui/Gallery.js')) : null;
import { useOnline } from './ui/use-online.js';
import { LicenceBanner } from './licence/LicenceBanner.js';
import { ExpiryBanner } from './expiry/ExpiryBanner.js';
import { useExpiryBanner } from './expiry/useExpiryBanner.js';
import { LicenceGate } from './licence/LicenceGate.js';
import { silentUpdateCheck, useAvailableVersion } from './updates/notice.js';
import { useLicence } from './licence/context.js';
import { LicenceProvider } from './licence/LicenceProvider.js';
import { useTenantIdentity } from './tenant.js';
import { RemovedGate } from './sync/RemovedGate.js';
import { CloudWipeBanner } from './sync/CloudWipeBanner.js';
import { ShortPinBanner } from './auth/ShortPinBanner.js';
import { StaleVersionBanner } from './StaleVersionBanner.js';
import { markUnsavedWork } from './stale-version.js';
import { KeyRestoredBanner } from './sync/KeyRestoredBanner.js';
import { RemovalRequestBanner } from './sync/RemovalRequestBanner.js';
import { SyncProvider } from './sync/SyncProvider.js';
import { SyncChip } from './sync/SyncChip.js';
import { refreshContested } from './sync/contested.js';
import { setDeskActive } from './sync/activity.js';
import { getSyncService, onRemoteChanges } from './sync/service.js';
import { getLanService } from './sync/lan/lan-service.js';
import {
  browserWhisperOn,
  guidedSaleExperimentOn,
  voiceSaleExperimentOn,
} from './guided-sale/flag.js';

const SpikeHarness = __DAWA_ENABLE_SPIKES__
  ? lazy(() => import('virtual:dawa-spike-harness'))
  : null;

type DeskMode =
  | 'retail_pos'
  | 'products'
  | 'patients'
  | 'opening_count'
  | 'receiving'
  | 'wholesale_desk'
  | 'alerts'
  | 'users'
  | 'audit'
  | 'dashboard'
  | 'reports'
  | 'licence'
  | 'backup'
  | 'devices'
  | 'guided_sale'
  | 'voice_sale';

/**
 * The spike harness (E2E builds only) is a standalone page. Everything else sits behind sign-in:
 * the owner is created on first run, then each person picks their name and enters a PIN.
 */
/** A stocked product the performance run scans and searches for (M14). */
interface SeedProbe {
  name: string;
  barcode: string;
}

export function App() {
  const spike =
    __DAWA_ENABLE_SPIKES__ &&
    SpikeHarness !== null &&
    typeof window !== 'undefined' &&
    window.location.search.includes('spike=1');
  if (spike && SpikeHarness) {
    return (
      <Suspense fallback={null}>
        <SpikeHarness />
      </Suspense>
    );
  }
  if (
    __DAWA_ENABLE_SPIKES__ &&
    Gallery !== null &&
    typeof window !== 'undefined' &&
    window.location.search.includes('ds=1')
  ) {
    return (
      <ToastProvider>
        <Suspense fallback={null}>
          <Gallery />
        </Suspense>
      </ToastProvider>
    );
  }
  return (
    <ToastProvider>
      {__DAWA_TEST_MODE__ && <TestBuildBanner />}
      <LicenceProvider>
        <LicenceGate>
          <RemovedGate>
            <SyncProvider>
              <BackgroundServices>
                <AuthProvider>
                  <AppShell />
                </AuthProvider>
              </BackgroundServices>
            </SyncProvider>
          </RemovedGate>
        </LicenceGate>
      </LicenceProvider>
    </ToastProvider>
  );
}

/** The licence pill in the header: one word, a colour, and the licence screen one click away. */
function licenceTone_(state: string | undefined): {
  tone: 'ok' | 'low' | 'expired' | 'neutral';
  label: string;
} {
  switch (state) {
    case 'active':
      return { tone: 'ok', label: 'Licensed' };
    case 'grace':
      return { tone: 'low', label: 'Grace period' };
    case 'maintenance_lapsed':
      return { tone: 'neutral', label: 'Updates ended' };
    case 'read_only':
      return { tone: 'expired', label: 'Read-only' };
    case undefined:
      return { tone: 'neutral', label: 'Checking licence' };
    default:
      return { tone: 'expired', label: 'Licence problem' };
  }
}

function AppShell() {
  const auth = useAuth();
  const brand = __DAWA_BRAND__;
  const tenant = useTenantIdentity();
  const licence = useLicence();
  // The licensed profile decides which counters exist. Until a licence is verified both show,
  // and the core refuses sales anyway.
  const profile = licence.status?.profile ?? 'wholesale_and_retail';
  const retailEnabled = hasRetailPos(profile);
  const wholesaleEnabled = hasWholesaleDesk(profile);
  const showSpikeHarness = false;
  // In-app updates (desktop app, whoever may run backups: the owner by default): one quiet check a little while after
  // sign-in, behind the first screen. It never blocks selling and stays silent when offline.
  const appUpdateVersion = useAvailableVersion();
  const canCheckUpdates = isTauriRuntime() && auth.can('backup.manage');
  useEffect(() => {
    if (!canCheckUpdates) return;
    const t = window.setTimeout(() => void silentUpdateCheck(), 20_000);
    return () => window.clearTimeout(t);
  }, [canCheckUpdates]);

  const [guidedSaleExperiment] = useState(guidedSaleExperimentOn);
  const [voiceSaleExperiment] = useState(voiceSaleExperimentOn);
  const [desk, setDesk] = useState<DeskMode>(() => {
    if (brand.homeScreen === 'wholesale_desk' && wholesaleEnabled) {
      return 'wholesale_desk';
    }
    return retailEnabled ? 'retail_pos' : 'wholesale_desk';
  });
  // Warm the other screens a few seconds after start, when the till is idle (PERF1).
  useEffect(() => {
    const stopQuickAdd = prefetchQuickAddSoon();
    const stopRest = prefetchScreensLater();
    return () => {
      stopQuickAdd();
      stopRest();
    };
  }, []);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const quickAddOpenRef = useRef(false);
  useEffect(() => {
    quickAddOpenRef.current = quickAddOpen;
  }, [quickAddOpen]);
  // Quick Add can be opened from a place that knows more than the form (Receive: an invoice line).
  // That place passes starting values and a callback for the saved product; both last for one opening.
  const [quickAddPrefill, setQuickAddPrefill] = useState<QuickAddPrefill | undefined>(undefined);
  const [quickAddSeq, setQuickAddSeq] = useState(0);
  const quickAddOnSavedRef = useRef<((saved: QuickAddSaved) => void) | null>(null);
  const [posActive, setPosActive] = useState(false);
  // A replay of other devices' changes waits while either desk has a sale in progress (ADR-025).
  useEffect(() => setDeskActive(posActive), [posActive]);
  const [catalogVersion, setCatalogVersion] = useState(0);
  /**
   * The catalogue was edited on THIS device (a product added, a price changed, sample data): every
   * screen re-reads it, and the shared Sell catalogue store is marked stale, so the next screen that
   * opens it reads everything again whatever version it was last loaded for (review of #185).
   */
  const catalogueEditedHere = useCallback(() => {
    getPosCatalogue().markStale();
    setCatalogVersion((v) => v + 1);
  }, []);
  // Alerts and the Drive backup scheduler run above the sign-in (`BackgroundServices`), so they
  // work while the till is locked. Alerts follow stock: re-checked when the catalogue changes,
  // every ten minutes and on reconnect. `stockVersion` bumps on every stock-moving action at the
  // counter (sale, void, refund, wholesale invoice or return).
  const { alerts, stockVersion, onStockChanged, reportCatalogVersion } = useBackground();
  useEffect(() => reportCatalogVersion(catalogVersion), [catalogVersion, reportCatalogVersion]);
  // The expiry warning on every screen (EX1): read from the projections when stock or the
  // catalogue changes and when the date does, never on render.
  const expiry = useExpiryBanner(catalogVersion + stockVersion, auth.user !== null);
  // Other devices' changes arrived (ADR-025). The other screens refresh as before. The Sell screen
  // never reloads the whole catalogue mid-cart for them (review R3-M4): a stock change re-reads only
  // the products it names, and a catalogue edit is loaded once the till's cart is empty. So the
  // version the Sell screen follows leaves these remote bumps out (`remoteCatalog.bumps`).
  const [remoteCatalog, setRemoteCatalog] = useState({ bumps: 0, edits: 0 });
  /**
   * The one version every user of the shared Sell catalogue store passes it (Sell, Opening count,
   * phone count import): local edits only. Two callers counting differently would push the store's
   * "loaded for" version past what Sell asks for, and a product added here would never be loaded
   * (review of #185). Remote edits reach the store through `markRemoteEdit` instead.
   */
  const posCatalogVersion = catalogVersion - remoteCatalog.bumps;
  // Test builds: the catalogue version Sell asks for (each bump makes Sell read its whole catalogue
  // again) and whether Sell's catalogue is loaded for it, so a browser test can tell what reloads
  // it. Set before paint: current as soon as the screen is.
  useLayoutEffect(() => {
    if (!__DAWA_ENABLE_SPIKES__) return;
    const win = window as unknown as {
      __DAWA_TEST_POS_CATALOGUE__?: () => { version: number; current: boolean };
    };
    win.__DAWA_TEST_POS_CATALOGUE__ = () => ({
      version: posCatalogVersion,
      current: getPosCatalogue().isCurrent(posCatalogVersion),
    });
    return () => {
      delete win.__DAWA_TEST_POS_CATALOGUE__;
    };
  }, [posCatalogVersion]);
  const refreshAuth = auth.refresh;
  useEffect(
    () =>
      onRemoteChanges((change) => {
        if (!change || change.opTypes.includes('setting.changed'))
          void refreshAuth().catch(() => undefined);
        const effect = remoteCatalogueEffect(change);
        const pos = getPosCatalogue();
        if (effect === 'catalogue') pos.markRemoteEdit();
        // The products the ops name are read again now (stock on screen stays true while a full
        // load is owed). If the few rows cannot be read, the next scan reads everything instead.
        if (effect !== 'none' && change) {
          void pos.refreshStock(change).catch(() => pos.markStale());
        }
        setRemoteCatalog((r) => ({
          bumps: r.bumps + 1,
          edits: r.edits + (effect === 'catalogue' ? 1 : 0),
        }));
        setCatalogVersion((v) => v + 1);
        onStockChanged();
      }),
    [onStockChanged, refreshAuth],
  );
  // Something changed here: send it to the other devices soon.
  useEffect(() => {
    getSyncService()?.nudge();
    getLanService()?.nudge();
  }, [catalogVersion, stockVersion]);
  // A barcode fixed or moved on this device (or a product removed) can end a clash: the till's
  // contested list must follow at once, not only when another device sends something (#88).
  useEffect(() => {
    void refreshContested();
  }, [catalogVersion]);
  const [expiryReview, setExpiryReview] = useState<{
    tier: ExpiryBannerTier | null;
    n: number;
  } | null>(null);
  // E2E builds only: the restore test compares the database's own content digest with the one a
  // backup recorded (credentials excluded, so the two sides are comparable).
  useEffect(() => {
    if (!__DAWA_ENABLE_SPIKES__) return;
    const win = window as unknown as { __DAWA_TEST_DB_DIGEST__?: () => Promise<string> };
    win.__DAWA_TEST_DB_DIGEST__ = currentContentDigest;
    return () => {
      delete win.__DAWA_TEST_DB_DIGEST__;
    };
  }, []);

  useEffect(() => {
    if (!__DAWA_ENABLE_SPIKES__) return;
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: (opts?: {
        openShift?: boolean;
        /** Also a sold-out lot and an empty recalled lot of the paracetamol (R3-P6 tests). */
        emptyLots?: boolean;
        registered?: boolean;
      }) => Promise<void>;
      __DAWA_TEST_SEED_WHOLESALE__?: () => Promise<void>;
      __DAWA_TEST_SEED_ALERTS__?: () => Promise<void>;
      __DAWA_TEST_SEED_NOEXPIRY__?: () => Promise<void>;
      __DAWA_TEST_SEED_EXPIRY__?: (tiers?: string[]) => Promise<void>;
      __DAWA_TEST_EXPIRY_CLEAR__?: (batchId: string) => Promise<void>;
      __DAWA_TEST_SEED_USERS__?: () => Promise<void>;
      __DAWA_TEST_LEDGER_STATS__?: () => Promise<{
        sales: number;
        saleLines: number;
        ops: number;
        integrityValid: boolean;
      }>;
      __DAWA_TEST_BATCHES__?: () => Promise<
        Array<{ batchNo: string; batchAuto: boolean; qtyBase: number; expiryDate: string }>
      >;
      __DAWA_TEST_SEED_PATIENTS__?: (n: number) => Promise<void>;
      __DAWA_TEST_OWE_ERASURE__?: (patientName: string) => Promise<void>;
      __DAWA_TEST_WITHDRAW_CLOUD_CONSENT__?: (patientName: string) => Promise<void>;
      __DAWA_TEST_PATIENT_SEARCH_MS__?: (queries: string[]) => Promise<number[]>;
      __DAWA_TEST_SYNC_REPLAY__?: () => Promise<{
        ops: number;
        ms: number;
        fullMs: number;
        checkpointMs: number;
        editsAfter: number;
        editsOffMs: number;
        editsMs: number;
        fromCheckpointMs: number;
      }>;
      __DAWA_TEST_SALE_LATENCY__?: (n: number) => Promise<{
        sales: number;
        offP50Ms: number;
        onP50Ms: number;
        offP95Ms: number;
        onP95Ms: number;
      }>;
      __DAWA_TEST_SEED_20K__?: (o: {
        products: number;
        days: number;
        salesPerDay: number;
        /** Older deliveries per product, long sold out (years of trading; R3 T2). */
        soldOutBatches?: number;
      }) => Promise<SeedProbe[]>;
    };
    // PT1: bulk patients, and the time a patient search takes in THIS build (browser SQLite).
    win.__DAWA_TEST_SEED_PATIENTS__ = async (n) => {
      const { db } = await getAppLedger();
      const at = new Date().toISOString();
      for (let i = 0; i < n; i += 500) {
        const rows = Array.from({ length: Math.min(500, n - i) }, (_, k) => {
          const x = i + k;
          return {
            id: `pat-bulk-${String(x)}`,
            name: `Bulk Patient ${String(x)}`,
            name_search: `bulk patient ${String(x)}`,
            phone: `+2567${String(10_000_000 + x)}`,
            phone_search: `7${String(10_000_000 + x)}`,
            sex: null,
            date_of_birth: null,
            dob_approximate: 0,
            address: null,
            allergies_text: null,
            allergy_classes: '[]',
            chronic_conditions: null,
            notes: null,
            consent_records: 0,
            consent_records_at: null,
            consent_records_by: null,
            consent_contact: 0,
            consent_contact_at: null,
            consent_contact_by: null,
            consent_cloud_reading: 0,
            consent_cloud_reading_at: null,
            consent_cloud_reading_by: null,
            active: 1,
            erased_at: null,
            created_by: null,
            created_at: at,
            last_contacted_at: null,
          };
        });
        await db.insertInto('patients').values(rows).execute();
      }
    };
    win.__DAWA_TEST_OWE_ERASURE__ = async (patientName) => {
      const { db } = await getAppLedger();
      const row = await db
        .selectFrom('patients')
        .select('id')
        .where('name', '=', patientName)
        .executeTakeFirstOrThrow();
      await db
        .insertInto('pending_erasures')
        .values({ patient_id: row.id, restore_id: 'rs-e2e' })
        .execute();
    };
    // PT1: withdraws a patient's online-reading consent, as another window or till would.
    win.__DAWA_TEST_WITHDRAW_CLOUD_CONSENT__ = async (patientName) => {
      const { db, bus, deviceId } = await getAppLedger();
      const row = await db
        .selectFrom('patients')
        .select('id')
        .where('name', '=', patientName)
        .executeTakeFirstOrThrow();
      await bus.dispatch(
        {
          type: 'patient.consent_recorded',
          payload: {
            patientId: row.id,
            kind: 'cloud_reading',
            granted: false,
            how: 'on_screen',
            recordedAt: new Date().toISOString(),
          },
        },
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId,
          actorUserId: actorIdOr('usr-e2e-seed'),
        },
      );
    };
    win.__DAWA_TEST_PATIENT_SEARCH_MS__ = async (queries) => {
      const { db } = await getAppLedger();
      const out: number[] = [];
      for (const q of queries) {
        const t0 = performance.now();
        await searchPatients(db, actorIdOr('usr-e2e-seed'), q, { limit: 50 });
        out.push(performance.now() - t0);
      }
      return out;
    };
    win.__DAWA_TEST_SEED_POS__ = async (opts) => {
      const { bus, deviceId } = await getAppLedger();
      const baseNow = Date.now();
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorIdOr('usr-e2e-seed'),
      };
      const items = [
        {
          productId: 'prod-e2e-pcm',
          brandName: 'Panadol',
          genericId: 'gen-paracetamol',
          strengthValue: '500',
          strengthUnit: 'mg',
          dosageForm: 'tablet',
          barcode: '6161100123456',
          price: 2500,
          batchNo: 'PCM-2028',
        },
        {
          productId: 'prod-e2e-amox',
          brandName: 'Amoxyl',
          genericId: 'gen-amoxicillin',
          strengthValue: '500',
          strengthUnit: 'mg',
          dosageForm: 'capsule',
          barcode: '6161100123463',
          price: 8500,
          batchNo: 'AMX-2028',
        },
        {
          productId: 'prod-e2e-coartem',
          brandName: 'Coartem',
          genericId: 'gen-artemether-lumefantrine',
          strengthValue: '20/120',
          strengthUnit: 'mg',
          dosageForm: 'tablet',
          barcode: '6161100123470',
          price: 15000,
          batchNo: 'CRT-2028',
        },
      ];
      let offset = 0;
      for (const it of items) {
        await quickAddProduct(
          bus,
          {
            productId: it.productId,
            ndaRegNo: opts?.registered ? 'TEST-' + it.productId : null,
            brandName: it.brandName,
            genericId: it.genericId,
            strengthValue: it.strengthValue,
            strengthUnit: it.strengthUnit,
            dosageForm: it.dosageForm,
            regClass: 'OTC',
            units: [
              { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
              {
                level: 'strip',
                name: 'Strip (10)',
                baseQty: 10,
                sellPriceUgx: it.price,
                barcode: it.barcode,
                splittable: true,
              },
            ],
            barcodes: [{ code: it.barcode, symbology: 'EAN13', unitLevel: 'strip' }],
          },
          { ...ctx, nowMs: baseNow + offset },
        );
        offset += 10;
        await bus.dispatch(
          {
            type: 'batch.received',
            payload: {
              batchId: `batch-${it.productId}`,
              productId: it.productId,
              batchNo: it.batchNo,
              expiryDate: '2028-12-31',
              gtin: `0${it.barcode}`,
              costPerBaseUnit: 100,
              receivedAt: new Date(baseNow).toISOString(),
              qtyBase: 200,
              movementId: `mov-rcv-${it.productId}`,
            },
          },
          { ...ctx, nowMs: baseNow + offset },
        );
        offset += 10;
      }
      // Older lots of the paracetamol that hold no stock: one sold out, one recalled after it sold
      // out. The till does not load them; a scan of their lot is looked up on demand (R3-P6).
      if (opts?.emptyLots) {
        for (const lot of [
          { id: 'batch-e2e-pcm-old', no: 'PCM-OLD', qty: 30, recalled: false },
          { id: 'batch-e2e-pcm-rcl', no: 'PCM-RCL', qty: 20, recalled: true },
        ]) {
          await bus.dispatch(
            {
              type: 'batch.received',
              payload: {
                batchId: lot.id,
                productId: 'prod-e2e-pcm',
                batchNo: lot.no,
                expiryDate: '2028-06-30',
                gtin: '06161100123456',
                costPerBaseUnit: 100,
                receivedAt: new Date(baseNow).toISOString(),
                qtyBase: lot.qty,
                movementId: `mov-rcv-${lot.id}`,
              },
            },
            { ...ctx, nowMs: baseNow + offset },
          );
          offset += 10;
          await bus.dispatch(
            {
              type: 'stock.moved',
              payload: {
                movementId: `mov-out-${lot.id}`,
                batchId: lot.id,
                productId: 'prod-e2e-pcm',
                qtyBase: -lot.qty,
                movementType: 'adjust',
                reason: 'Sold out (test)',
              },
            },
            { ...ctx, nowMs: baseNow + offset },
          );
          offset += 10;
          if (lot.recalled) {
            await bus.dispatch(
              {
                type: 'batch.status_changed',
                payload: { batchId: lot.id, status: 'recalled', reason: 'Test recall' },
              },
              { ...ctx, nowMs: baseNow + offset },
            );
            offset += 10;
          }
        }
      }
      // A sale needs an open shift on this till (final review A, item 6): the seeded till has one
      // unless a test asks for a till with none (`{ openShift: false }`).
      if (opts?.openShift !== false)
        await bus.dispatch(
          {
            type: 'shift.opened',
            payload: {
              shiftId: 'shift-e2e-seed',
              userId: ctx.actorUserId,
              openingFloatUgx: 0,
              openedAt: new Date(baseNow).toISOString(),
            },
          },
          { ...ctx, nowMs: baseNow + offset },
        );
      catalogueEditedHere();
    };
    // E2E only: a Class B product with a long-dated and a short-dated batch (wholesale guards).
    win.__DAWA_TEST_SEED_WHOLESALE__ = async () => {
      const { bus, deviceId } = await getAppLedger();
      const baseNow = Date.now();
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorIdOr('usr-e2e-seed'),
      };
      await quickAddProduct(
        bus,
        {
          productId: 'prod-e2e-amoxforte',
          brandName: 'Amoxyl Forte',
          genericId: 'gen-amoxicillin',
          strengthValue: '875',
          strengthUnit: 'mg',
          dosageForm: 'tablet',
          regClass: 'ClassB',
          units: [
            { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 500, splittable: true },
            {
              level: 'box',
              name: 'Box (100)',
              baseQty: 100,
              sellPriceUgx: 40000,
              splittable: true,
            },
          ],
        },
        { ...ctx, nowMs: baseNow },
      );
      const shortExpiry = addMonthsIso(toKampalaIsoDate(baseNow), 3);
      for (const [i, b] of [
        { id: 'batch-e2e-amoxforte-long', no: 'AMF-LONG', expiry: '2028-12-31', qty: 300 },
        { id: 'batch-e2e-amoxforte-short', no: 'AMF-SHORT', expiry: shortExpiry, qty: 300 },
      ].entries()) {
        await bus.dispatch(
          {
            type: 'batch.received',
            payload: {
              batchId: b.id,
              productId: 'prod-e2e-amoxforte',
              batchNo: b.no,
              expiryDate: b.expiry,
              costPerBaseUnit: 200,
              receivedAt: new Date(baseNow).toISOString(),
              qtyBase: b.qty,
              movementId: `mov-rcv-${b.id}`,
            },
          },
          { ...ctx, nowMs: baseNow + 10 * (i + 1) },
        );
      }
      catalogueEditedHere();
    };
    // E2E only: a batch 20 days from expiry (critical under the built-in 6/3/1-month rule) and a
    // product whose stock sits below a 5-box minimum rule the test sets through the UI.
    // E2E only: a cashier, pharmacist, stock clerk and dispenser with known PINs (4321, 246813, 1357, 8642),
    // created by the signed-in owner with the cheap test hash cost.
    win.__DAWA_TEST_SEED_USERS__ = async () => {
      const { deviceId } = await getAppLedger();
      const people = [
        { name: 'Cara Cashier', role: 'cashier', pin: '4321', password: null, initials: 'CC' },
        {
          name: 'Pam Pharmacist',
          role: 'pharmacist',
          pin: '246813',
          password: 'pharmacist-pass',
          initials: 'PP',
        },
        { name: 'Sam Stock', role: 'stock_clerk', pin: '1357', password: null, initials: 'SS' },
        { name: 'Dina Dispenser', role: 'dispenser', pin: '8642', password: null, initials: 'DD' },
      ] as const;
      for (const [i, p] of people.entries()) {
        await addUserHere(
          {
            userId: `usr-e2e-${String(i)}`,
            displayName: p.name,
            role: p.role,
            initials: p.initials,
            pin: p.pin,
            password: p.password,
            createdAt: new Date().toISOString(),
          },
          { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() },
        );
      }
      await auth.refresh();
    };
    // Performance CI (M14): fills the app's own ledger with the §4.1 reference pharmacy (20,000
    // products with stock; optionally sales history) through the same projections the app uses, then
    // hands back a few stocked products with barcodes for the measurements to scan and search for.
    // Performance CI (SY4): one deferred sync replay of the whole ledger, as a late op from another
    // device triggers it (ADR-025 §Consequences), timed in this browser.
    // SY4 review SHOULD 4: the sale path's cost of the checkpoint journal, in THIS build's browser
    // SQLite. `n` 3-line cash sales in alternating blocks with the journal off and on (the open
    // shift and the owner are the ones the test set up); dispatch time only.
    win.__DAWA_TEST_SALE_LATENCY__ = async (n) => {
      const { db, bus, deviceId } = await getAppLedger();
      const shift = await db
        .selectFrom('shifts')
        .select(['id', 'user_id'])
        .where('status', '=', 'open')
        .executeTakeFirstOrThrow();
      // The three largest stocks of products not expired, each sold in its smallest unit.
      const today = new Date().toISOString().slice(0, 10);
      const stocks = await db
        .selectFrom('stock_levels as s')
        .innerJoin('batches as b', 'b.id', 's.batch_id')
        .select(['s.product_id', 's.batch_id', 's.qty_base', 'b.cost_per_base_unit'])
        .where('b.status', '=', 'available')
        .where('b.expiry_date', '>', today)
        .orderBy('s.qty_base', 'desc')
        .limit(50)
        .execute();
      const lines: Array<{
        product_id: string;
        batch_id: string;
        level: string;
        base_qty: number;
        sell_price: number;
        cost_per_base_unit: number;
      }> = [];
      for (const st of stocks) {
        if (lines.length === 3) break;
        if (lines.some((l) => l.product_id === st.product_id)) continue;
        const unit = await db
          .selectFrom('product_units')
          .select(['level', 'base_qty', 'sell_price'])
          .where('product_id', '=', st.product_id)
          .orderBy('base_qty', 'asc')
          .executeTakeFirst();
        if (unit && st.qty_base >= unit.base_qty * (n + 10)) lines.push({ ...st, ...unit });
      }
      if (lines.length < 3) throw new Error('not enough stock for the sale-latency probe');
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: shift.user_id,
      };
      let k = 0;
      const sale = async (): Promise<number> => {
        k += 1;
        const id = `perf-${String(Date.now())}-${String(k)}`;
        const total = lines.reduce((sum, l) => sum + l.sell_price, 0);
        const t = performance.now();
        await bus.dispatch(
          {
            type: 'sale.completed',
            payload: {
              saleId: `s-${id}`,
              number: `PERF-${id}`,
              channel: 'retail',
              cashierId: shift.user_id,
              shiftId: shift.id,
              subtotalUgx: total,
              discountUgx: 0,
              taxUgx: 0,
              totalUgx: total,
              roundingUgx: 0,
              createdAt: new Date().toISOString(),
              lines: lines.map((l, i) => ({
                lineId: `sl-${id}-${String(i)}`,
                productId: l.product_id,
                batchId: l.batch_id,
                movementId: `m-${id}-${String(i)}`,
                unitLevel: l.level,
                qty: 1,
                qtyBase: l.base_qty,
                unitPriceUgx: l.sell_price,
                discountUgx: 0,
                costBaseUgx: Math.round(l.cost_per_base_unit),
              })),
              payments: [{ paymentId: `p-${id}`, method: 'cash', amountUgx: total }],
            },
          },
          ctx,
        );
        return performance.now() - t;
      };
      const off: number[] = [];
      const on: number[] = [];
      const block = Math.max(1, Math.floor(n / 10));
      for (let i = 0; i < 3; i++) await sale(); // warm up
      for (let done = 0; done < n; done += block) {
        await db.transaction().execute((trx) => dropCheckpoint(trx));
        for (let i = 0; i < block; i++) off.push(await sale());
        await takeCheckpoint(db);
        for (let i = 0; i < block; i++) on.push(await sale());
      }
      const pct = (xs: number[], q: number) => {
        const sorted = [...xs].sort((a, b) => a - b);
        return (
          Math.round(
            10 * (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0),
          ) / 10
        );
      };
      return {
        sales: off.length + on.length,
        offP50Ms: pct(off, 0.5),
        onP50Ms: pct(on, 0.5),
        offP95Ms: pct(off, 0.95),
        onP95Ms: pct(on, 0.95),
      };
    };
    win.__DAWA_TEST_SYNC_REPLAY__ = async () => {
      const { db, bus } = await getAppLedger();
      const ops = await db
        .selectFrom('ops')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .executeTakeFirstOrThrow();
      const markDue = () =>
        db
          .insertInto('sync_local')
          .values({ key: 'replay_due', value: new Date().toISOString() })
          .onConflict((oc) => oc.column('key').doNothing())
          .execute();
      // A full replay (no checkpoint), then taking a checkpoint, then a replay from it.
      await db.transaction().execute((trx) => dropCheckpoint(trx));
      await markDue();
      let t0 = performance.now();
      await bus.replayIfDue();
      const fullMs = Math.round(performance.now() - t0);
      const products = await db.selectFrom('products').select('id').limit(300).execute();
      // The edits are made as the owner: once the pharmacy has users, a made-up actor is refused.
      const owner = await db
        .selectFrom('users')
        .select('id')
        .where('role', '=', 'owner')
        .where('active', '=', 1)
        .executeTakeFirst();
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId: (await getAppLedger()).deviceId,
        actorUserId: actorIdOr(owner?.id ?? 'usr-e2e-seed'),
      };
      const edit = async (vatCode: 'A' | 'B') => {
        const t = performance.now();
        for (const p of products) {
          await bus.dispatch(
            { type: 'product.upserted', payload: { productId: p.id, fields: { vatCode } } },
            ctx,
          );
        }
        return Math.round(performance.now() - t);
      };
      // The same 300 edits with the journal off (no checkpoint) and on: what journaling costs.
      const editsOffMs = await edit('A');
      t0 = performance.now();
      await takeCheckpoint(db);
      const checkpointMs = Math.round(performance.now() - t0);
      // Work after the checkpoint (300 edits, journaled), then a replay that starts from it.
      const editsMs = await edit('B');
      await markDue();
      t0 = performance.now();
      await bus.replayIfDue();
      const fromCheckpointMs = Math.round(performance.now() - t0);
      return {
        ops: Number(ops.n),
        ms: fullMs,
        fullMs,
        checkpointMs,
        editsAfter: products.length,
        editsOffMs,
        editsMs,
        fromCheckpointMs,
      };
    };
    win.__DAWA_TEST_SEED_20K__ = async (o) => {
      const handle = await getAppLedger();
      await generateDemoCatalogueAndSales(handle.db, {
        productCount: o.products,
        daysOfSales: o.days,
        salesPerDay: o.salesPerDay,
        soldOutBatchesPerProduct: o.soldOutBatches ?? 0,
        tenantId: 'ten-local',
        branchId: 'br-main',
        // Its own device chain, as history synced from another till would be: the app's own
        // background tasks keep appending ops on THIS device while the (long) seeding runs.
        deviceId: 'dev-perf-seed',
        actorUserId: actorIdOr('usr-e2e-seed'),
      });
      catalogueEditedHere();
      // Products that can really be sold today: an available, in-date batch that covers one scan.
      const horizon = toKampalaIsoDate(Date.now() + 90 * 86_400_000);
      const rows = await handle.db
        .selectFrom('products')
        .innerJoin('product_barcodes', 'product_barcodes.product_id', 'products.id')
        .innerJoin('batches', 'batches.product_id', 'products.id')
        .innerJoin('stock_levels', 'stock_levels.batch_id', 'batches.id')
        .innerJoin('product_units', (j) =>
          j
            .onRef('product_units.product_id', '=', 'products.id')
            .onRef('product_units.level', '=', 'product_barcodes.unit_level'),
        )
        .select(['products.brand_name as name', 'product_barcodes.code as barcode'])
        // one scan of the barcode's own unit must be fully covered by this batch (no negative stock)
        .whereRef('stock_levels.qty_base', '>=', 'product_units.base_qty')
        .where('batches.status', '=', 'available')
        .where('batches.expiry_date', '>', horizon)
        .where('products.reg_class', 'in', ['OTC', 'ClassC'])
        .groupBy(['products.id', 'products.brand_name', 'product_barcodes.code'])
        .orderBy('products.id')
        .limit(40)
        .execute();
      return rows;
    };
    // Onboarding tests (P1): the batches on the system, and whether each was made up by the app.
    win.__DAWA_TEST_BATCHES__ = async () => {
      const { db } = await getAppLedger();
      const rows = await db
        .selectFrom('batches as b')
        .leftJoin('stock_levels as s', 's.batch_id', 'b.id')
        .select(['b.batch_no', 'b.batch_auto', 'b.expiry_date', 's.qty_base'])
        .orderBy('b.received_at', 'asc')
        .execute();
      return rows.map((r) => ({
        batchNo: r.batch_no,
        batchAuto: r.batch_auto === 1,
        qtyBase: r.qty_base ?? 0,
        expiryDate: r.expiry_date,
      }));
    };
    // Crash tests (M14): what is really committed, and whether the ledger still verifies.
    win.__DAWA_TEST_LEDGER_STATS__ = async () => {
      const { db } = await getAppLedger();
      const count = async (table: 'sales' | 'sale_lines' | 'ops') =>
        Number(
          (
            await db
              .selectFrom(table)
              .select((eb) => eb.fn.countAll().as('n'))
              .executeTakeFirstOrThrow()
          ).n,
        );
      const integrity = await verifyLedgerIntegrity(db);
      return {
        sales: await count('sales'),
        saleLines: await count('sale_lines'),
        ops: await count('ops'),
        integrityValid: integrity.valid,
      };
    };
    win.__DAWA_TEST_SEED_ALERTS__ = async () => {
      const { bus, deviceId } = await getAppLedger();
      const baseNow = Date.now();
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorIdOr('usr-e2e-seed'),
      };
      const expiring = new Date(baseNow + 20 * 86_400_000).toISOString().slice(0, 10);
      for (const [i, p] of [
        { id: 'prod-e2e-expiring', name: 'Zincovit', batch: 'ZNC-NEAR', qty: 300 },
        { id: 'prod-e2e-lowstock', name: 'Cetrizine', batch: 'CTZ-1', qty: 200 },
      ].entries()) {
        await quickAddProduct(
          bus,
          {
            productId: p.id,
            brandName: p.name,
            regClass: 'OTC',
            units: [
              { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
              {
                level: 'box',
                name: 'Box (100)',
                baseQty: 100,
                sellPriceUgx: 25000,
                splittable: true,
              },
            ],
          },
          { ...ctx, nowMs: baseNow + i * 40 },
        );
        await bus.dispatch(
          {
            type: 'batch.received',
            payload: {
              batchId: `batch-${p.id}`,
              productId: p.id,
              batchNo: p.batch,
              expiryDate: p.id === 'prod-e2e-expiring' ? expiring : '2030-12-31',
              costPerBaseUnit: 200,
              receivedAt: new Date(baseNow).toISOString(),
              qtyBase: p.qty,
              movementId: `mov-rcv-${p.id}`,
            },
          },
          { ...ctx, nowMs: baseNow + i * 40 + 20 },
        );
      }
      catalogueEditedHere();
    };
    // EX1: one batch per expiry-banner tier (made-up products), dated from today in Kampala.
    win.__DAWA_TEST_SEED_EXPIRY__ = async (tiers) => {
      const { bus, deviceId } = await getAppLedger();
      const baseNow = Date.now();
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorIdOr('usr-e2e-seed'),
      };
      const today = toKampalaIsoDate(baseNow);
      const offsets: Record<string, number> = { expired: -10, urgent: 10, soon: 45, watch: 75 };
      const names: Record<string, string> = {
        expired: 'Zendol Expired',
        urgent: 'Zendol Urgent',
        soon: 'Zendol Soon',
        watch: 'Zendol Watch',
      };
      let i = 0;
      for (const tier of tiers ?? ['expired', 'urgent', 'soon', 'watch']) {
        const days = offsets[tier] ?? 10;
        const expiry = new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000)
          .toISOString()
          .slice(0, 10);
        const productId = `prod-e2e-ex-${tier}`;
        await quickAddProduct(
          bus,
          {
            productId,
            brandName: names[tier] ?? tier,
            regClass: 'OTC',
            units: [
              { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
            ],
          },
          { ...ctx, nowMs: baseNow + i * 60 },
        );
        await bus.dispatch(
          {
            type: 'batch.received',
            payload: {
              batchId: `batch-ex-${tier}`,
              productId,
              batchNo: `EX-${tier.toUpperCase()}`,
              expiryDate: expiry,
              costPerBaseUnit: 200,
              receivedAt: new Date(baseNow).toISOString(),
              qtyBase: 50,
              movementId: `mov-rcv-ex-${tier}`,
            },
          },
          // Receiving an expired batch is refused, so it is received "as of" a month before.
          {
            ...ctx,
            nowMs: baseNow + i * 60 + 30,
            asOfDateIso: new Date(Date.parse(`${today}T00:00:00Z`) - 40 * 86_400_000)
              .toISOString()
              .slice(0, 10),
          },
        );
        i += 1;
      }
      catalogueEditedHere();
    };
    // EX1 tests: takes a seeded expiry batch off the shelf from outside the screen (a sale or a
    // quarantine on another till), so a test can see the banner clear while someone is on Sell.
    win.__DAWA_TEST_EXPIRY_CLEAR__ = async (batchId) => {
      const { bus, deviceId } = await getAppLedger();
      await bus.dispatch(
        { type: 'batch.status_changed', payload: { batchId, status: 'quarantined' } },
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId,
          actorUserId: actorIdOr('usr-e2e-seed'),
        },
      );
      onStockChanged();
    };
    // P1c: a non-medicine (gloves) holding stock with no expiry, to try changing its kind.
    win.__DAWA_TEST_SEED_NOEXPIRY__ = async () => {
      const { bus, deviceId } = await getAppLedger();
      const baseNow = Date.now();
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorIdOr('usr-e2e-seed'),
      };
      await quickAddProduct(
        bus,
        {
          productId: 'prod-e2e-gloves',
          brandName: 'E2E Gloves',
          kind: 'medical_device_consumable',
          regClass: 'Unclassified',
          units: [
            { level: 'piece', name: 'Piece', baseQty: 1, sellPriceUgx: 500, splittable: true },
          ],
        },
        { ...ctx, nowMs: baseNow },
      );
      await bus.dispatch(
        {
          type: 'batch.received',
          payload: {
            batchId: 'batch-e2e-gloves',
            productId: 'prod-e2e-gloves',
            batchNo: 'GLV-1',
            expiryDate: NO_EXPIRY_DATE,
            costPerBaseUnit: 200,
            receivedAt: new Date(baseNow).toISOString(),
            qtyBase: 40,
            movementId: 'mov-rcv-e2e-gloves',
          },
        },
        { ...ctx, nowMs: baseNow + 20 },
      );
      catalogueEditedHere();
    };
    return () => {
      delete win.__DAWA_TEST_SEED_NOEXPIRY__;
      delete win.__DAWA_TEST_SEED_EXPIRY__;
      delete win.__DAWA_TEST_EXPIRY_CLEAR__;
      delete win.__DAWA_TEST_SEED_POS__;
      delete win.__DAWA_TEST_SEED_WHOLESALE__;
      delete win.__DAWA_TEST_SEED_ALERTS__;
      delete win.__DAWA_TEST_SEED_USERS__;
      delete win.__DAWA_TEST_SEED_PATIENTS__;
      delete win.__DAWA_TEST_OWE_ERASURE__;
      delete win.__DAWA_TEST_WITHDRAW_CLOUD_CONSENT__;
      delete win.__DAWA_TEST_PATIENT_SEARCH_MS__;
      delete win.__DAWA_TEST_SEED_20K__;
      delete win.__DAWA_TEST_LEDGER_STATS__;
      delete win.__DAWA_TEST_BATCHES__;
    };
  }, [auth, onStockChanged, catalogueEditedHere]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        // Already open: leave the form alone. Opening it again would start a fresh form and wipe
        // what was typed, and drop the Receive line it was opened from (R1 carry-over).
        if (!quickAddOpenRef.current) openQuickAdd();
      } else if (e.altKey && e.key.toLowerCase() === 'w' && wholesaleEnabled) {
        // The wholesale desk is one key away from the retail POS home screen.
        e.preventDefault();
        setDesk('wholesale_desk');
      } else if (e.altKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setDesk('alerts');
      } else if (e.altKey && e.key.toLowerCase() === 'r' && retailEnabled) {
        e.preventDefault();
        setDesk('retail_pos');
      } else if (e.key === 'Escape') {
        closeQuickAdd();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [wholesaleEnabled, retailEnabled]);

  function openQuickAdd(prefill?: QuickAddPrefill, onSaved?: (saved: QuickAddSaved) => void) {
    quickAddOpenRef.current = true;
    quickAddOnSavedRef.current = onSaved ?? null;
    setQuickAddPrefill(prefill);
    setQuickAddSeq((n) => n + 1); // a fresh form every time it opens
    setQuickAddOpen(true);
  }

  function closeQuickAdd() {
    quickAddOpenRef.current = false;
    quickAddOnSavedRef.current = null;
    setQuickAddPrefill(undefined);
    setQuickAddOpen(false);
  }

  async function handleQuickAddSave(input: QuickAddProductInput): Promise<void> {
    const { bus, deviceId } = await getAppLedger();
    const { productId } = await quickAddProduct(bus, input, {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId,
      actorUserId: actorId(),
    });
    catalogueEditedHere();
    quickAddOnSavedRef.current?.(savedFromQuickAdd(productId, input));
  }

  // Service worker updates apply ONLY when idle (no open modal, no active cart/sale) per PLAN §13.
  const isIdle = !quickAddOpen && !posActive && !auth.approvalOpen && auth.user !== null;
  // A sale, Quick Add or an approval in progress: if a screen's code fails to load because a newer
  // version is on the site, the till shows a notice instead of reloading (stale-version.ts).
  const busyWithWork = quickAddOpen || posActive || auth.approvalOpen;
  useEffect(() => {
    markUnsavedWork('till', busyWithWork);
  }, [busyWithWork]);
  const { offlineReady, updateAvailable, applyUpdateIfIdle } = useServiceWorker(isIdle);

  const online = useOnline();
  // Dialogs are drawn here (inside the app subtree the lock screen makes inert).
  const [layer, setLayer] = useState<HTMLElement | null>(null);
  const wide = useMedia('(min-width: 768px)');
  const primaryNav: NavItem[] = [
    ...(retailEnabled
      ? [
          {
            id: 'retail_pos',
            label: 'Sell',
            testId: 'nav-retail-pos',
            area: 'sales' as const,
            icon: 'cart' as const,
          },
        ]
      : []),
    {
      id: 'receiving',
      label: 'Receive',
      testId: 'nav-receiving',
      area: 'stock',
      icon: 'box',
    },
    { id: 'products', label: 'Products', testId: 'nav-products', area: 'stock', icon: 'tag' },
    ...(auth.can('patients.lookup') || auth.can('patients.view')
      ? [
          {
            id: 'patients',
            label: 'Patients',
            testId: 'nav-patients',
            area: 'sales' as const,
            icon: 'users' as const,
          },
        ]
      : []),
    ...(wholesaleEnabled
      ? [
          {
            id: 'wholesale_desk',
            label: 'Wholesale',
            ariaLabel: 'Wholesale Desk (Alt+W)',
            testId: 'nav-wholesale',
            area: 'wholesale' as const,
            icon: 'truck' as const,
          },
        ]
      : []),
    ...(auth.can('reports.view')
      ? [
          {
            id: 'dashboard',
            label: 'Dashboard',
            testId: 'nav-dashboard',
            area: 'reports' as const,
            icon: 'chart' as const,
          },
          {
            id: 'reports',
            label: 'Reports',
            testId: 'nav-reports',
            area: 'reports' as const,
            icon: 'chart' as const,
          },
        ]
      : []),
  ];
  // The owner screen shows once the owner switches the feature on, or on a device opened once with
  // ?experiments=guided-sale (to set it up before switching it on).
  const showGuidedSale =
    auth.can('settings.manage') && (auth.guidedSale?.enabled === true || guidedSaleExperiment);
  const showVoiceSale =
    auth.can('settings.manage') &&
    (auth.voiceSale?.enabled === true || voiceSaleExperiment || browserWhisperOn(auth.user?.role));
  const moreNav: NavItem[] = [
    { id: 'users', label: 'Users', testId: 'nav-users', area: 'admin', icon: 'users' },
    ...(auth.can('backup.manage')
      ? [
          {
            id: 'backup',
            label: 'Backups',
            testId: 'nav-backup',
            area: 'admin' as const,
            icon: 'cloud' as const,
          },
        ]
      : []),
    {
      id: 'devices',
      label: 'Devices & sync',
      testId: 'nav-devices',
      area: 'admin',
      icon: 'cloud',
    },
    { id: 'licence', label: 'Licence', testId: 'nav-licence', area: 'admin', icon: 'key' },
    ...(showGuidedSale
      ? [
          {
            id: 'guided_sale',
            label: 'Guided sale (experimental)',
            testId: 'nav-guided-sale',
            area: 'admin' as const,
            icon: 'doc' as const,
          },
        ]
      : []),
    ...(showVoiceSale
      ? [
          {
            id: 'voice_sale',
            label: 'Voice sale (experimental)',
            testId: 'nav-voice-sale',
            area: 'admin' as const,
            icon: 'doc' as const,
          },
        ]
      : []),
    ...(auth.can('audit.view')
      ? [
          {
            id: 'audit',
            label: 'Audit',
            testId: 'nav-audit',
            area: 'admin' as const,
            icon: 'doc' as const,
          },
        ]
      : []),
  ];
  const licenceTone = licenceTone_(licence.status?.state);
  const goTo = (id: string) => setDesk(id as DeskMode);

  return (
    <LayerContext.Provider value={layer}>
      <PhoneLinkWatcher />
      {__DAWA_DEMO__ && (
        <DemoBootstrap
          onLoaded={() => {
            catalogueEditedHere();
            onStockChanged();
          }}
        />
      )}
      <div className="ds-app text-fg-1">
        {wide && (
          <Sidebar
            primary={primaryNav}
            more={moreNav}
            value={desk === 'opening_count' ? 'products' : desk}
            onSelect={goTo}
            logo={
              <span className="flex items-center gap-2.5">
                <span className="ds-logo-tile" aria-hidden="true">
                  <Icon name="cross" size={20} />
                </span>
                <span className="ds-side-name ds-hide-rail">{brand.shortName}</span>
              </span>
            }
          />
        )}
        <div className="ds-col">
          <GlassPanel as="header" level={2} className="ds-topbar">
            <div className="flex min-w-[9rem] flex-1 items-center gap-3">
              <div className="min-w-0">
                <BrandMark />
                <p className="ds-hide-tablet truncate text-xs text-fg-3">
                  {tenant.legalName} &middot; {tenant.premisesLicenceNo} &middot; {tenant.address}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <DutyControl />
              {canCheckUpdates && appUpdateVersion && (
                <Button
                  variant="warm"
                  size="sm"
                  data-testid="app-update-available"
                  onClick={() => setDesk('licence')}
                >
                  New version {appUpdateVersion} is ready
                </Button>
              )}
              {updateAvailable && isIdle && (
                <Button variant="warm" size="sm" onClick={applyUpdateIfIdle}>
                  Update Ready (Idle)
                </Button>
              )}
              <div className="flex items-center" aria-label="Status">
                {auth.can('backup.manage') && (
                  <BackupChip onOpen={() => setDesk('backup')} refreshKey={stockVersion} />
                )}
                <SyncChip onOpen={() => setDesk('devices')} />
                {offlineReady && (
                  <StatusDot tone="ok" testId="offline-badge" label="Offline-First Ready" />
                )}
                {!online && (
                  <StatusDot
                    tone="low"
                    pulse
                    testId="offline-indicator"
                    label="No internet: selling continues"
                  />
                )}
                <StatusDot
                  tone={licenceTone.tone}
                  testId="licence-pill"
                  label={`Licence: ${licenceTone.label}`}
                  onClick={() => setDesk('licence')}
                />
              </div>
              <Button
                variant="ghost"
                size="sm"
                data-testid="nav-alerts"
                onClick={() => setDesk('alerts')}
                aria-current={desk === 'alerts' ? 'page' : undefined}
                aria-label={`Alerts (Alt+A), ${String(alerts.unread)} unread`}
                title="Alerts (Alt+A)"
                className="ds-bell !px-2.5"
              >
                <Icon name="bell" size={19} />
                {alerts.unread > 0 && (
                  <span data-testid="alerts-badge" className="ds-bell-badge ds-num">
                    {alerts.unread}
                  </span>
                )}
              </Button>
              <AppearanceMenu idle={isIdle} />
              {auth.user && (
                <div
                  data-testid="session-chip"
                  className="flex items-center gap-1 rounded-full border border-hairline bg-glass-1 py-0.5 pl-0.5 pr-1 text-xs"
                >
                  <span className="ds-avatar" aria-hidden="true">
                    {auth.user.displayName.trim().charAt(0).toUpperCase()}
                  </span>
                  <span className="ds-hide-phone leading-tight">
                    <span data-testid="session-user" className="block font-semibold text-fg-1">
                      {auth.user.displayName}
                    </span>
                    <span data-testid="session-role" className="block text-fg-3">
                      {ROLE_LABELS[auth.user.role]}
                    </span>
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="session-switch"
                    onClick={auth.switchUser}
                    aria-label="Switch user"
                    title="Switch user"
                    className="!px-2"
                  >
                    <Icon name="switch" size={15} />
                    <span className="sr-only">Switch user</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="session-lock"
                    onClick={auth.lock}
                    aria-label="Lock"
                    title="Lock"
                    className="!px-2"
                  >
                    <Icon name="lock" size={15} />
                    <span className="sr-only">Lock</span>
                  </Button>
                </div>
              )}
            </div>
          </GlassPanel>
          <LicenceBanner onOpenLicence={() => setDesk('licence')} />
          <RemovalRequestBanner />
          <StaleVersionBanner />
          <CloudWipeBanner />
          <KeyRestoredBanner />
          <ShortPinBanner />
          <ExpiryBanner
            expiry={expiry}
            compact={desk === 'retail_pos'}
            onReview={(tier) => {
              setExpiryReview((r) => ({ tier, n: (r?.n ?? 0) + 1 }));
              setDesk('alerts');
            }}
          />

          <main className="ds-main flex-1">
            <ScreenBoundary
              key={desk}
              onBack={() => setDesk(retailEnabled ? 'retail_pos' : 'wholesale_desk')}
            >
              <Suspense fallback={null}>
                {!showSpikeHarness &&
                  (desk === 'retail_pos' ? (
                    <RetailPos
                      catalogVersion={posCatalogVersion}
                      remoteCatalogueEdits={remoteCatalog.edits}
                      onCartActiveChange={setPosActive}
                      onAddProduct={(prefill) => openQuickAdd(prefill)}
                      canAddProduct={auth.can('catalogue.edit')}
                      onCatalogMutated={() => {
                        onStockChanged();
                      }}
                    />
                  ) : desk === 'products' ? (
                    <ProductsView
                      catalogVersion={catalogVersion}
                      stockVersion={stockVersion}
                      onAdd={() => openQuickAdd()}
                      canEdit={auth.can('catalogue.edit')}
                      canRemove={auth.can('catalogue.remove')}
                      canChangeClass={
                        auth.can('catalogue.edit') && mayChangeSetClass(auth.user?.role)
                      }
                      canAdjust={auth.can('stock.adjust')}
                      onStockAdjusted={onStockChanged}
                      {...(auth.can('stock.adjust')
                        ? { onCountOpeningStock: () => setDesk('opening_count') }
                        : {})}
                      onCatalogChanged={catalogueEditedHere}
                      footer={
                        // The demo loads its sample data by itself (DemoBootstrap): no button.
                        __DAWA_TEST_MODE__ && !__DAWA_DEMO__ && SampleDataPanel ? (
                          <SampleDataPanel
                            onLoaded={async () => {
                              catalogueEditedHere();
                              onStockChanged();
                            }}
                          />
                        ) : null
                      }
                    />
                  ) : desk === 'opening_count' ? (
                    auth.can('stock.adjust') ? (
                      <Suspense fallback={null}>
                        <OpeningCountView
                          catalogVersion={catalogVersion}
                          storeVersion={posCatalogVersion}
                          onNewProduct={openQuickAdd}
                          onCatalogMutated={() => {
                            getPosCatalogue().markStale();
                            onStockChanged();
                          }}
                          onClose={() => setDesk('products')}
                        />
                      </Suspense>
                    ) : (
                      <p className="text-sm text-fg-2">You are not allowed to count stock.</p>
                    )
                  ) : desk === 'alerts' ? (
                    <AlertsView
                      engine={alerts}
                      expiry={expiry}
                      reviewRequest={expiryReview}
                      onStockChanged={() => {
                        getPosCatalogue().markStale();
                        onStockChanged();
                      }}
                      onGoProducts={() => setDesk('products')}
                      canManageMail={auth.can('settings.manage')}
                    />
                  ) : desk === 'patients' ? (
                    // A new key per person: opened health details never survive a PIN switch or a lock.
                    <PatientsView key={auth.user?.id ?? 'locked'} />
                  ) : desk === 'users' ? (
                    <UsersView />
                  ) : desk === 'audit' ? (
                    auth.user && auth.can('audit.view') ? (
                      <AuditView key={auth.user.id} />
                    ) : (
                      <p className="text-sm text-fg-2" data-testid="audit-denied">
                        Your role cannot view the audit trail.
                      </p>
                    )
                  ) : desk === 'dashboard' ? (
                    auth.user && auth.can('reports.view') ? (
                      <DashboardView
                        key={auth.user.id}
                        userId={auth.user.id}
                        stockVersion={stockVersion}
                        onOpen={setDesk}
                      />
                    ) : (
                      <p className="text-sm text-fg-2">
                        You are not allowed to open the dashboard.
                      </p>
                    )
                  ) : desk === 'reports' ? (
                    auth.can('reports.view') ? (
                      <ReportsView />
                    ) : (
                      <p className="text-sm text-fg-2">You are not allowed to open the reports.</p>
                    )
                  ) : desk === 'licence' ? (
                    <LicencePanel />
                  ) : desk === 'devices' ? (
                    <OwnerConfirm permission="settings.manage" what="devices and sync">
                      <DevicesView />
                    </OwnerConfirm>
                  ) : desk === 'guided_sale' ? (
                    showGuidedSale ? (
                      <OwnerConfirm permission="settings.manage" what="guided sale settings">
                        <GuidedSaleView key={auth.user?.id ?? 'locked'} />
                      </OwnerConfirm>
                    ) : (
                      <p className="text-sm text-fg-2">The guided sale is not switched on.</p>
                    )
                  ) : desk === 'voice_sale' ? (
                    showVoiceSale ? (
                      <OwnerConfirm permission="settings.manage" what="voice sale settings">
                        <VoiceSaleView key={auth.user?.id ?? 'locked'} />
                      </OwnerConfirm>
                    ) : (
                      <p className="text-sm text-fg-2">Voice sale is not switched on.</p>
                    )
                  ) : desk === 'backup' ? (
                    auth.user && auth.can('backup.manage') ? (
                      <OwnerConfirm permission="backup.manage" what="backups">
                        <BackupView
                          key={auth.user.id}
                          // A backup changes no product: Sell's catalogue is left alone, so a sale in
                          // progress is never held up by a reload.
                          onChanged={onStockChanged}
                          // A move-in writes products, prices and stock: the till's catalogue must be
                          // read again, as for every other catalogue writer (review R3-M5).
                          onMovedIn={() => {
                            catalogueEditedHere();
                            onStockChanged();
                          }}
                          onOpenProducts={() => setDesk('products')}
                        />
                      </OwnerConfirm>
                    ) : (
                      <p className="text-sm text-fg-2" data-testid="backup-denied">
                        Your role cannot open backups.
                      </p>
                    )
                  ) : desk === 'receiving' ? (
                    <ReceivingView
                      catalogVersion={catalogVersion}
                      onNewProduct={openQuickAdd}
                      onGrnPosted={catalogueEditedHere}
                    />
                  ) : (
                    <WholesaleDesk
                      catalogVersion={catalogVersion - remoteCatalog.bumps + remoteCatalog.edits}
                      stockVersion={stockVersion}
                      onActiveChange={setPosActive}
                      onCatalogMutated={() => {
                        // wholesale and retail share one stock pool: the POS must read it again
                        getPosCatalogue().markStale();
                        onStockChanged();
                      }}
                    />
                  ))}
              </Suspense>
            </ScreenBoundary>
          </main>

          <footer className="px-6 py-3">
            <PoweredBy testId="attribution" />
          </footer>
        </div>
        {!wide && (
          <BottomBar
            primary={primaryNav}
            more={moreNav}
            value={desk === 'opening_count' ? 'products' : desk}
            onSelect={goTo}
          />
        )}

        {quickAddOpen && (
          <ScreenBoundary onBack={closeQuickAdd} backLabel="Close" asDialog>
            <Suspense fallback={null}>
              <QuickAddProductModal
                key={quickAddSeq}
                open={quickAddOpen}
                prefill={quickAddPrefill}
                onClose={closeQuickAdd}
                onSave={handleQuickAddSave}
              />
            </Suspense>
          </ScreenBoundary>
        )}

        {showSpikeHarness && SpikeHarness && (
          <Suspense fallback={null}>
            <SpikeHarness />
          </Suspense>
        )}
        <div ref={setLayer} data-testid="ds-layer" />
      </div>
    </LayerContext.Provider>
  );
}
