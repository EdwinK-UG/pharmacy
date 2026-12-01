import {
  addMonthsIso,
  buildUserCreatedPayload,
  formatUgx,
  generateDemoCatalogueAndSales,
  quickAddProduct,
  ROLE_LABELS,
  SEED_GENERICS,
  toKampalaIsoDate,
  ugx,
  verifyLedgerIntegrity,
  type QuickAddProductInput,
} from '@dawa/core';
import { hasRetailPos, hasWholesaleDesk } from '@dawa/licensing';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { QuickAddProductModal } from './components/QuickAddProductModal.js';
import { TestBuildBanner } from './components/TestBuildBanner.js';
import { SampleDataPanel } from './components/SampleDataPanel.js';
import { AlertsView } from './alerts/AlertsView.js';
import { getPosCatalogue } from './pos/catalogue-app.js';
import { BackgroundServices } from './background/BackgroundServices.js';
import { useBackground } from './background/context.js';
import { AuditView } from './auth/AuditView.js';
import { BackupChip } from './backup/BackupChip.js';
import { BackupView } from './backup/BackupView.js';
import { currentContentDigest } from './backup/actions.js';
import { AuthProvider } from './auth/AuthProvider.js';
import { useAuth } from './auth/context.js';
import { DutyControl } from './auth/DutyControl.js';
import { actorId, actorIdOr } from './auth/session.js';
import { hashCosts } from './auth/storage.js';
import { UsersView } from './auth/UsersView.js';
import { getAppLedger } from './db/client.js';
import { RetailPos } from './pos/RetailPos.js';
import { useServiceWorker } from './pwa.js';
import { ReceivingView } from './receiving/ReceivingView.js';
import { ReportsView } from './reports/ReportsView.js';
import { BrandMark } from './brand/BrandMark.js';
import { LicenceBanner } from './licence/LicenceBanner.js';
import { LicenceGate } from './licence/LicenceGate.js';
import { LicencePanel } from './licence/LicencePanel.js';
import { useLicence } from './licence/context.js';
import { LicenceProvider } from './licence/LicenceProvider.js';
import { useTenantIdentity } from './tenant.js';
import { WholesaleDesk } from './wholesale/WholesaleDesk.js';

const SpikeHarness = __DAWA_ENABLE_SPIKES__
  ? lazy(() => import('virtual:dawa-spike-harness'))
  : null;

type DeskMode =
  | 'retail_pos'
  | 'receiving'
  | 'wholesale_desk'
  | 'alerts'
  | 'users'
  | 'audit'
  | 'reports'
  | 'licence'
  | 'backup';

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
  return (
    <>
      {__DAWA_TEST_MODE__ && <TestBuildBanner />}
      <LicenceProvider>
        <LicenceGate>
          <BackgroundServices>
            <AuthProvider>
              <AppShell />
            </AuthProvider>
          </BackgroundServices>
        </LicenceGate>
      </LicenceProvider>
    </>
  );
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

  const [desk, setDesk] = useState<DeskMode>(() => {
    if (brand.homeScreen === 'wholesale_desk' && wholesaleEnabled) {
      return 'wholesale_desk';
    }
    return retailEnabled ? 'retail_pos' : 'wholesale_desk';
  });
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [posActive, setPosActive] = useState(false);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [catalogueItems, setCatalogueItems] = useState<CataloguePreviewItem[]>([]);
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  // Alerts and the Drive backup scheduler run above the sign-in (`BackgroundServices`), so they
  // work while the till is locked. Alerts follow stock: re-checked when the catalogue changes,
  // every ten minutes and on reconnect. `stockVersion` bumps on every stock-moving action at the
  // counter (sale, void, refund, wholesale invoice or return).
  const { alerts, stockVersion, onStockChanged, reportCatalogVersion } = useBackground();
  useEffect(() => reportCatalogVersion(catalogVersion), [catalogVersion, reportCatalogVersion]);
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

      const productIds = products.map((p) => p.id);
      const genericIds = [
        ...new Set(products.map((p) => p.generic_id).filter((id): id is string => id !== null)),
      ];

      const [units, barcodes, generics] = await Promise.all([
        productIds.length > 0
          ? db
              .selectFrom('product_units')
              .selectAll()
              .where('product_id', 'in', productIds)
              .execute()
          : Promise.resolve([]),
        productIds.length > 0
          ? db
              .selectFrom('product_barcodes')
              .selectAll()
              .where('product_id', 'in', productIds)
              .execute()
          : Promise.resolve([]),
        genericIds.length > 0
          ? db.selectFrom('generics').selectAll().where('id', 'in', genericIds).execute()
          : Promise.resolve([]),
      ]);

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
    if (!__DAWA_ENABLE_SPIKES__) return;
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: (opts?: { openShift?: boolean }) => Promise<void>;
      __DAWA_TEST_SEED_WHOLESALE__?: () => Promise<void>;
      __DAWA_TEST_SEED_ALERTS__?: () => Promise<void>;
      __DAWA_TEST_SEED_USERS__?: () => Promise<void>;
      __DAWA_TEST_LEDGER_STATS__?: () => Promise<{
        sales: number;
        saleLines: number;
        ops: number;
        integrityValid: boolean;
      }>;
      __DAWA_TEST_SEED_20K__?: (o: {
        products: number;
        days: number;
        salesPerDay: number;
      }) => Promise<SeedProbe[]>;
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
      await refreshCatalogue();
      setCatalogVersion((v) => v + 1);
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
      await refreshCatalogue();
      setCatalogVersion((v) => v + 1);
    };
    // E2E only: a batch 20 days from expiry (critical under the built-in 6/3/1-month rule) and a
    // product whose stock sits below a 5-box minimum rule the test sets through the UI.
    // E2E only: a cashier, pharmacist, stock clerk and dispenser with known PINs (4321, 2468, 1357, 8642),
    // created by the signed-in owner with the cheap test hash cost.
    win.__DAWA_TEST_SEED_USERS__ = async () => {
      const { bus, deviceId } = await getAppLedger();
      const people = [
        { name: 'Cara Cashier', role: 'cashier', pin: '4321', password: null, initials: 'CC' },
        {
          name: 'Pam Pharmacist',
          role: 'pharmacist',
          pin: '2468',
          password: 'pharmacist-pass',
          initials: 'PP',
        },
        { name: 'Sam Stock', role: 'stock_clerk', pin: '1357', password: null, initials: 'SS' },
        { name: 'Dina Dispenser', role: 'dispenser', pin: '8642', password: null, initials: 'DD' },
      ] as const;
      for (const [i, p] of people.entries()) {
        const payload = await buildUserCreatedPayload(
          {
            userId: `usr-e2e-${String(i)}`,
            displayName: p.name,
            role: p.role,
            initials: p.initials,
            pin: p.pin,
            password: p.password,
            createdAt: new Date().toISOString(),
          },
          hashCosts(),
        );
        await bus.dispatch(
          { type: 'user.created', payload },
          { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() },
        );
      }
      await auth.refresh();
    };
    // Performance CI (M14): fills the app's own ledger with the §4.1 reference pharmacy (20,000
    // products with stock; optionally sales history) through the same projections the app uses, then
    // hands back a few stocked products with barcodes for the measurements to scan and search for.
    win.__DAWA_TEST_SEED_20K__ = async (o) => {
      const handle = await getAppLedger();
      await generateDemoCatalogueAndSales(handle.db, {
        productCount: o.products,
        daysOfSales: o.days,
        salesPerDay: o.salesPerDay,
        tenantId: 'ten-local',
        branchId: 'br-main',
        // Its own device chain, as history synced from another till would be: the app's own
        // background tasks keep appending ops on THIS device while the (long) seeding runs.
        deviceId: 'dev-perf-seed',
        actorUserId: actorIdOr('usr-e2e-seed'),
      });
      await refreshCatalogue();
      setCatalogVersion((v) => v + 1);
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
      await refreshCatalogue();
      setCatalogVersion((v) => v + 1);
    };
    return () => {
      delete win.__DAWA_TEST_SEED_POS__;
      delete win.__DAWA_TEST_SEED_WHOLESALE__;
      delete win.__DAWA_TEST_SEED_ALERTS__;
      delete win.__DAWA_TEST_SEED_USERS__;
      delete win.__DAWA_TEST_SEED_20K__;
      delete win.__DAWA_TEST_LEDGER_STATS__;
    };
  }, [refreshCatalogue, auth]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setQuickAddOpen(true);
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
        setQuickAddOpen(false);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [wholesaleEnabled, retailEnabled]);

  async function handleQuickAddSave(input: QuickAddProductInput): Promise<void> {
    const { bus, deviceId } = await getAppLedger();
    await quickAddProduct(bus, input, {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId,
      actorUserId: actorId(),
    });
    await refreshCatalogue();
    setCatalogVersion((v) => v + 1);
  }

  // Service worker updates apply ONLY when idle (no open modal, no active cart/sale) per PLAN §13.
  const isIdle = !quickAddOpen && !posActive && !auth.approvalOpen && auth.user !== null;
  const { offlineReady, updateAvailable, applyUpdateIfIdle } = useServiceWorker(isIdle);

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      <header className="bg-[var(--brand-primary)] text-white px-6 py-4 flex items-center justify-between shadow-sm">
        <div>
          <BrandMark />
          <p className="text-xs text-teal-100">
            {tenant.legalName} &middot; {tenant.premisesLicenceNo} &middot; {tenant.address}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <DutyControl />
          {auth.user && (
            <div
              data-testid="session-chip"
              className="flex items-center gap-2 rounded-full bg-teal-900/50 px-3 py-1 text-xs"
            >
              <span data-testid="session-user" className="font-semibold">
                {auth.user.displayName}
              </span>
              <span data-testid="session-role" className="opacity-80">
                {ROLE_LABELS[auth.user.role]}
              </span>
              <button
                type="button"
                data-testid="session-switch"
                onClick={auth.switchUser}
                className="underline"
              >
                Switch user
              </button>
              <button
                type="button"
                data-testid="session-lock"
                onClick={auth.lock}
                className="underline"
              >
                Lock
              </button>
            </div>
          )}
          {auth.can('backup.manage') && (
            <BackupChip onOpen={() => setDesk('backup')} refreshKey={stockVersion} />
          )}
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
          <button
            type="button"
            data-testid="nav-alerts"
            onClick={() => setDesk('alerts')}
            aria-label={`Alerts (Alt+A), ${String(alerts.unread)} unread`}
            className={`relative rounded-lg px-3 py-1.5 text-sm font-medium ${
              desk === 'alerts' ? 'bg-white text-teal-900' : 'bg-teal-900/40 text-teal-50'
            }`}
          >
            Alerts
            {alerts.unread > 0 && (
              <span
                data-testid="alerts-badge"
                className="ml-1.5 rounded-full bg-red-600 px-1.5 py-0.5 text-xs font-semibold text-white"
              >
                {alerts.unread}
              </span>
            )}
          </button>
          <div className="flex rounded-lg bg-teal-900/40 p-1 text-sm">
            {retailEnabled && (
              <button
                type="button"
                data-testid="nav-retail-pos"
                onClick={() => setDesk('retail_pos')}
                className={`px-3 py-1 rounded-md font-medium transition ${
                  desk === 'retail_pos' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
                }`}
              >
                Retail POS
              </button>
            )}
            <button
              type="button"
              data-testid="nav-receiving"
              onClick={() => setDesk('receiving')}
              className={`px-3 py-1 rounded-md font-medium transition ${
                desk === 'receiving' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
              }`}
            >
              Receiving (GRN)
            </button>
            {wholesaleEnabled && (
              <button
                type="button"
                data-testid="nav-wholesale"
                onClick={() => setDesk('wholesale_desk')}
                className={`px-3 py-1 rounded-md font-medium transition ${
                  desk === 'wholesale_desk' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
                }`}
              >
                Wholesale Desk (Alt+W)
              </button>
            )}
            <button
              type="button"
              data-testid="nav-users"
              onClick={() => setDesk('users')}
              className={`px-3 py-1 rounded-md font-medium transition ${
                desk === 'users' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
              }`}
            >
              Users
            </button>
            <button
              type="button"
              data-testid="nav-licence"
              onClick={() => setDesk('licence')}
              className={`px-3 py-1 rounded-md font-medium transition ${
                desk === 'licence' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
              }`}
            >
              Licence
            </button>
            {auth.can('backup.manage') && (
              <button
                type="button"
                data-testid="nav-backup"
                onClick={() => setDesk('backup')}
                className={`px-3 py-1 rounded-md font-medium transition ${
                  desk === 'backup' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
                }`}
              >
                Backups
              </button>
            )}
            {auth.can('reports.view') && (
              <button
                type="button"
                data-testid="nav-reports"
                onClick={() => setDesk('reports')}
                className={`px-3 py-1 rounded-md font-medium transition ${
                  desk === 'reports' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
                }`}
              >
                Reports
              </button>
            )}
            {auth.can('audit.view') && (
              <button
                type="button"
                data-testid="nav-audit"
                onClick={() => setDesk('audit')}
                className={`px-3 py-1 rounded-md font-medium transition ${
                  desk === 'audit' ? 'bg-white text-teal-900 shadow-xs' : 'text-teal-100'
                }`}
              >
                Audit
              </button>
            )}
          </div>
        </div>
      </header>
      <LicenceBanner onOpenLicence={() => setDesk('licence')} />

      <main className="flex-1 max-w-6xl w-full mx-auto p-6 space-y-6">
        {!showSpikeHarness &&
          (desk === 'retail_pos' ? (
            <RetailPos
              catalogVersion={catalogVersion}
              onCartActiveChange={setPosActive}
              onCatalogMutated={() => {
                void refreshCatalogue();
                onStockChanged();
              }}
            />
          ) : desk === 'alerts' ? (
            <AlertsView engine={alerts} />
          ) : desk === 'users' ? (
            <UsersView />
          ) : desk === 'audit' ? (
            <AuditView />
          ) : desk === 'reports' ? (
            auth.can('reports.view') ? (
              <ReportsView />
            ) : (
              <p className="text-sm text-slate-600">You are not allowed to open the reports.</p>
            )
          ) : desk === 'licence' ? (
            <LicencePanel />
          ) : desk === 'backup' ? (
            <BackupView onChanged={onStockChanged} />
          ) : desk === 'receiving' ? (
            <ReceivingView
              catalogVersion={catalogVersion}
              onGrnPosted={() => {
                void refreshCatalogue();
                setCatalogVersion((v) => v + 1);
              }}
            />
          ) : (
            <WholesaleDesk
              catalogVersion={catalogVersion}
              onActiveChange={setPosActive}
              onCatalogMutated={() => {
                void refreshCatalogue();
                // wholesale and retail share one stock pool: the POS must read it again
                getPosCatalogue().markStale();
                onStockChanged();
              }}
            />
          ))}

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

        {__DAWA_TEST_MODE__ && (
          <SampleDataPanel
            onLoaded={async () => {
              await refreshCatalogue();
              setCatalogVersion((v) => v + 1);
              getPosCatalogue().markStale();
              onStockChanged();
            }}
          />
        )}
      </main>

      {licence.status?.showAttribution !== false && (
        <footer data-testid="attribution" className="px-6 py-3 text-center text-xs text-slate-400">
          Powered by Dawa
        </footer>
      )}

      <QuickAddProductModal
        open={quickAddOpen}
        onClose={() => setQuickAddOpen(false)}
        onSave={handleQuickAddSave}
      />

      {showSpikeHarness && SpikeHarness && (
        <Suspense fallback={null}>
          <SpikeHarness />
        </Suspense>
      )}
    </div>
  );
}
