import {
  baseQty,
  calculateTenderSummary,
  checkBatchSellable,
  computeShiftZReport,
  DEFAULT_POS_SETTINGS,
  formatExpiryMmYyyy,
  formatUgx,
  generateUlid,
  parseDosageShorthand,
  parseQtyPrefixedSearch,
  parseScanInput,
  selectFefoBatches,
  toKampalaIsoDate,
  ugx,
  UGX_NOTE_DENOMINATIONS,
  type BatchCandidate,
  type BatchStatus,
  type ShiftZReport,
  type TenderPaymentLine,
  type UgxRoundingStep,
} from '@dawa/core';
import {
  BackgroundPrintQueue,
  BrowserPrintTransport,
  MockPrinterTransport,
  type PrintJobStatus,
  type ReceiptDocument,
} from '@dawa/print';
import { PharmacySearchIndex, type IndexedProduct, type SearchHit } from '@dawa/search';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { getActiveTenantIdentity } from '../tenant.js';
import { attachHidScannerListener } from './hid-scanner.js';

export interface PosUnitOption {
  level: string;
  name: string;
  baseQty: number;
  sellPriceUgx: number;
  splittable: boolean;
}

export interface PosProductRecord {
  id: string;
  brandName: string;
  genericId: string | null;
  genericName: string;
  synonyms: string[];
  strengthValue: string;
  strengthUnit: string;
  dosageForm: string;
  regClass: string;
  units: PosUnitOption[];
  barcodes: string[];
  batches: BatchCandidate[];
  totalSellableBase: number;
}

export interface CartLine {
  lineKey: string;
  productId: string;
  brandName: string;
  strengthLabel: string;
  dosageForm: string;
  unitLevel: string;
  unitName: string;
  unitBaseQty: number;
  unitPriceUgx: number;
  qty: number;
  discountUgx: number;
  batchId: string | null;
  batchNo: string | null;
  expiryDate: string | null;
  costBaseUgx: number;
  dosageShorthand: string;
  labelInstructions: string | null;
  unallocatedNegative: boolean;
}

interface ParkedCartRecord {
  id: string;
  label: string;
  lines: CartLine[];
  updatedAt: string;
}

interface RecentSaleRecord {
  id: string;
  number: string;
  totalUgx: number;
  status: string;
  createdAt: string;
}

const ACTIVE_DRAFT_CART_ID = 'active-draft-cart';
const MANAGER_PIN = '1234'; // Replaced by user-role PINs in M10

export interface RetailPosProps {
  catalogVersion: number;
  onCartActiveChange: (active: boolean) => void;
  onCatalogMutated: () => void;
}

export function RetailPos({
  catalogVersion,
  onCartActiveChange,
  onCatalogMutated,
}: RetailPosProps) {
  const tenant = getActiveTenantIdentity();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchIndexRef = useRef<PharmacySearchIndex>(new PharmacySearchIndex([]));
  const printQueueRef = useRef<BackgroundPrintQueue>(
    new BackgroundPrintQueue(
      typeof navigator !== 'undefined' && navigator.webdriver
        ? new MockPrinterTransport()
        : new BrowserPrintTransport(),
    ),
  );

  const [productsById, setProductsById] = useState<Map<string, PosProductRecord>>(new Map());
  const [barcodeToProductId, setBarcodeToProductId] = useState<Map<string, string>>(new Map());
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selectedHitIdx, setSelectedHitIdx] = useState(0);

  const [cart, setCart] = useState<CartLine[]>([]);
  const [selectedLineIdx, setSelectedLineIdx] = useState(0);
  const [parkedCarts, setParkedCarts] = useState<ParkedCartRecord[]>([]);

  const [safetyAlert, setSafetyAlert] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [lastPrintJob, setLastPrintJob] = useState<PrintJobStatus | null>(null);

  // Tender modal state
  const [tenderOpen, setTenderOpen] = useState(false);
  const [roundingStep, setRoundingStep] = useState<UgxRoundingStep>(
    DEFAULT_POS_SETTINGS.cashRoundingStep,
  );
  const [payments, setPayments] = useState<TenderPaymentLine[]>([]);
  const [momoMethod, setMomoMethod] = useState<'momo_mtn' | 'momo_airtel'>('momo_mtn');
  const [momoAmountStr, setMomoAmountStr] = useState('');
  const [momoRef, setMomoRef] = useState('');
  const [submittingSale, setSubmittingSale] = useState(false);

  // PIN prompt state (negative stock override / discount / void)
  const [pinPrompt, setPinPrompt] = useState<{
    title: string;
    detail: string;
    requireReason?: boolean;
    onApprove: (reason: string) => Promise<void> | void;
  } | null>(null);
  const [pinInput, setPinInput] = useState('');
  const [pinReason, setPinReason] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);

  // Shift & Z-report state
  const [activeShiftId, setActiveShiftId] = useState<string | null>(null);
  const [shiftModalOpen, setShiftModalOpen] = useState(false);
  const [openingFloatStr, setOpeningFloatStr] = useState('50000');
  const [countedCashStr, setCountedCashStr] = useState('');
  const [zReport, setZReport] = useState<ShiftZReport | null>(null);
  const [recentSales, setRecentSales] = useState<RecentSaleRecord[]>([]);

  useEffect(() => {
    onCartActiveChange(cart.length > 0 || tenderOpen || shiftModalOpen);
  }, [cart.length, tenderOpen, shiftModalOpen, onCartActiveChange]);

  const loadPosState = useCallback(async () => {
    const { db } = await getAppLedger();
    const todayIso = toKampalaIsoDate(Date.now());

    const [
      products,
      generics,
      units,
      barcodes,
      batches,
      stockLevels,
      parkedRows,
      openShift,
      salesRows,
    ] = await Promise.all([
      db.selectFrom('products').selectAll().where('active', '=', 1).execute(),
      db.selectFrom('generics').selectAll().execute(),
      db.selectFrom('product_units').selectAll().execute(),
      db.selectFrom('product_barcodes').selectAll().execute(),
      db.selectFrom('batches').selectAll().execute(),
      db.selectFrom('stock_levels').selectAll().execute(),
      db.selectFrom('parked_carts').selectAll().orderBy('updated_at', 'desc').execute(),
      db
        .selectFrom('shifts')
        .selectAll()
        .where('status', '=', 'open')
        .orderBy('opened_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      db.selectFrom('sales').selectAll().orderBy('created_at', 'desc').limit(10).execute(),
    ]);

    const genericMap = new Map(generics.map((g) => [g.id, g]));
    const stockMap = new Map(stockLevels.map((s) => [s.batch_id, s.qty_base]));
    const bcMap = new Map<string, string>();
    for (const bc of barcodes) {
      bcMap.set(bc.code, bc.product_id);
    }

    const nextMap = new Map<string, PosProductRecord>();
    const searchable: IndexedProduct[] = [];

    for (const p of products) {
      const gen = p.generic_id ? genericMap.get(p.generic_id) : undefined;
      const synonyms = gen ? (JSON.parse(gen.synonyms) as string[]) : [];
      const pUnits: PosUnitOption[] = units
        .filter((u) => u.product_id === p.id)
        .sort((a, b) => b.base_qty - a.base_qty)
        .map((u) => ({
          level: u.level,
          name: u.name,
          baseQty: u.base_qty,
          sellPriceUgx: u.sell_price,
          splittable: u.splittable === 1,
        }));
      const pBarcodes = barcodes.filter((b) => b.product_id === p.id).map((b) => b.code);
      const pBatches: BatchCandidate[] = batches
        .filter((b) => b.product_id === p.id)
        .map((b) => ({
          id: b.id,
          productId: b.product_id,
          batchNo: b.batch_no,
          expiryDate: b.expiry_date,
          status: b.status as BatchStatus,
          qtyBase: baseQty(stockMap.get(b.id) ?? 0),
          costPerBaseUnit: ugx(b.cost_per_base_unit),
        }));

      const totalSellableBase = pBatches
        .filter((b) => checkBatchSellable(b, todayIso).sellable)
        .reduce((acc, b) => acc + (b.qtyBase as number), 0);

      nextMap.set(p.id, {
        id: p.id,
        brandName: p.brand_name,
        genericId: p.generic_id,
        genericName: gen?.inn_name ?? '',
        synonyms,
        strengthValue: p.strength_value ?? '',
        strengthUnit: p.strength_unit ?? '',
        dosageForm: p.dosage_form ?? 'tablet',
        regClass: p.reg_class,
        units: pUnits,
        barcodes: pBarcodes,
        batches: pBatches,
        totalSellableBase,
      });

      searchable.push({
        id: p.id,
        brandName: p.brand_name,
        genericName: gen?.inn_name ?? p.brand_name,
        synonyms,
        strength: p.strength_value ? `${p.strength_value}${p.strength_unit ?? ''}` : '',
        dosageForm: p.dosage_form ?? 'tablet',
        barcodes: pBarcodes,
        inStock: totalSellableBase > 0,
        salesFreq: 1,
      });
    }

    searchIndexRef.current = new PharmacySearchIndex(searchable);
    setProductsById(nextMap);
    setBarcodeToProductId(bcMap);

    // Restore active draft cart + parked carts from SQLite
    const draftRow = parkedRows.find((r) => r.id === ACTIVE_DRAFT_CART_ID);
    if (draftRow) {
      try {
        const parsed = JSON.parse(draftRow.payload_json) as CartLine[];
        setCart((prev) => (prev.length === 0 ? parsed : prev));
      } catch {
        // ignore corrupt draft
      }
    }

    setParkedCarts(
      parkedRows
        .filter((r) => r.id !== ACTIVE_DRAFT_CART_ID)
        .map((r) => ({
          id: r.id,
          label: r.label,
          lines: JSON.parse(r.payload_json) as CartLine[],
          updatedAt: r.updated_at,
        })),
    );

    setActiveShiftId(openShift?.id ?? null);
    setRecentSales(
      salesRows.map((s) => ({
        id: s.id,
        number: s.number,
        totalUgx: s.total,
        status: s.status,
        createdAt: s.created_at,
      })),
    );
  }, []);

  useEffect(() => {
    void loadPosState();
  }, [loadPosState, catalogVersion]);

  // Persist active draft cart to SQLite on every mutation (power-cut safe per PLAN §4.1)
  const persistActiveDraft = useCallback(async (lines: CartLine[]) => {
    try {
      const { db, deviceId } = await getAppLedger();
      if (lines.length === 0) {
        await db.deleteFrom('parked_carts').where('id', '=', ACTIVE_DRAFT_CART_ID).execute();
      } else {
        const nowIso = new Date().toISOString();
        await db
          .insertInto('parked_carts')
          .values({
            id: ACTIVE_DRAFT_CART_ID,
            label: 'Active Draft',
            branch_id: 'br-main',
            device_id: deviceId,
            payload_json: JSON.stringify(lines),
            updated_at: nowIso,
          })
          .onConflict((oc) =>
            oc.column('id').doUpdateSet({
              payload_json: JSON.stringify(lines),
              updated_at: nowIso,
            }),
          )
          .execute();
      }
    } catch {
      // Non-fatal during initial boot
    }
  }, []);

  const updateCart = useCallback(
    (updater: (prev: CartLine[]) => CartLine[]) => {
      setCart((prev) => {
        const next = updater(prev);
        void persistActiveDraft(next);
        return next;
      });
    },
    [persistActiveDraft],
  );

  // Live search on query change
  useEffect(() => {
    const { query: cleanQ } = parseQtyPrefixedSearch(query);
    if (!cleanQ) {
      setHits([]);
      setSelectedHitIdx(0);
      return;
    }
    const res = searchIndexRef.current.search(cleanQ, 8);
    setHits(res);
    setSelectedHitIdx(0);
  }, [query, productsById]);

  const addProductToCart = useCallback(
    (productId: string, qty = 1, overrideBatchId?: string) => {
      setSafetyAlert(null);
      setStatusBanner(null);
      const prod = productsById.get(productId);
      if (!prod) {
        setSafetyAlert(`Product not found: ${productId}`);
        return;
      }

      const defaultUnit = prod.units[0] ?? {
        level: 'unit',
        name: 'Unit',
        baseQty: 1,
        sellPriceUgx: 0,
        splittable: true,
      };
      const requestedBase = baseQty(qty * defaultUnit.baseQty);
      const todayIso = toKampalaIsoDate(Date.now());

      const pushLine = (
        batchId: string | null,
        batchNo: string | null,
        expiryDate: string | null,
        costBaseUgx: number,
        unallocatedNegative: boolean,
      ) => {
        updateCart((prev) => [
          ...prev,
          {
            lineKey: `${productId}-${generateUlid()}`,
            productId: prod.id,
            brandName: prod.brandName,
            strengthLabel: prod.strengthValue
              ? `${prod.strengthValue} ${prod.strengthUnit}`.trim()
              : '',
            dosageForm: prod.dosageForm,
            unitLevel: defaultUnit.level,
            unitName: defaultUnit.name,
            unitBaseQty: defaultUnit.baseQty,
            unitPriceUgx: defaultUnit.sellPriceUgx,
            qty,
            discountUgx: 0,
            batchId,
            batchNo,
            expiryDate,
            costBaseUgx,
            dosageShorthand: '',
            labelInstructions: null,
            unallocatedNegative,
          },
        ]);
        setQuery('');
        searchInputRef.current?.focus();
      };

      try {
        const fefo = selectFefoBatches(prod.batches, requestedBase, todayIso, {
          ...(overrideBatchId ? { overrideBatchId } : {}),
        });

        const firstAlloc = fefo.allocations[0];
        if (firstAlloc && (fefo.shortfallBase as number) === 0) {
          pushLine(
            firstAlloc.batchId,
            firstAlloc.batchNo,
            firstAlloc.expiryDate,
            firstAlloc.costPerBaseUnit as number,
            false,
          );
          return;
        }

        // Insufficient sellable stock: check if only expired/blocked stock exists vs zero stock
        const hasAnyBatches = prod.batches.length > 0;
        const hasOnlyBlockedStock =
          hasAnyBatches &&
          prod.batches.every((b) => {
            const c = checkBatchSellable(b, todayIso);
            return !c.sellable && c.reason !== 'empty';
          });
        if (hasOnlyBlockedStock) {
          setSafetyAlert(
            `Blocked: all stock of ${prod.brandName} is expired, recalled, quarantined, or damaged.`,
          );
          return;
        }

        // Negative-stock handling per pos.allowNegativeStock = 'pin_override' (Q06)
        if (DEFAULT_POS_SETTINGS.allowNegativeStock === 'pin_override') {
          setPinInput('');
          setPinReason('');
          setPinError(null);
          setPinPrompt({
            title: 'Manager PIN Required — Negative Stock',
            detail: `${prod.brandName} has insufficient sellable stock (short by ${String(fefo.shortfallBase)} base units). Enter manager PIN to sell as unallocated negative stock (reconciled on next GRN).`,
            onApprove: () => {
              pushLine(null, 'UNALLOCATED', null, 0, true);
            },
          });
        } else {
          setSafetyAlert(`Out of stock: ${prod.brandName}`);
        }
      } catch (err) {
        setSafetyAlert(err instanceof Error ? err.message : String(err));
      }
    },
    [productsById, updateCart],
  );

  const handleBarcodeOrGs1Scan = useCallback(
    (raw: string) => {
      setSafetyAlert(null);
      try {
        const parsed = parseScanInput(raw);
        const todayIso = toKampalaIsoDate(Date.now());

        if (parsed.kind === 'gs1') {
          // Match product by GTIN-14 or derived EAN-13
          const prodId =
            (parsed.gtin14 ? barcodeToProductId.get(parsed.gtin14) : undefined) ??
            (parsed.ean13 ? barcodeToProductId.get(parsed.ean13) : undefined);

          if (!prodId) {
            setSafetyAlert(`Unknown GS1 GTIN: ${parsed.gtin14 ?? raw}`);
            return;
          }

          // Hard patient-safety expiry check directly from GS1 AI(17)
          if (parsed.expiryDateIso && parsed.expiryDateIso < todayIso) {
            setSafetyAlert(
              `SAFETY BLOCK: Scanned pack (Batch ${parsed.batchNo ?? 'unknown'}) expired on ${formatExpiryMmYyyy(parsed.expiryDateIso)} (${parsed.expiryDateIso}). Cannot be sold.`,
            );
            return;
          }

          const prod = productsById.get(prodId);
          const matchedBatch = parsed.batchNo
            ? prod?.batches.find((b) => b.batchNo === parsed.batchNo)
            : undefined;

          if (matchedBatch) {
            const check = checkBatchSellable(matchedBatch, todayIso);
            if (!check.sellable && check.reason !== 'empty') {
              setSafetyAlert(
                `SAFETY BLOCK: Batch ${matchedBatch.batchNo} cannot be sold (${check.reason}).`,
              );
              return;
            }
          }

          addProductToCart(prodId, 1, matchedBatch?.id);
          return;
        }

        const prodId = barcodeToProductId.get(parsed.code);
        if (!prodId) {
          setSafetyAlert(`Barcode not found in catalogue: ${parsed.code}`);
          return;
        }
        addProductToCart(prodId, 1);
      } catch (err) {
        setSafetyAlert(err instanceof Error ? err.message : String(err));
      }
    },
    [barcodeToProductId, productsById, addProductToCart],
  );

  // Attach global HID barcode scanner listener
  useEffect(() => {
    return attachHidScannerListener({
      onScan: (raw) => {
        handleBarcodeOrGs1Scan(raw);
      },
    });
  }, [handleBarcodeOrGs1Scan]);

  const subtotalUgx = useMemo(
    () => ugx(cart.reduce((sum, l) => sum + l.qty * l.unitPriceUgx, 0)),
    [cart],
  );
  const discountUgx = useMemo(() => ugx(cart.reduce((sum, l) => sum + l.discountUgx, 0)), [cart]);

  const tenderSummary = useMemo(
    () => calculateTenderSummary(subtotalUgx, discountUgx, payments, roundingStep),
    [subtotalUgx, discountUgx, payments, roundingStep],
  );

  const completeSale = useCallback(
    async (explicitPayments?: TenderPaymentLine[]) => {
      if (cart.length === 0 || submittingSale) return;
      const effectivePayments = explicitPayments ?? payments;
      const summary = calculateTenderSummary(
        subtotalUgx,
        discountUgx,
        effectivePayments,
        roundingStep,
      );
      if (!summary.isSettled) {
        setSafetyAlert(`Payment short by ${formatUgx(summary.shortfallUgx)}`);
        return;
      }

      setSubmittingSale(true);
      setSafetyAlert(null);
      try {
        const { bus, deviceId } = await getAppLedger();
        const nowMs = Date.now();
        const createdAt = new Date(nowMs).toISOString();
        const saleId = `sale-${generateUlid(nowMs)}`;
        const receiptNumber = `RCP-${deviceId.slice(-4).toUpperCase()}-${String(nowMs).slice(-6)}`;

        await bus.dispatch(
          {
            type: 'sale.completed',
            payload: {
              saleId,
              number: receiptNumber,
              channel: 'retail',
              cashierId: 'usr-cashier',
              shiftId: activeShiftId,
              subtotalUgx: summary.subtotalUgx as number,
              discountUgx: summary.discountUgx as number,
              taxUgx: 0,
              totalUgx: summary.payableTotalUgx as number,
              roundingUgx: summary.roundingDeltaUgx as number,
              createdAt,
              lines: cart.map((l) => ({
                lineId: `sl-${generateUlid(nowMs)}`,
                productId: l.productId,
                batchId: l.batchId,
                movementId: `mov-${generateUlid(nowMs)}`,
                unitLevel: l.unitLevel,
                qty: l.qty,
                qtyBase: l.qty * l.unitBaseQty,
                unitPriceUgx: l.unitPriceUgx,
                discountUgx: l.discountUgx,
                costBaseUgx: l.costBaseUgx,
                labelInstructions: l.labelInstructions,
              })),
              payments: effectivePayments.map((p) => ({
                paymentId: `pay-${generateUlid(nowMs)}`,
                method: p.method,
                amountUgx: p.amountUgx as number,
                ref: p.ref ?? null,
              })),
            },
          },
          {
            tenantId: 'ten-local',
            branchId: 'br-main',
            deviceId,
            actorUserId: 'usr-cashier',
            nowMs,
          },
        );

        // Non-blocking background print
        const receiptDoc: ReceiptDocument = {
          tradingName: tenant.tradingName,
          legalName: tenant.legalName,
          address: tenant.address,
          tin: null, // Pilot has no TIN
          receiptNumber,
          issuedAtIso: createdAt,
          cashierName: 'Counter Cashier',
          lines: cart.map((l) => ({
            name: `${l.brandName} ${l.strengthLabel}`.trim(),
            qty: l.qty,
            unitLabel: l.unitName,
            unitPriceUgx: l.unitPriceUgx,
            lineTotalUgx: l.qty * l.unitPriceUgx - l.discountUgx,
            labelInstructions: l.labelInstructions,
          })),
          subtotalUgx: summary.subtotalUgx as number,
          discountUgx: summary.discountUgx as number,
          roundingUgx: summary.roundingDeltaUgx as number,
          totalUgx: summary.payableTotalUgx as number,
          payments: effectivePayments.map((p) => ({
            method: p.method,
            amountUgx: p.amountUgx as number,
            ref: p.ref ?? null,
          })),
          changeUgx: summary.changeDueUgx as number,
        };
        const job = printQueueRef.current.enqueue(receiptDoc);
        setLastPrintJob(job);

        setCart([]);
        await persistActiveDraft([]);
        setPayments([]);
        setTenderOpen(false);
        setStatusBanner(
          `Sale ${receiptNumber} completed (${formatUgx(summary.payableTotalUgx)}) · Change: ${formatUgx(summary.changeDueUgx)}`,
        );
        await loadPosState();
        onCatalogMutated();
        searchInputRef.current?.focus();
      } catch (err) {
        setSafetyAlert(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmittingSale(false);
      }
    },
    [
      cart,
      submittingSale,
      payments,
      subtotalUgx,
      discountUgx,
      roundingStep,
      activeShiftId,
      tenant,
      persistActiveDraft,
      loadPosState,
      onCatalogMutated,
    ],
  );

  const parkCurrentCart = useCallback(async () => {
    if (cart.length === 0) return;
    const { db, deviceId } = await getAppLedger();
    const id = `park-${generateUlid()}`;
    const label = `Customer #${String(parkedCarts.length + 1)} (${String(cart.length)} items)`;
    await db
      .insertInto('parked_carts')
      .values({
        id,
        label,
        branch_id: 'br-main',
        device_id: deviceId,
        payload_json: JSON.stringify(cart),
        updated_at: new Date().toISOString(),
      })
      .execute();
    setCart([]);
    await persistActiveDraft([]);
    await loadPosState();
    setStatusBanner(`Parked cart: ${label}`);
    searchInputRef.current?.focus();
  }, [cart, parkedCarts.length, persistActiveDraft, loadPosState]);

  const resumeParkedCart = useCallback(
    async (parked: ParkedCartRecord) => {
      const { db } = await getAppLedger();
      await db.deleteFrom('parked_carts').where('id', '=', parked.id).execute();
      updateCart(() => parked.lines);
      await loadPosState();
      searchInputRef.current?.focus();
    },
    [updateCart, loadPosState],
  );

  const cycleLineUnit = useCallback(
    (lineIdx: number) => {
      updateCart((prev) =>
        prev.map((line, idx) => {
          if (idx !== lineIdx) return line;
          const prod = productsById.get(line.productId);
          if (!prod || prod.units.length <= 1) return line;
          const curIdx = prod.units.findIndex((u) => u.level === line.unitLevel);
          const nextUnit = prod.units[(curIdx + 1) % prod.units.length];
          if (!nextUnit) return line;
          return {
            ...line,
            unitLevel: nextUnit.level,
            unitName: nextUnit.name,
            unitBaseQty: nextUnit.baseQty,
            unitPriceUgx: nextUnit.sellPriceUgx,
          };
        }),
      );
    },
    [productsById, updateCart],
  );

  // Global POS keyboard shortcuts (PLAN §4.3)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (pinPrompt || shiftModalOpen) return;

      if (e.key === 'F4') {
        e.preventDefault();
        void parkCurrentCart();
      } else if (e.key === 'F8') {
        e.preventDefault();
        if (cart.length > 0) setTenderOpen(true);
      } else if (e.key === 'F9') {
        e.preventDefault();
        if (cart.length > 0) {
          const exactSummary = calculateTenderSummary(subtotalUgx, discountUgx, [], roundingStep);
          void completeSale([{ method: 'cash', amountUgx: exactSummary.payableTotalUgx }]);
        }
      } else if (e.key === 'F10') {
        e.preventDefault();
        if (cart.length > 0) {
          setTenderOpen(true);
          const exactSummary = calculateTenderSummary(subtotalUgx, discountUgx, [], roundingStep);
          setMomoAmountStr(String(exactSummary.payableTotalUgx));
        }
      } else if (e.key === 'Tab' && !tenderOpen && cart.length > 0) {
        e.preventDefault();
        cycleLineUnit(Math.min(selectedLineIdx, cart.length - 1));
      } else if (e.key === 'Escape') {
        if (tenderOpen) {
          setTenderOpen(false);
          searchInputRef.current?.focus();
        } else if (query) {
          setQuery('');
        }
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    pinPrompt,
    shiftModalOpen,
    tenderOpen,
    cart.length,
    subtotalUgx,
    discountUgx,
    roundingStep,
    selectedLineIdx,
    query,
    parkCurrentCart,
    completeSale,
    cycleLineUnit,
  ]);

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedHitIdx((i) => Math.min(Math.max(hits.length - 1, 0), i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedHitIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const trimmed = query.trim();
      if (!trimmed) return;

      // Direct barcode or GS1 DataMatrix entry
      if (
        barcodeToProductId.has(trimmed) ||
        trimmed.startsWith('(01)') ||
        trimmed.startsWith(']d2')
      ) {
        handleBarcodeOrGs1Scan(trimmed);
        setQuery('');
        return;
      }

      const { qty } = parseQtyPrefixedSearch(trimmed);
      const top = hits[selectedHitIdx] ?? hits[0];
      if (top) {
        addProductToCart(top.productId, qty);
      }
    }
  };

  const suggestAlternative = (productId: string) => {
    const target = productsById.get(productId);
    if (!target) return;
    const alt = [...productsById.values()].find(
      (p) =>
        p.id !== target.id &&
        p.totalSellableBase > 0 &&
        p.genericId !== null &&
        p.genericId === target.genericId &&
        p.dosageForm === target.dosageForm,
    );
    if (alt) {
      setQuery(alt.brandName);
      setStatusBanner(`Alternative in stock: ${alt.brandName} (${alt.genericName})`);
    } else {
      setStatusBanner(
        `No in-stock alternative found for ${target.genericName || target.brandName}`,
      );
    }
  };

  const openShiftModal = async () => {
    setShiftModalOpen(true);
    if (activeShiftId) {
      const { db } = await getAppLedger();
      setZReport(await computeShiftZReport(db, activeShiftId));
    } else {
      setZReport(null);
    }
  };

  const handleOpenShift = async () => {
    const floatAmt = Number(openingFloatStr);
    if (!Number.isSafeInteger(floatAmt) || floatAmt < 0) return;
    const { bus, db, deviceId } = await getAppLedger();
    const shiftId = `shift-${generateUlid()}`;
    await bus.dispatch(
      {
        type: 'shift.opened',
        payload: {
          shiftId,
          userId: 'usr-cashier',
          openingFloatUgx: floatAmt,
          openedAt: new Date().toISOString(),
        },
      },
      { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: 'usr-cashier' },
    );
    setActiveShiftId(shiftId);
    setZReport(await computeShiftZReport(db, shiftId));
    await loadPosState();
  };

  const handleCloseShift = async () => {
    if (!activeShiftId || !zReport) return;
    const counted = Number(countedCashStr);
    if (!Number.isSafeInteger(counted) || counted < 0) return;
    const { bus, db, deviceId } = await getAppLedger();
    await bus.dispatch(
      {
        type: 'shift.closed',
        payload: {
          shiftId: activeShiftId,
          closedAt: new Date().toISOString(),
          countedCashUgx: counted,
          expectedCashUgx: zReport.expectedCashUgx as number,
        },
      },
      { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: 'usr-cashier' },
    );
    setZReport(await computeShiftZReport(db, activeShiftId));
    setActiveShiftId(null);
    await loadPosState();
  };

  const requestVoidSale = (sale: RecentSaleRecord) => {
    setPinInput('');
    setPinReason('');
    setPinError(null);
    setPinPrompt({
      title: `Manager PIN — Void Sale ${sale.number}`,
      detail: `Restores stock for ${sale.number} (${formatUgx(ugx(sale.totalUgx))}).`,
      requireReason: true,
      onApprove: async (reason) => {
        const { bus, db, deviceId } = await getAppLedger();
        const lines = await db
          .selectFrom('sale_lines')
          .selectAll()
          .where('sale_id', '=', sale.id)
          .execute();
        await bus.dispatch(
          {
            type: 'sale.voided',
            payload: {
              voidId: `void-${generateUlid()}`,
              originalSaleId: sale.id,
              reason: reason || 'Cashier void',
              voidedAt: new Date().toISOString(),
              lines: lines
                .filter((l) => l.batch_id !== null)
                .map((l) => ({
                  movementId: `mov-void-${generateUlid()}`,
                  batchId: l.batch_id ?? '',
                  productId: l.product_id,
                  qtyBase: l.qty_base,
                })),
            },
          },
          {
            tenantId: 'ten-local',
            branchId: 'br-main',
            deviceId,
            actorUserId: 'usr-cashier',
            approverUserId: 'usr-manager',
          },
        );
        await loadPosState();
        if (activeShiftId) {
          setZReport(await computeShiftZReport(db, activeShiftId));
        }
        setStatusBanner(`Voided sale ${sale.number}`);
      },
    });
  };

  return (
    <div className="space-y-4">
      {/* Shortcut & Shift Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-600 shadow-xs">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-semibold text-slate-900 mr-1">Retail Counter POS</h2>
          <span>
            <kbd className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold">Enter</kbd>{' '}
            Add
          </span>
          <span>
            <kbd className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold">Tab</kbd>{' '}
            Cycle Unit
          </span>
          <span>
            <kbd className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold">F4</kbd>{' '}
            Park
          </span>
          <span>
            <kbd className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold">F8</kbd>{' '}
            Tender
          </span>
          <span>
            <kbd className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold">F9</kbd>{' '}
            Exact Cash
          </span>
          <span>
            <kbd className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold">F10</kbd>{' '}
            MoMo
          </span>
        </div>
        <div className="flex items-center gap-2">
          {lastPrintJob && (
            <span data-testid="print-status" className="text-teal-700 font-medium">
              Receipt {lastPrintJob.receiptNumber}: {lastPrintJob.status}
            </span>
          )}
          <button
            type="button"
            data-testid="shift-zreport-btn"
            onClick={() => {
              void openShiftModal();
            }}
            className="rounded-lg border border-slate-300 px-3 py-1 font-medium text-slate-800 hover:bg-slate-50"
          >
            {activeShiftId ? 'Shift Open · Z-Report' : 'Open Shift / Z-Report'}
          </button>
        </div>
      </div>

      {/* Alerts */}
      {safetyAlert && (
        <div
          role="alert"
          data-testid="pos-safety-alert"
          className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm font-medium text-red-800"
        >
          {safetyAlert}
        </div>
      )}
      {statusBanner && (
        <div
          data-testid="pos-status-banner"
          className="rounded-xl border border-teal-200 bg-teal-50 px-4 py-2.5 text-sm text-teal-900"
        >
          {statusBanner}
        </div>
      )}

      {/* Parked Carts Tabs */}
      {parkedCarts.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-slate-500">Parked:</span>
          {parkedCarts.map((pc) => (
            <button
              key={pc.id}
              type="button"
              data-testid={`parked-cart-${pc.id}`}
              onClick={() => {
                void resumeParkedCart(pc);
              }}
              className="rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100"
            >
              {pc.label}
            </button>
          ))}
        </div>
      )}

      {/* Main POS Grid: Search + Cart */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Search Column */}
        <section className="lg:col-span-5 rounded-xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
          <label
            htmlFor="pos-search"
            className="block text-xs font-semibold uppercase text-slate-500"
          >
            Search Drug / Scan Barcode (e.g. &ldquo;3*amox&rdquo;, &ldquo;pcm&rdquo;, EAN-13)
          </label>
          <input
            ref={searchInputRef}
            id="pos-search"
            data-testid="pos-search-input"
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="Type name, generic, 3*drug, or scan…"
            className="w-full rounded-lg border-2 border-slate-300 focus:border-[var(--brand-primary)] px-3 py-2.5 text-sm outline-none"
          />

          <ul data-testid="pos-search-results" className="divide-y divide-slate-100">
            {hits.map((hit, idx) => {
              const prod = productsById.get(hit.productId);
              if (!prod) return null;
              const defaultUnit = prod.units[0];
              const oos = prod.totalSellableBase <= 0;
              return (
                <li
                  key={hit.productId}
                  className={`py-2 px-2 rounded-lg flex items-center justify-between gap-2 text-sm cursor-pointer ${
                    idx === selectedHitIdx ? 'bg-teal-50' : 'hover:bg-slate-50'
                  } ${oos ? 'opacity-60' : ''}`}
                  onClick={() => addProductToCart(prod.id, parseQtyPrefixedSearch(query).qty)}
                >
                  <div>
                    <div className="font-medium text-slate-900">
                      {prod.brandName}{' '}
                      {prod.strengthValue && (
                        <span className="text-slate-600 font-normal">
                          {prod.strengthValue}
                          {prod.strengthUnit}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500">
                      {prod.genericName} · {prod.dosageForm} ·{' '}
                      {oos ? 'Out of stock' : `${String(prod.totalSellableBase)} base in stock`}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-mono font-semibold text-slate-800">
                      {formatUgx(ugx(defaultUnit?.sellPriceUgx ?? 0))}
                    </div>
                    {oos && (
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          suggestAlternative(prod.id);
                        }}
                        className="text-xs text-teal-700 underline"
                      >
                        Suggest alternative
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        {/* Cart Column */}
        <section className="lg:col-span-7 rounded-xl border border-slate-200 bg-white p-4 shadow-xs flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center justify-between border-b border-slate-100 pb-2 mb-3">
              <h2 className="text-base font-semibold text-slate-900">
                Active Cart ({cart.length})
              </h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="park-cart-btn"
                  disabled={cart.length === 0}
                  onClick={() => {
                    void parkCurrentCart();
                  }}
                  className="rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 disabled:opacity-40"
                >
                  Park (F4)
                </button>
              </div>
            </div>

            {cart.length === 0 ? (
              <p className="py-8 text-center text-sm text-slate-400">
                Scan a barcode or type a medicine name to start a sale.
              </p>
            ) : (
              <ul data-testid="pos-cart-lines" className="divide-y divide-slate-100 space-y-2">
                {cart.map((line, idx) => (
                  <li
                    key={line.lineKey}
                    onClick={() => setSelectedLineIdx(idx)}
                    className={`pt-2 rounded-lg p-2 ${
                      idx === selectedLineIdx ? 'bg-slate-50' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <span className="font-medium text-slate-900">{line.brandName}</span>{' '}
                        <span className="text-xs text-slate-500">{line.strengthLabel}</span>
                        <div className="text-xs text-slate-500">
                          Batch: {line.batchNo ?? 'UNALLOCATED'}
                          {line.expiryDate ? ` · Exp ${formatExpiryMmYyyy(line.expiryDate)}` : ''}
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => cycleLineUnit(idx)}
                          className="rounded border border-slate-300 px-2 py-0.5 text-xs font-medium"
                          title="Cycle unit (Tab)"
                        >
                          {line.unitName}
                        </button>
                        <button
                          type="button"
                          aria-label="Decrease quantity"
                          onClick={() =>
                            updateCart((prev) =>
                              prev
                                .map((l, i) => (i === idx ? { ...l, qty: l.qty - 1 } : l))
                                .filter((l) => l.qty > 0),
                            )
                          }
                          className="rounded border border-slate-300 px-2 py-0.5 text-xs font-mono"
                        >
                          -
                        </button>
                        <span className="w-6 text-center font-mono text-sm font-semibold">
                          {line.qty}
                        </span>
                        <button
                          type="button"
                          aria-label="Increase quantity"
                          onClick={() =>
                            updateCart((prev) =>
                              prev.map((l, i) => (i === idx ? { ...l, qty: l.qty + 1 } : l)),
                            )
                          }
                          className="rounded border border-slate-300 px-2 py-0.5 text-xs font-mono"
                        >
                          +
                        </button>
                        <span className="w-24 text-right font-mono font-semibold text-sm">
                          {formatUgx(ugx(line.qty * line.unitPriceUgx - line.discountUgx))}
                        </span>
                      </div>
                    </div>

                    {/* Dosage shorthand row */}
                    <div className="mt-1.5 flex items-center gap-2 text-xs">
                      <input
                        type="text"
                        placeholder="Dose e.g. 1x3x5"
                        value={line.dosageShorthand}
                        onChange={(e) => {
                          const rawVal = e.target.value;
                          const parsed = parseDosageShorthand(rawVal, line.dosageForm);
                          updateCart((prev) =>
                            prev.map((l, i) =>
                              i === idx
                                ? {
                                    ...l,
                                    dosageShorthand: rawVal,
                                    labelInstructions: parsed?.instructions ?? null,
                                  }
                                : l,
                            ),
                          );
                        }}
                        className="w-28 rounded border border-slate-200 px-2 py-0.5 text-xs font-mono"
                      />
                      {line.labelInstructions && (
                        <span className="text-teal-800">{line.labelInstructions}</span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Totals & Primary Tender Actions */}
          <div className="border-t border-slate-200 pt-3 flex items-center justify-between">
            <div>
              <div className="text-xs uppercase tracking-wider text-slate-500">Cart Total</div>
              <div data-testid="cart-total" className="text-2xl font-bold font-mono text-slate-900">
                {formatUgx(subtotalUgx)}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="exact-cash-btn"
                disabled={cart.length === 0 || submittingSale}
                onClick={() => {
                  const exactSummary = calculateTenderSummary(
                    subtotalUgx,
                    discountUgx,
                    [],
                    roundingStep,
                  );
                  void completeSale([{ method: 'cash', amountUgx: exactSummary.payableTotalUgx }]);
                }}
                className="rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
              >
                Exact Cash (F9)
              </button>
              <button
                type="button"
                data-testid="open-tender-btn"
                disabled={cart.length === 0 || submittingSale}
                onClick={() => setTenderOpen(true)}
                className="rounded-lg bg-[var(--brand-primary)] px-4 py-2.5 text-sm font-semibold text-white hover:opacity-95 disabled:opacity-40"
              >
                Tender / Split (F8)
              </button>
            </div>
          </div>
        </section>
      </div>

      {/* Tender Modal */}
      {tenderOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Tender Payment"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
        >
          <div className="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-semibold">Tender Payment</h3>
              <select
                aria-label="Cash rounding step"
                value={roundingStep}
                onChange={(e) => setRoundingStep(Number(e.target.value) as UgxRoundingStep)}
                className="rounded border border-slate-300 px-2 py-1 text-xs"
              >
                <option value={0}>Rounding: None</option>
                <option value={50}>Round 50 UGX</option>
                <option value={100}>Round 100 UGX</option>
                <option value={500}>Round 500 UGX</option>
              </select>
            </div>

            <div className="rounded-lg bg-slate-50 p-3 flex items-center justify-between">
              <div>
                <div className="text-xs text-slate-500">Payable Total</div>
                <div className="text-xl font-bold font-mono">
                  {formatUgx(tenderSummary.payableTotalUgx)}
                </div>
              </div>
              <div className="text-right">
                <div className="text-xs text-slate-500">
                  {tenderSummary.isSettled ? 'Change Due' : 'Remaining'}
                </div>
                <div
                  data-testid="tender-change"
                  className={`text-xl font-bold font-mono ${
                    tenderSummary.isSettled ? 'text-emerald-700' : 'text-amber-700'
                  }`}
                >
                  {formatUgx(
                    tenderSummary.isSettled
                      ? tenderSummary.changeDueUgx
                      : tenderSummary.shortfallUgx,
                  )}
                </div>
              </div>
            </div>

            {/* Quick UGX Banknote Buttons */}
            <div>
              <div className="text-xs font-medium text-slate-600 mb-1.5">Add Cash Note</div>
              <div className="grid grid-cols-3 gap-2">
                {UGX_NOTE_DENOMINATIONS.map((note) => (
                  <button
                    key={note}
                    type="button"
                    onClick={() =>
                      setPayments((prev) => [...prev, { method: 'cash', amountUgx: note }])
                    }
                    className="rounded-lg border border-slate-300 py-2 text-xs font-mono font-semibold hover:bg-slate-50"
                  >
                    +{formatUgx(note)}
                  </button>
                ))}
              </div>
            </div>

            {/* Mobile Money Split Row */}
            <div className="grid grid-cols-12 gap-2 items-end">
              <div className="col-span-4">
                <label className="block text-xs text-slate-600 mb-1">MoMo</label>
                <select
                  value={momoMethod}
                  onChange={(e) => setMomoMethod(e.target.value as 'momo_mtn' | 'momo_airtel')}
                  className="w-full rounded border border-slate-300 px-2 py-1.5 text-xs bg-white"
                >
                  <option value="momo_mtn">MTN MoMo</option>
                  <option value="momo_airtel">Airtel Money</option>
                </select>
              </div>
              <div className="col-span-3">
                <label className="block text-xs text-slate-600 mb-1">UGX</label>
                <input
                  type="number"
                  step="1"
                  value={momoAmountStr}
                  onChange={(e) => setMomoAmountStr(e.target.value)}
                  className="w-full rounded border border-slate-300 px-2 py-1.5 text-xs font-mono"
                />
              </div>
              <div className="col-span-3">
                <label className="block text-xs text-slate-600 mb-1">Ref</label>
                <input
                  type="text"
                  value={momoRef}
                  onChange={(e) => setMomoRef(e.target.value)}
                  placeholder="TXN ID"
                  className="w-full rounded border border-slate-300 px-2 py-1.5 text-xs font-mono"
                />
              </div>
              <div className="col-span-2">
                <button
                  type="button"
                  onClick={() => {
                    const amt = Number(momoAmountStr);
                    if (!Number.isSafeInteger(amt) || amt <= 0) return;
                    setPayments((prev) => [
                      ...prev,
                      { method: momoMethod, amountUgx: ugx(amt), ref: momoRef.trim() || null },
                    ]);
                    setMomoAmountStr('');
                    setMomoRef('');
                  }}
                  className="w-full rounded bg-slate-800 py-1.5 text-xs font-semibold text-white"
                >
                  Add
                </button>
              </div>
            </div>

            {payments.length > 0 && (
              <ul className="divide-y divide-slate-100 text-xs">
                {payments.map((p, i) => (
                  <li key={`${p.method}-${String(i)}`} className="py-1 flex justify-between">
                    <span>
                      {p.method} {p.ref ? `(${p.ref})` : ''}
                    </span>
                    <span className="font-mono">{formatUgx(p.amountUgx)}</span>
                  </li>
                ))}
              </ul>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setPayments([]);
                  setTenderOpen(false);
                }}
                className="rounded-lg border border-slate-300 px-4 py-2 text-sm"
              >
                Cancel (Esc)
              </button>
              <button
                type="button"
                data-testid="complete-sale-btn"
                disabled={!tenderSummary.isSettled || submittingSale}
                onClick={() => {
                  void completeSale();
                }}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
              >
                Complete Sale
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manager PIN Prompt Modal */}
      {pinPrompt && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={pinPrompt.title}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
        >
          <div className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl space-y-3">
            <h3 className="text-base font-semibold text-slate-900">{pinPrompt.title}</h3>
            <p className="text-xs text-slate-600">{pinPrompt.detail}</p>
            {pinError && <div className="text-xs text-red-700 font-medium">{pinError}</div>}
            <input
              type="password"
              data-testid="manager-pin-input"
              placeholder="Manager PIN"
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
            />
            {pinPrompt.requireReason && (
              <input
                type="text"
                placeholder="Reason (required)"
                value={pinReason}
                onChange={(e) => setPinReason(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPinPrompt(null)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="manager-pin-approve"
                onClick={() => {
                  if (pinInput !== MANAGER_PIN) {
                    setPinError('Invalid manager PIN.');
                    return;
                  }
                  const fn = pinPrompt.onApprove;
                  const reason = pinReason.trim();
                  setPinPrompt(null);
                  void fn(reason);
                }}
                className="rounded-lg bg-[var(--brand-primary)] px-3 py-1.5 text-xs font-semibold text-white"
              >
                Approve
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Shift & Z-Report + Recent Sales Void Modal */}
      {shiftModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Shift & Z-Report"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
        >
          <div className="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-semibold">Shift &amp; Z-Report</h3>
              <button
                type="button"
                onClick={() => setShiftModalOpen(false)}
                className="text-xs text-slate-500"
              >
                Close
              </button>
            </div>

            {!activeShiftId ? (
              <div className="flex items-end gap-2">
                <div className="flex-1">
                  <label className="block text-xs text-slate-600 mb-1">Opening Float (UGX)</label>
                  <input
                    type="number"
                    step="1"
                    value={openingFloatStr}
                    onChange={(e) => setOpeningFloatStr(e.target.value)}
                    className="w-full rounded border border-slate-300 px-3 py-1.5 text-sm font-mono"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    void handleOpenShift();
                  }}
                  className="rounded-lg bg-[var(--brand-primary)] px-4 py-2 text-sm font-semibold text-white"
                >
                  Open Shift
                </button>
              </div>
            ) : (
              zReport && (
                <div className="space-y-3 text-sm">
                  <div className="grid grid-cols-2 gap-2 rounded-lg bg-slate-50 p-3 font-mono text-xs">
                    <div>Opening Float: {formatUgx(zReport.openingFloatUgx)}</div>
                    <div>Completed Sales: {zReport.completedSalesCount}</div>
                    <div>Net Sales: {formatUgx(zReport.netSalesUgx)}</div>
                    <div>Expected Cash: {formatUgx(zReport.expectedCashUgx)}</div>
                  </div>
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <label className="block text-xs text-slate-600 mb-1">
                        Counted Cash (UGX)
                      </label>
                      <input
                        type="number"
                        step="1"
                        value={countedCashStr}
                        onChange={(e) => setCountedCashStr(e.target.value)}
                        className="w-full rounded border border-slate-300 px-3 py-1.5 text-sm font-mono"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void handleCloseShift();
                      }}
                      className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white"
                    >
                      Close Shift
                    </button>
                  </div>
                </div>
              )
            )}

            {recentSales.length > 0 && (
              <div>
                <h4 className="text-xs font-semibold uppercase text-slate-500 mb-2">
                  Recent Sales
                </h4>
                <ul className="divide-y divide-slate-100 text-xs max-h-40 overflow-y-auto">
                  {recentSales.map((s) => (
                    <li key={s.id} className="py-1.5 flex items-center justify-between">
                      <span>
                        <span className="font-mono font-medium">{s.number}</span> · {s.status}
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="font-mono">{formatUgx(ugx(s.totalUgx))}</span>
                        {s.status === 'completed' && (
                          <button
                            type="button"
                            onClick={() => requestVoidSale(s)}
                            className="text-red-600 underline"
                          >
                            Void
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
