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
import { AppearanceMenu } from './ui/AppearanceMenu.js';
import {
  Button,
  GlassPanel,
  Pill,
  SegmentedNav,
  ToastProvider,
  type NavItem,
} from './ui/components.js';
import { Icon } from './ui/Icon.js';
import { LayerContext } from './ui/layer-context.js';

const Gallery = __DAWA_ENABLE_SPIKES__ ? lazy(() => import('./ui/Gallery.js')) : null;
import { useOnline } from './ui/use-online.js';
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
          <BackgroundServices>
            <AuthProvider>
              <AppShell />
            </AuthProvider>
          </BackgroundServices>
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

  const online = useOnline();
  // Dialogs are drawn here (inside the app subtree the lock screen makes inert).
  const [layer, setLayer] = useState<HTMLElement | null>(null);
  const navItems: NavItem[] = [
    ...(retailEnabled
      ? [
          {
            id: 'retail_pos',
            label: 'Retail POS',
            testId: 'nav-retail-pos',
            area: 'sales' as const,
            icon: 'cart' as const,
          },
        ]
      : []),
    {
      id: 'receiving',
      label: 'Receiving (GRN)',
      testId: 'nav-receiving',
      area: 'stock',
      icon: 'box',
    },
    ...(wholesaleEnabled
      ? [
          {
            id: 'wholesale_desk',
            label: 'Wholesale Desk (Alt+W)',
            testId: 'nav-wholesale',
            area: 'wholesale' as const,
            icon: 'truck' as const,
          },
        ]
      : []),
    { id: 'users', label: 'Users', testId: 'nav-users', area: 'admin', icon: 'users' },
    { id: 'licence', label: 'Licence', testId: 'nav-licence', area: 'admin', icon: 'key' },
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
    ...(auth.can('reports.view')
      ? [
          {
            id: 'reports',
            label: 'Reports',
            testId: 'nav-reports',
            area: 'reports' as const,
            icon: 'chart' as const,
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

  return (
    <LayerContext.Provider value={layer}>
      <div className="flex min-h-screen flex-col text-fg-1">
        <GlassPanel as="header" level={2} className="ds-header">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="flex min-w-0 flex-[1_1_21rem] items-center gap-3">
              <span className="ds-logo-tile" aria-hidden="true">
                <Icon name="cross" size={20} />
              </span>
              <div className="min-w-0">
                <BrandMark />
                <p className="ds-hide-phone truncate text-xs text-fg-3">
                  {tenant.legalName} &middot; {tenant.premisesLicenceNo} &middot; {tenant.address}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <DutyControl />
              {auth.user && (
                <div
                  data-testid="session-chip"
                  className="flex items-center gap-2 rounded-full border border-hairline bg-glass-1 py-1 pl-1 pr-2 text-xs"
                >
                  <span className="ds-avatar" aria-hidden="true">
                    {auth.user.displayName.trim().charAt(0).toUpperCase()}
                  </span>
                  <span className="leading-tight">
                    <span data-testid="session-user" className="block font-semibold text-fg-1">
                      {auth.user.displayName}
                    </span>
                    <span data-testid="session-role" className="ds-hide-phone block text-fg-3">
                      {ROLE_LABELS[auth.user.role]}
                    </span>
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="session-switch"
                    onClick={auth.switchUser}
                    aria-label="Switch user"
                    className="!px-2"
                  >
                    <Icon name="switch" size={15} />
                    <span className="ds-hide-phone">Switch user</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="session-lock"
                    onClick={auth.lock}
                    aria-label="Lock"
                    className="!px-2"
                  >
                    <Icon name="lock" size={15} />
                    <span className="ds-hide-phone">Lock</span>
                  </Button>
                </div>
              )}
              {auth.can('backup.manage') && (
                <BackupChip onOpen={() => setDesk('backup')} refreshKey={stockVersion} />
              )}
              {offlineReady && (
                <Pill tone="ok" dot data-testid="offline-badge" aria-label="Offline-First Ready">
                  <span className="ds-hide-phone">Offline-First Ready</span>
                  <span className="md:hidden">Offline OK</span>
                </Pill>
              )}
              {!online && (
                <Pill tone="low" data-testid="offline-indicator">
                  <Icon name="wifiOff" size={14} />
                  No internet: selling continues
                </Pill>
              )}
              <Pill
                as="button"
                tone={licenceTone.tone}
                data-testid="licence-pill"
                onClick={() => setDesk('licence')}
                aria-label={`Licence: ${licenceTone.label}`}
              >
                <Icon name="shield" size={14} />
                <span className="ds-hide-phone">{licenceTone.label}</span>
              </Pill>
              {updateAvailable && isIdle && (
                <Button variant="warm" size="sm" onClick={applyUpdateIfIdle}>
                  Update Ready (Idle)
                </Button>
              )}
              <Pill
                as="button"
                tone={alerts.unread > 0 ? 'solid-alert' : 'alerts'}
                data-testid="nav-alerts"
                onClick={() => setDesk('alerts')}
                aria-current={desk === 'alerts' ? 'page' : undefined}
                aria-label={`Alerts (Alt+A), ${String(alerts.unread)} unread`}
              >
                <Icon name="bell" size={14} />
                Alerts
                {alerts.unread > 0 && (
                  <span data-testid="alerts-badge" className="ds-num font-bold">
                    {alerts.unread}
                  </span>
                )}
              </Pill>
              <AppearanceMenu idle={isIdle} />
            </div>
          </div>
          <SegmentedNav
            label="Main"
            className="mt-3"
            items={navItems}
            value={desk}
            onChange={(id) => setDesk(id as DeskMode)}
          />
        </GlassPanel>
        <LicenceBanner onOpenLicence={() => setDesk('licence')} />

        <main className="ds-main flex-1">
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
                <p className="text-sm text-fg-2">You are not allowed to open the reports.</p>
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

          <GlassPanel as="section" className="p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold">Catalogue &amp; Seed Data</h2>
                <p className="mt-0.5 text-xs text-fg-3">
                  {SEED_GENERICS.length} WHO INN generics seeded &middot; Integer UGX pricing
                </p>
              </div>
              <Button
                variant="primary"
                data-testid="quick-add-product-btn"
                onClick={() => setQuickAddOpen(true)}
              >
                + Quick Add Product (Alt+N)
              </Button>
            </div>

            {ledgerError && (
              <div role="alert" className="ds-banner mt-3" data-tone="expired">
                {ledgerError}
              </div>
            )}

            {catalogueItems.length > 0 && (
              <ul data-testid="catalogue-list" className="mt-4 divide-y divide-hairline text-sm">
                {catalogueItems.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-col gap-1 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                  >
                    <div>
                      <span className="font-medium text-fg-1">{item.brandName}</span>
                      {item.strengthLabel && (
                        <span className="ml-2 text-fg-2">{item.strengthLabel}</span>
                      )}
                      <span className="ml-2 text-xs text-fg-3">
                        {item.dosageForm}
                        {item.genericName ? ` · ${item.genericName}` : ''} · {item.regClass}
                      </span>
                    </div>
                    <div className="ds-num whitespace-nowrap font-semibold text-fg-1 sm:text-right">
                      {formatUgx(ugx(item.packPriceUgx))}
                      {item.barcode && (
                        <span className="ml-2 text-xs font-normal text-fg-3">{item.barcode}</span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </GlassPanel>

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
          <footer data-testid="attribution" className="px-6 py-3 text-center text-xs text-fg-3">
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
        <div ref={setLayer} data-testid="ds-layer" />
      </div>
    </LayerContext.Provider>
  );
}
