import {
  calculateTenderSummary,
  checkBatchSellable,
  computeShiftZReport,
  DEFAULT_POS_SETTINGS,
  DOSAGE_SHORTHAND_PRESETS,
  formatExpiryMmYyyy,
  formatUgx,
  generateUlid,
  nextDocumentNumber,
  parseDosageShorthand,
  parseQtyPrefixedSearch,
  parseScanInput,
  toKampalaIsoDate,
  ugx,
  UGX_NOTE_DENOMINATIONS,
  type BatchCandidate,
  type ShiftZReport,
  type TenderPaymentLine,
  type UgxRoundingStep,
  isPomRegClass,
  loadSettings,
  PHARMACIST_ON_DUTY_RULE_ID,
} from '@dawa/core';
import {
  labelDocumentsFromReceipt,
  LABEL_SIZES,
  type BackgroundPrintQueue,
  type PrintJobStatus,
  type WarningCode,
} from '@dawa/print';
import type { SearchHit } from '@dawa/search';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { batchNosEqual } from '@dawa/ingest';
import { getAppLedger } from '../db/client.js';
import { isWholesaleDraftId } from '../db/draft-ids.js';
import { useClearApproverOnUserChange, usableCarriedApprover } from '../auth/approver.js';
import { useAuth } from '../auth/context.js';
import type { ApprovalOutcome, ApprovalRequest } from '../auth/ApprovalPrompt.js';
import { actorId, requireUser } from '../auth/session.js';
import { runWithApproval } from '../auth/with-approval.js';
import { buildReceiptDocument, doseUnitWord, receiptOptionsFor } from '../print/documents.js';
import {
  loadPrintSettings,
  sanitizePrintSettings,
  savePrintSettings,
  type LabelMode,
  type PrintSettings,
} from '../print/print-settings.js';
import { DirectPrintSetup } from '../print/DirectPrintSetup.js';
import { createPrintQueue } from '../print/queue.js';
import {
  doseUnitIsBaseUnit,
  groupQtyInUnit,
  lineGroupKey,
  planRequest,
  reallocateCart,
  replaceGroups,
  requestUnitOf,
  updateGroupMeta,
} from './cart-model.js';
import { getLicenceStatus } from '../licence/store.js';
import { useTenantIdentity } from '../tenant.js';
import { attachHidScannerListener } from './hid-scanner.js';
import { getPosCatalogue } from './catalogue-app.js';
import { decodeBarcodeFromBlob } from './zxing-scanner.js';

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
  discountReason?: string | null;
  batchId: string | null;
  batchNo: string | null;
  expiryDate: string | null;
  costBaseUgx: number;
  dosageShorthand: string;
  labelInstructions: string | null;
  /** Standard label warnings for this item (default: keep out of reach of children). */
  labelWarnings?: WarningCode[];
  suggestedBaseQty?: number | null;
  unallocatedNegative: boolean;
  /** The unit the cashier asked in; FEFO may have split it into lines of another unit. */
  requestUnitLevel?: string;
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
  const tenant = useTenantIdentity();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const customerInputRef = useRef<HTMLInputElement | null>(null);
  const momoRefInputRef = useRef<HTMLInputElement | null>(null);
  const hitsQueryRef = useRef<string>('');
  // The results the search box shows, kept in step with `hitsQueryRef` in the same instant. The
  // Enter handler reads THESE, never the `hits` state: state lags a render behind the ref, and an
  // Enter in that gap saw "results are for this query" with an older list and added nothing.
  const hitsRef = useRef<SearchHit[]>([]);
  const selectedHitIdxRef = useRef(0);
  const parkSeqRef = useRef(1);

  // One print queue per tab, created on first use (never during render of a later sale).
  const printQueueRef = useRef<BackgroundPrintQueue | null>(null);
  const getPrintQueue = useCallback(() => {
    printQueueRef.current ??= createPrintQueue();
    return printQueueRef.current;
  }, []);
  const [printSettings, setPrintSettings] = useState<PrintSettings>(() => loadPrintSettings());
  const [printSetupOpen, setPrintSetupOpen] = useState(false);

  // The catalogue and its search index live at app level (`catalogue.ts`): started while the PIN
  // is typed, kept across desk switches, and refreshed only for what a sale touched.
  const catalogue = getPosCatalogue();
  const { productsById, barcodeToProductId } = useSyncExternalStore(
    catalogue.subscribe,
    catalogue.snapshot,
  );
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selectedHitIdx, setSelectedHitIdx] = useState(0);

  const [cart, setCart] = useState<CartLine[]>([]);
  const [selectedLineIdx, setSelectedLineIdx] = useState(0);
  const [parkedCarts, setParkedCarts] = useState<ParkedCartRecord[]>([]);

  // Optional customer bar (F2)
  const [customerOpen, setCustomerOpen] = useState(false);
  const [customerLabel, setCustomerLabel] = useState('');

  const [safetyAlert, setSafetyAlert] = useState<string | null>(null);
  // A scanned pack whose batch is not on record: it may be a recalled or never-received batch, so
  // the cashier decides instead of FEFO silently picking another batch (final review A, item 3).
  const [unknownBatch, setUnknownBatch] = useState<{
    productId: string;
    brandName: string;
    batchNo: string;
    stockless: boolean;
  } | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  // Print jobs of the last sale (receipt and, with a label printer, its labels), kept live.
  const [lastSaleJobs, setLastSaleJobs] = useState<{
    receipt: PrintJobStatus;
    labels: PrintJobStatus | null;
  } | null>(null);
  const [, setPrintTick] = useState(0);
  useEffect(() => getPrintQueue().subscribe(() => setPrintTick((n) => n + 1)), [getPrintQueue]);

  // Tender modal state
  const [tenderOpen, setTenderOpen] = useState(false);
  const [roundingStep, setRoundingStep] = useState<UgxRoundingStep>(
    DEFAULT_POS_SETTINGS.cashRoundingStep,
  );
  const [payments, setPayments] = useState<TenderPaymentLine[]>([]);
  const [momoMethod, setMomoMethod] = useState<'momo_mtn' | 'momo_airtel'>('momo_mtn');
  const [momoAmountStr, setMomoAmountStr] = useState('');
  const [momoRef, setMomoRef] = useState('');
  const [tenderError, setTenderError] = useState<string | null>(null);
  const [submittingSale, setSubmittingSale] = useState(false);

  // Overrides (negative stock, discounts, voids, refunds) go through the shared approval dialog:
  // no PIN is asked of someone who holds the permission; otherwise a second person approves.
  const { requestApproval, approvalOpen, service: authService, user: signedInUser } = useAuth();
  const cartApproverRef = useRef<string | null>(null);
  // A manager's approval belongs to one person's session: a user switch or lock drops it.
  useClearApproverOnUserChange(signedInUser?.id ?? null, () => {
    cartApproverRef.current = null;
  });
  const askApproval = useCallback(
    (req: ApprovalRequest, onApprove: (o: ApprovalOutcome) => Promise<void> | void) => {
      void requestApproval(req).then(async (o) => {
        if (o) await onApprove(o);
      });
    },
    [requestApproval],
  );
  // An approval given for one cart never carries over to the next customer.
  useEffect(() => {
    if (cart.length === 0) cartApproverRef.current = null;
  }, [cart.length]);

  // Shift & Z-report state
  const [activeShiftId, setActiveShiftId] = useState<string | null>(null);
  // False until the first read of the shift: the till must not decide "no shift is open" before then.
  const [viewReady, setViewReady] = useState(false);
  // Set when the first read of the shift failed: the button then offers a retry instead of hanging.
  const [viewError, setViewError] = useState<string | null>(null);
  // A refused open-shift, shown inside the shift dialog (it covers the page behind it).
  const [shiftError, setShiftError] = useState<string | null>(null);
  const [shiftModalOpen, setShiftModalOpen] = useState(false);
  const [openingFloatStr, setOpeningFloatStr] = useState('50000');
  const [countedCashStr, setCountedCashStr] = useState('');
  const [zReport, setZReport] = useState<ShiftZReport | null>(null);
  const [recentSales, setRecentSales] = useState<RecentSaleRecord[]>([]);

  // Include the approval dialog in the idle guard so SW updates never fire during PIN dialogs
  useEffect(() => {
    onCartActiveChange(cart.length > 0 || tenderOpen || shiftModalOpen || approvalOpen);
  }, [cart.length, tenderOpen, shiftModalOpen, approvalOpen, onCartActiveChange]);

  /**
   * What belongs to THIS screen and is cheap: parked carts, the open shift, the last sales, and the
   * draft cart restored against today's stock. The catalogue itself is the app-level store's job.
   */
  const readPosView = useCallback(async () => {
    const { db, deviceId } = await getAppLedger();
    const [parkedRows, openShift, salesRows] = await Promise.all([
      db
        .selectFrom('parked_carts')
        .selectAll()
        .orderBy('updated_at', 'desc')
        .execute()
        .then((rows) => rows.filter((r) => !isWholesaleDraftId(r.id))),
      db
        .selectFrom('shifts')
        .selectAll()
        .where('status', '=', 'open')
        .where('device_id', '=', deviceId)
        .orderBy('opened_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      db
        .selectFrom('sales')
        .selectAll()
        .where('channel', '=', 'retail')
        .orderBy('created_at', 'desc')
        .limit(10)
        .execute(),
    ]);
    return { parkedRows, openShift, salesRows };
  }, []);

  /** The parts of the view that do not need the catalogue: the shift, parked carts, last sales. */
  const applyPosView = useCallback((view: Awaited<ReturnType<typeof readPosView>>) => {
    const { parkedRows, openShift, salesRows } = view;
    const nonDraftParked = parkedRows
      .filter((r) => r.id !== ACTIVE_DRAFT_CART_ID)
      .map((r) => ({
        id: r.id,
        label: r.label,
        lines: JSON.parse(r.payload_json) as CartLine[],
        updatedAt: r.updated_at,
      }));
    setParkedCarts(nonDraftParked);
    parkSeqRef.current = Math.max(parkSeqRef.current, nonDraftParked.length + 1);

    setActiveShiftId(openShift?.id ?? null);
    // From here on the till knows whether a shift is open (until then F9 waits, never guesses)
    setViewReady(true);
    setViewError(null);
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

  /**
   * The saved draft cart, restored against today's stock, expiry and prices (needs the catalogue).
   * Once per mount, when the screen opens: the draft is what a restart or a desk switch left behind.
   * Later view refreshes (after a shift, a sale, a park) must never restore it: such a read can be
   * queued behind other database work and arrive after the sale it predates, which would put the
   * sold cart back on screen.
   */
  const draftRestoredRef = useRef(false);
  const restoreDraft = useCallback(
    (view: Awaited<ReturnType<typeof readPosView>> | null) => {
      if (!view || draftRestoredRef.current) return;
      draftRestoredRef.current = true;
      const draftRow = view.parkedRows.find((r) => r.id === ACTIVE_DRAFT_CART_ID);
      if (!draftRow) return;
      try {
        const parsed = JSON.parse(draftRow.payload_json) as CartLine[];
        const current = catalogue.snapshot().productsById;
        // A restored cart is checked against today's stock, expiry and prices (final review A, 5)
        const re = reallocateCart(
          parsed,
          current,
          toKampalaIsoDate(Date.now()),
          () => `restored-${generateUlid()}`,
        );
        setCart((prev) => (prev.length === 0 ? re.cart : prev));
        if (re.changed) {
          setStatusBanner(
            'Stock or prices changed since this cart was saved: its batches were checked again.',
          );
        }
      } catch {
        // ignore corrupt draft
      }
    },
    [catalogue],
  );

  const loadPosView = useCallback(async () => {
    applyPosView(await readPosView());
  }, [readPosView, applyPosView]);

  /** After a catalogue edit, a void or a refund: read everything again, then this screen's view. */
  const reloadEverything = useCallback(async () => {
    await catalogue.reloadAll();
    await loadPosView();
  }, [catalogue, loadPosView]);

  // On mount and when the catalogue was edited: make sure the app-level catalogue is current. When
  // it was loaded at start-up (behind the PIN screen) and nothing was edited, this is instant.
  useEffect(() => {
    void (async () => {
      // The shift is read at once, in parallel with the catalogue: a slow catalogue reload must
      // never leave the till believing that no shift is open.
      const viewRead = readPosView();
      void viewRead.then(applyPosView).catch((err: unknown) => {
        setViewError(err instanceof Error ? err.message : String(err));
      });
      await catalogue.ensureCurrent(catalogVersion);
      restoreDraft(await viewRead.catch(() => null));
    })();
  }, [catalogue, readPosView, applyPosView, restoreDraft, catalogVersion]);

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

  // The cart as it is right now, for async work that must not act on a copy taken earlier.
  const cartRef = useRef(cart);
  useEffect(() => {
    cartRef.current = cart;
  }, [cart]);

  // Live async search via Web Worker on query change
  useEffect(() => {
    const { query: cleanQ } = parseQtyPrefixedSearch(query);
    if (!cleanQ) {
      hitsQueryRef.current = '';
      hitsRef.current = [];
      selectedHitIdxRef.current = 0;
      setHits([]);
      setSelectedHitIdx(0);
      return;
    }
    let cancelled = false;
    void catalogue.search(cleanQ, 8).then((res) => {
      if (!cancelled) {
        hitsQueryRef.current = cleanQ;
        hitsRef.current = res;
        selectedHitIdxRef.current = 0;
        setHits(res);
        setSelectedHitIdx(0);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [query, productsById, catalogue]);

  const addProductToCart = useCallback(
    (
      productId: string,
      qty = 1,
      overrideBatchId?: string,
      options?: {
        targetUnitLevel?: string;
        /** Rebuild every line of these requests (all lines of the product for "Set qty"). */
        replaceKeys?: string[];
        /** A request that already carries a no-stock line keeps that approval when it shrinks. */
        keepNegativeApproval?: boolean;
      },
    ) => {
      setSafetyAlert(null);
      setStatusBanner(null);
      const prod = productsById.get(productId);
      if (!prod) {
        setSafetyAlert(`Product not found: ${productId}`);
        return;
      }

      const targetUnit = (options?.targetUnitLevel
        ? prod.units.find((u) => u.level === options.targetUnitLevel)
        : undefined) ??
        prod.units[0] ?? {
          level: 'unit',
          name: 'Unit',
          baseQty: 1,
          sellPriceUgx: 0,
          splittable: true,
        };

      const replaceKeys = options?.replaceKeys ?? [];
      const replaced = cart.filter((l) => replaceKeys.includes(lineGroupKey(l)));
      const existingAllocations = cart
        .filter((l) => l.productId === productId && !replaceKeys.includes(lineGroupKey(l)))
        .map((l) => ({ batchId: l.batchId, qtyBase: l.qty * l.unitBaseQty }));
      const todayIso = toKampalaIsoDate(Date.now());

      const applyLines = (newLines: CartLine[]) => {
        updateCart((prev) => replaceGroups(prev, replaceKeys, newLines));
        if (replaceKeys.length === 0) {
          setQuery('');
          searchInputRef.current?.focus();
        }
      };

      try {
        const plan = planRequest({
          prod,
          targetUnit,
          qty,
          existing: existingAllocations,
          asOfIso: todayIso,
          overrideBatchId,
          preserved: replaced[0],
          carriedDiscountUgx: replaced.reduce((a, l) => a + l.discountUgx, 0),
          carriedDiscountReason: replaced.find((l) => l.discountUgx > 0)?.discountReason ?? null,
          lineKey: () => `${productId}-${generateUlid()}`,
        });

        // Full FEFO allocation, including multi-batch splits (never truncated to the first batch)
        if (plan.shortfallBase === 0 && plan.lines.length > 0) {
          applyLines(plan.lines);
          return;
        }

        // Check if all existing batches are hard-blocked (expired/recalled/quarantined/damaged)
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
          if (options?.keepNegativeApproval && replaced.some((l) => l.unallocatedNegative)) {
            applyLines(plan.lines);
            return;
          }
          askApproval(
            {
              permission: 'stock.negative_override',
              title: 'Manager PIN Required — Negative Stock',
              detail: `${prod.brandName} has insufficient sellable stock (short by ${String(plan.shortfallBase)} base units). Approve selling it as unallocated negative stock (reconciled on next GRN).`,
            },
            (approval) => {
              cartApproverRef.current = approval.approverUserId ?? cartApproverRef.current;
              applyLines(plan.lines);
            },
          );
        } else {
          setSafetyAlert(`Out of stock: ${prod.brandName}`);
        }
      } catch (err) {
        setSafetyAlert(err instanceof Error ? err.message : String(err));
      }
    },
    [cart, productsById, updateCart, askApproval],
  );

  const handleBarcodeOrGs1Scan = useCallback(
    (raw: string) => {
      setSafetyAlert(null);
      setUnknownBatch(null);
      try {
        const parsed = parseScanInput(raw);
        const todayIso = toKampalaIsoDate(Date.now());

        if (parsed.kind === 'gs1') {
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
            ? prod?.batches.find((b) => batchNosEqual(b.batchNo, parsed.batchNo ?? ''))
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

          if (parsed.batchNo && (!matchedBatch || (matchedBatch.qtyBase as number) <= 0)) {
            setUnknownBatch({
              productId: prodId,
              brandName: prod?.brandName ?? prodId,
              batchNo: parsed.batchNo,
              stockless: Boolean(matchedBatch),
            });
            return;
          }

          // Only override FEFO when the scanned batch actually has local stock > 0
          const usableOverrideId =
            matchedBatch && (matchedBatch.qtyBase as number) > 0 ? matchedBatch.id : undefined;
          addProductToCart(prodId, 1, usableOverrideId);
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

  /** Every sale lands in a shift's Z-report (final review A, item 6): no shift, no payment. */
  const ensureShiftOpen = useCallback((): boolean => {
    if (activeShiftId) return true;
    setTenderOpen(false);
    if (!viewReady) {
      // The till has not finished reading its shift: wait, never offer to open a second one.
      setStatusBanner(
        viewError
          ? `The till could not read its shift (${viewError}). Press "Retry shift check" and try again.`
          : 'The till is still loading its shift. Try again in a moment.',
      );
      return false;
    }
    setSafetyAlert('Open a shift before taking payment, so the sale is counted in a Z-report.');
    setShiftModalOpen(true);
    return false;
  }, [activeShiftId, viewReady, viewError]);

  const completeSale = useCallback(
    async (explicitPayments?: TenderPaymentLine[]) => {
      if (cart.length === 0 || submittingSale) return;
      if (!ensureShiftOpen()) return;
      const effectivePayments = explicitPayments ?? payments;
      const summary = calculateTenderSummary(
        subtotalUgx,
        discountUgx,
        effectivePayments,
        roundingStep,
      );
      if (!summary.isSettled) {
        setTenderError(`Payment short by ${formatUgx(summary.shortfallUgx)}`);
        return;
      }

      // Only cash gives change: a mobile money or card amount above the total would leave change
      // that no drawer holds and skew the Z-report (final review A, item 13).
      const nonCashUgx = effectivePayments
        .filter((p) => p.method !== 'cash')
        .reduce((a, p) => a + (p.amountUgx as number), 0);
      if (nonCashUgx > (summary.payableTotalUgx as number)) {
        setTenderError(
          `Mobile money, card or credit (${formatUgx(ugx(nonCashUgx))}) is more than the total: lower it to ${formatUgx(summary.payableTotalUgx)} or less and pay the rest in cash.`,
        );
        return;
      }

      setSubmittingSale(true);
      setSafetyAlert(null);
      setTenderError(null);
      try {
        const { db, bus, deviceId } = await getAppLedger();
        const nowMs = Date.now();
        const createdAt = new Date(nowMs).toISOString();
        const saleId = `sale-${generateUlid(nowMs)}`;
        const receiptNumber = await nextDocumentNumber(db, 'RCP', deviceId);

        const hasManagerApproval = cart.some((l) => l.discountUgx > 0 || l.unallocatedNegative);
        const cashier = requireUser();

        // Pharmacist on duty (owner setting, default off). Off: no prompt, nothing recorded. Warn:
        // ask once before selling a prescription-only line with no pharmacist present. Block: the
        // command bus refuses the sale (PharmacistRequiredError).
        const dutySettings = (await loadSettings(db)).compliance;
        const dutyMode = dutySettings.pharmacistOnDuty;
        let complianceOverrides: { ruleId: string; reason: string | null }[] | undefined;
        if (
          dutyMode === 'warn' &&
          cart.some((l) =>
            isPomRegClass(
              productsById.get(l.productId)?.regClass ?? 'OTC',
              dutySettings.pharmacistOnDutyScope,
            ),
          ) &&
          !(await authService.pharmacistPresent(deviceId, cashier))
        ) {
          const ok = await requestApproval({
            permission: 'sale.create',
            title: 'No pharmacist on duty',
            detail:
              'This sale has restricted medicines and no pharmacist is signed in on duty (Cap. 206 s.13). Sell anyway?',
            confirmLabel: 'Sell anyway',
          });
          if (!ok) {
            setSubmittingSale(false);
            return;
          }
          complianceOverrides = [{ ruleId: PHARMACIST_ON_DUTY_RULE_ID, reason: ok.reason || null }];
        }

        const sale = await runWithApproval(
          requestApproval,
          (approverUserId) =>
            bus.dispatch(
              {
                type: 'sale.completed',
                payload: {
                  saleId,
                  number: receiptNumber,
                  channel: 'retail',
                  cashierId: cashier.id,
                  customerId: customerLabel.trim() || null,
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
                    discountReason: l.discountReason ?? null,
                    costBaseUgx: l.costBaseUgx,
                    labelInstructions: l.labelInstructions,
                  })),
                  payments: effectivePayments.map((p) => ({
                    paymentId: `pay-${generateUlid(nowMs)}`,
                    method: p.method,
                    amountUgx: p.amountUgx as number,
                    ref: p.ref ?? null,
                  })),
                  ...(complianceOverrides ? { complianceOverrides } : {}),
                },
              },
              {
                tenantId: 'ten-local',
                branchId: 'br-main',
                deviceId,
                actorUserId: cashier.id,
                approverUserId,
                nowMs,
              },
            ),
          hasManagerApproval
            ? usableCarriedApprover(cartApproverRef.current, signedInUser?.id ?? null)
            : null,
        );
        if (!sale) {
          setSubmittingSale(false);
          return;
        }
        cartApproverRef.current = null;

        // The sale is committed. Printing is best effort: a printer problem is shown in the
        // status line with a retry and can never undo, delay or fail the sale.
        let printNote = '';
        try {
          // The dispenser's own initials print on the label; a blank falls back to the device setting.
          const settings = {
            ...printSettings,
            dispenserInitials: cashier.initials ?? printSettings.dispenserInitials,
          };
          const receiptDoc = buildReceiptDocument({
            tenant,
            licenceId: getLicenceStatus()?.licenceId ?? null,
            receiptNumber,
            issuedAtIso: createdAt,
            cashierName: cashier.displayName,
            customerLabel,
            settings,
            lines: cart.map((l) => ({
              ...l,
              genericName: productsById.get(l.productId)?.genericName ?? null,
              baseUnitName: productsById.get(l.productId)?.units.find((u) => u.baseQty === 1)?.name,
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
          });
          const queue = getPrintQueue();
          const receipt = queue.enqueue(receiptDoc, receiptOptionsFor(settings));
          const labelDocs = labelDocumentsFromReceipt(receiptDoc);
          const labels =
            settings.labelSize !== 'off' && labelDocs.length > 0
              ? queue.enqueueLabels(labelDocs, settings.labelSize, receiptNumber)
              : null;
          setLastSaleJobs({ receipt, labels });
        } catch (err) {
          printNote = ` · Printing could not start: ${err instanceof Error ? err.message : String(err)}`;
        }

        setCart([]);
        await persistActiveDraft([]);
        setPayments([]);
        setCustomerLabel('');
        setCustomerOpen(false);
        setTenderOpen(false);
        setStatusBanner(
          `Sale ${receiptNumber} completed (${formatUgx(summary.payableTotalUgx)}) · Change: ${formatUgx(summary.changeDueUgx)}${printNote}`,
        );
        // Ready for the next scan NOW: the stock on screen drops at once from what was sold, the
        // sold products are re-read from the database in the background (nothing here blocks the
        // next customer), and the shift, parked carts and last sales follow.
        catalogue.applySold(
          cart.map((l) => ({
            productId: l.productId,
            batchId: l.batchId,
            qtyBase: l.qty * l.unitBaseQty,
          })),
        );
        const soldProductIds = [...new Set(cart.map((l) => l.productId))];
        void catalogue
          .refreshProducts(soldProductIds)
          .then(() => loadPosView())
          .catch(() => undefined);
        onCatalogMutated();
        searchInputRef.current?.focus();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setSafetyAlert(message);
        // A sale the core refused for stock or batch reasons means the numbers on screen are old
        // (stock moved elsewhere). Read them again and re-check the cart against them, so the
        // cashier is never stuck on a batch that is gone.
        if (/batch|stock|expired|recalled|quarantin|damag/i.test(message)) {
          void catalogue
            .reloadAll()
            .then((fresh) => {
              // against the cart as it is NOW: lines added while the catalogue reloaded stay
              const re = reallocateCart(
                cartRef.current,
                fresh.productsById,
                toKampalaIsoDate(Date.now()),
                () => `restored-${generateUlid()}`,
              );
              if (re.changed) {
                updateCart(() => re.cart);
                setStatusBanner(
                  'Stock had changed: the cart was checked against what is on the shelf now. Check it and try again.',
                );
              }
            })
            .catch(() => undefined);
        }
      } finally {
        setSubmittingSale(false);
      }
    },
    [
      cart,
      updateCart,
      submittingSale,
      payments,
      subtotalUgx,
      discountUgx,
      roundingStep,
      customerLabel,
      activeShiftId,
      signedInUser?.id,
      tenant,
      printSettings,
      productsById,
      getPrintQueue,
      persistActiveDraft,
      catalogue,
      loadPosView,
      onCatalogMutated,
      requestApproval,
      authService,
      ensureShiftOpen,
    ],
  );

  const parkCurrentCart = useCallback(async () => {
    if (cart.length === 0) return;
    const { db, deviceId } = await getAppLedger();
    const id = `park-${generateUlid()}`;
    const seq = parkSeqRef.current++;
    const label = `Customer #${String(seq)} (${String(cart.length)} items)`;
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
    await loadPosView();
    setStatusBanner(`Parked cart: ${label}`);
    searchInputRef.current?.focus();
  }, [cart, persistActiveDraft, loadPosView]);

  const resumeParkedCart = useCallback(
    async (parked: ParkedCartRecord) => {
      const { db } = await getAppLedger();
      await db.deleteFrom('parked_carts').where('id', '=', parked.id).execute();
      const re = reallocateCart(
        parked.lines,
        productsById,
        toKampalaIsoDate(Date.now()),
        () => `restored-${generateUlid()}`,
      );
      updateCart(() => re.cart);
      if (re.changed) {
        setStatusBanner(
          'Stock or prices changed since this cart was parked: its batches were checked again.',
        );
      }
      await loadPosView();
      searchInputRef.current?.focus();
    },
    [updateCart, loadPosView, productsById],
  );

  const cycleLineUnit = useCallback(
    (lineIdx: number) => {
      const line = cart[lineIdx];
      if (!line) return;
      const prod = productsById.get(line.productId);
      if (!prod || prod.units.length <= 1) return;

      const key = lineGroupKey(line);
      const curIdx = prod.units.findIndex((u) => u.level === requestUnitOf(line));
      const nextUnit = prod.units[(curIdx + 1) % prod.units.length];
      const curUnit = prod.units[curIdx];
      if (!nextUnit || !curUnit) return;
      const qty = groupQtyInUnit(
        cart.filter((l) => lineGroupKey(l) === key),
        curUnit,
      );

      // Re-allocate the whole request through the planner (splittability, FEFO, pro-rated price)
      addProductToCart(line.productId, qty ?? line.qty, undefined, {
        targetUnitLevel: nextUnit.level,
        replaceKeys: [key],
      });
    },
    [cart, productsById, addProductToCart],
  );

  const adjustLineQty = useCallback(
    (lineIdx: number, delta: number) => {
      const line = cart[lineIdx];
      if (!line) return;
      const prod = productsById.get(line.productId);
      const key = lineGroupKey(line);
      const group = cart.filter((l) => lineGroupKey(l) === key);
      const unit = prod?.units.find((u) => u.level === requestUnitOf(line));
      const current = unit ? groupQtyInUnit(group, unit) : null;
      if (!prod || !unit || current === null) {
        // A line from an older cart that is not a whole number of its unit: adjust it alone.
        const nextQty = line.qty + delta;
        updateCart((prev) =>
          nextQty <= 0
            ? prev.filter((_, i) => i !== lineIdx)
            : prev.map((l, i) =>
                i === lineIdx
                  ? {
                      ...l,
                      qty: nextQty,
                      discountUgx: Math.min(l.discountUgx, nextQty * l.unitPriceUgx),
                    }
                  : l,
              ),
        );
        return;
      }
      const nextQty = current + delta;
      if (nextQty <= 0) {
        updateCart((prev) => prev.filter((l) => lineGroupKey(l) !== key));
        return;
      }
      // The whole request is rebuilt: its batches are allocated together, a carried discount is
      // clamped to the new gross, and the dose and label settings are kept on every line.
      addProductToCart(line.productId, nextQty, undefined, {
        targetUnitLevel: unit.level,
        replaceKeys: [key],
        keepNegativeApproval: delta < 0,
      });
    },
    [cart, productsById, updateCart, addProductToCart],
  );

  const requestLineDiscount = (lineIdx: number) => {
    const line = cart[lineIdx];
    if (!line) return;
    const maxUgx = line.qty * line.unitPriceUgx;
    askApproval(
      {
        permission: 'sale.discount',
        title: `Manager PIN — Line Discount (${line.brandName})`,
        detail: `Enter discount amount in whole UGX (max ${formatUgx(ugx(maxUgx))}) and reason.`,
        requireReason: true,
        discountInput: { maxUgx, initial: String(line.discountUgx || '') },
      },
      (approval) => {
        const safeDisc = approval.discountUgx ?? 0;
        if (approval.approverUserId) cartApproverRef.current = approval.approverUserId;
        updateCart((prev) =>
          prev.map((l, i) =>
            i === lineIdx ? { ...l, discountUgx: safeDisc, discountReason: approval.reason } : l,
          ),
        );
        setStatusBanner(`Applied ${formatUgx(ugx(safeDisc))} discount on ${line.brandName}`);
      },
    );
  };

  // Global POS keyboard shortcuts (PLAN §4.3)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (approvalOpen || shiftModalOpen) {
        if (e.key === 'Escape') {
          setShiftModalOpen(false);
        }
        return;
      }

      if (tenderOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setTenderOpen(false);
          searchInputRef.current?.focus();
        } else if (e.key === 'F9' && tenderSummary.isSettled && !submittingSale) {
          e.preventDefault();
          void completeSale();
        }
        return;
      }

      const activeTag = (document.activeElement?.tagName ?? '').toLowerCase();
      const inSearch = document.activeElement === searchInputRef.current;

      if (e.key === 'F2') {
        e.preventDefault();
        setCustomerOpen((open) => !open);
        setTimeout(() => customerInputRef.current?.focus(), 0);
      } else if (e.key === 'F4') {
        e.preventDefault();
        void parkCurrentCart();
      } else if (e.key === 'F8') {
        e.preventDefault();
        if (cart.length > 0 && ensureShiftOpen()) setTenderOpen(true);
      } else if (e.key === 'F9') {
        e.preventDefault();
        if (cart.length > 0) {
          const exactSummary = calculateTenderSummary(subtotalUgx, discountUgx, [], roundingStep);
          void completeSale([{ method: 'cash', amountUgx: exactSummary.payableTotalUgx }]);
        }
      } else if (e.key === 'F10') {
        e.preventDefault();
        if (cart.length > 0 && ensureShiftOpen()) {
          setTenderOpen(true);
          const exactSummary = calculateTenderSummary(subtotalUgx, discountUgx, [], roundingStep);
          setMomoAmountStr(String(exactSummary.payableTotalUgx));
          setTimeout(() => momoRefInputRef.current?.focus(), 0);
        }
      } else if (e.key === 'Tab' && inSearch && cart.length > 0) {
        // Cycle unit only when focused in search box so normal Tab navigation works elsewhere
        e.preventDefault();
        cycleLineUnit(Math.min(selectedLineIdx, cart.length - 1));
      } else if ((e.key === '+' || e.key === '=') && activeTag !== 'input' && cart.length > 0) {
        e.preventDefault();
        adjustLineQty(Math.min(selectedLineIdx, cart.length - 1), 1);
      } else if (e.key === '-' && activeTag !== 'input' && cart.length > 0) {
        e.preventDefault();
        adjustLineQty(Math.min(selectedLineIdx, cart.length - 1), -1);
      } else if (e.key === 'Escape' && query) {
        setQuery('');
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    approvalOpen,
    shiftModalOpen,
    tenderOpen,
    tenderSummary.isSettled,
    submittingSale,
    cart.length,
    subtotalUgx,
    discountUgx,
    roundingStep,
    selectedLineIdx,
    query,
    parkCurrentCart,
    completeSale,
    cycleLineUnit,
    adjustLineQty,
    ensureShiftOpen,
  ]);

  const handleSearchKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedHitIdxRef.current = Math.min(
        Math.max(hitsRef.current.length - 1, 0),
        selectedHitIdxRef.current + 1,
      );
      setSelectedHitIdx((i) => Math.min(Math.max(hits.length - 1, 0), i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedHitIdxRef.current = Math.max(0, selectedHitIdxRef.current - 1);
      setSelectedHitIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const trimmed = query.trim();
      if (!trimmed) return;

      // Direct barcode or any GS1 DataMatrix / GS1-128 payload
      const looksLikeGs1 =
        trimmed.includes('\u001d') ||
        trimmed.startsWith(']d2') ||
        trimmed.startsWith(']C1') ||
        /^\(\d{2,4}\)/.test(trimmed) ||
        /^01\d{14}/.test(trimmed);

      if (barcodeToProductId.has(trimmed) || looksLikeGs1) {
        handleBarcodeOrGs1Scan(trimmed);
        setQuery('');
        return;
      }

      const { qty, query: cleanQ } = parseQtyPrefixedSearch(trimmed);
      let activeHits = hitsRef.current;
      let idx = selectedHitIdxRef.current;
      // Avoid Enter-vs-worker race: if worker hasn't returned results for cleanQ yet, await it
      if (hitsQueryRef.current !== cleanQ) {
        activeHits = await catalogue.search(cleanQ, 8);
        hitsQueryRef.current = cleanQ;
        hitsRef.current = activeHits;
        selectedHitIdxRef.current = 0;
        setHits(activeHits);
        idx = 0;
      }
      const top = activeHits[idx] ?? activeHits[0];
      if (top) {
        addProductToCart(top.productId, qty);
      }
    }
  };

  const handleImageScan = async (file: File | null) => {
    if (!file) return;
    setSafetyAlert(null);
    try {
      const decoded = await decodeBarcodeFromBlob(file);
      if (!decoded) {
        setSafetyAlert('No DataMatrix or barcode detected in image.');
        return;
      }
      handleBarcodeOrGs1Scan(decoded);
    } catch (err) {
      setSafetyAlert(err instanceof Error ? err.message : String(err));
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
    let shiftId = activeShiftId;
    if (!viewReady) {
      // The first read failed (the button is only enabled then): read again. The dialog opens only
      // once the ledger has answered, so it never offers to open a shift that already exists.
      try {
        const view = await readPosView();
        applyPosView(view);
        shiftId = view.openShift?.id ?? null;
      } catch (err) {
        setViewError(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    setShiftError(null);
    setShiftModalOpen(true);
    if (shiftId) {
      const { db } = await getAppLedger();
      setZReport(await computeShiftZReport(db, shiftId));
    } else {
      setZReport(null);
    }
  };

  const handleOpenShift = async () => {
    setShiftError(null);
    const floatAmt = Number(openingFloatStr);
    if (!Number.isSafeInteger(floatAmt) || floatAmt < 0) return;
    try {
      const { bus, db, deviceId } = await getAppLedger();
      // Ask the ledger again right before opening: if this till already has an open shift (the screen
      // was out of date), show that one instead of opening a second.
      const existing = await readPosView();
      if (existing.openShift) {
        applyPosView(existing);
        setZReport(await computeShiftZReport(db, existing.openShift.id));
        setStatusBanner('A shift was already open on this till: showing it.');
        return;
      }
      const shiftId = `shift-${generateUlid()}`;
      await bus.dispatch(
        {
          type: 'shift.opened',
          payload: {
            shiftId,
            userId: actorId(),
            openingFloatUgx: floatAmt,
            openedAt: new Date().toISOString(),
          },
        },
        { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() },
      );
      setActiveShiftId(shiftId);
      setZReport(await computeShiftZReport(db, shiftId));
      await loadPosView();
    } catch (err) {
      // a refusal (for example a shift already open) must be visible to the cashier
      setShiftError(err instanceof Error ? err.message : String(err));
    }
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
      { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() },
    );
    setZReport(await computeShiftZReport(db, activeShiftId));
    setActiveShiftId(null);
    await loadPosView();
  };

  const requestVoidSale = (sale: RecentSaleRecord) => {
    if (!activeShiftId) {
      setSafetyAlert('Open a shift first: a void is counted in the shift where it happens.');
      return;
    }
    askApproval(
      {
        permission: 'sale.void',
        title: `Manager PIN — Void Sale ${sale.number}`,
        detail: `Cancels ${sale.number} (${formatUgx(ugx(sale.totalUgx))}) and restores stock.`,
        requireReason: true,
      },
      async ({ reason, approverUserId }) => {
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
              reason,
              voidedAt: new Date().toISOString(),
              shiftId: activeShiftId,
              lines: lines.map((l) => ({
                movementId: `mov-void-${generateUlid()}`,
                // A no-stock line is found by the movement it wrote, never by its quantity: a
                // delivery may have covered it fully or in part since (final review A, MUST 2).
                ...(l.batch_id === null && l.movement_id
                  ? { originalMovementId: l.movement_id }
                  : {}),
                batchId: l.batch_id,
                productId: l.product_id,
                qtyBase: l.qty_base,
              })),
            },
          },
          {
            tenantId: 'ten-local',
            branchId: 'br-main',
            deviceId,
            actorUserId: actorId(),
            approverUserId,
          },
        );
        await reloadEverything();
        if (activeShiftId) {
          setZReport(await computeShiftZReport(db, activeShiftId));
        }
        setStatusBanner(`Voided sale ${sale.number}`);
        onCatalogMutated(); // stock changed: alerts re-check
      },
    );
  };

  const requestRefundSale = (sale: RecentSaleRecord) => {
    if (!activeShiftId) {
      setSafetyAlert('Open a shift first: a refund is counted in the shift where it happens.');
      return;
    }
    askApproval(
      {
        permission: 'sale.refund',
        title: `Manager PIN — Refund Sale ${sale.number}`,
        detail: `Records a customer refund for ${sale.number} (${formatUgx(ugx(sale.totalUgx))}) and restores batched stock.`,
        requireReason: true,
      },
      async ({ reason, approverUserId }) => {
        const { bus, db, deviceId } = await getAppLedger();
        const lines = await db
          .selectFrom('sale_lines')
          .selectAll()
          .where('sale_id', '=', sale.id)
          .execute();
        const batchedLines = lines.filter((l) => l.batch_id !== null);
        if (batchedLines.length === 0) {
          setSafetyAlert(`Sale ${sale.number} has no batched lines to refund; use Void instead.`);
          return;
        }
        await bus.dispatch(
          {
            type: 'sale.refunded',
            payload: {
              refundId: `ref-${generateUlid()}`,
              originalSaleId: sale.id,
              reason,
              createdAt: new Date().toISOString(),
              shiftId: activeShiftId,
              lines: batchedLines.map((l) => ({
                movementId: `mov-ref-${generateUlid()}`,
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
            actorUserId: actorId(),
            approverUserId,
          },
        );
        await reloadEverything();
        if (activeShiftId) {
          setZReport(await computeShiftZReport(db, activeShiftId));
        }
        setStatusBanner(`Refunded sale ${sale.number}`);
        onCatalogMutated(); // stock changed: alerts re-check
      },
    );
  };

  const netCartTotalUgx = ugx(Math.max(0, (subtotalUgx as number) - (discountUgx as number)));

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
            Unit
          </span>
          <span>
            <kbd className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold">F2</kbd>{' '}
            Customer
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
          {lastSaleJobs && (
            <span className="flex items-center gap-2">
              <span data-testid="print-status" className="text-teal-700 font-medium">
                Receipt {lastSaleJobs.receipt.receiptNumber}: {lastSaleJobs.receipt.status}
              </span>
              {lastSaleJobs.labels && (
                <span data-testid="print-status-labels" className="text-teal-700 font-medium">
                  Labels: {lastSaleJobs.labels.status}
                </span>
              )}
              {[lastSaleJobs.receipt, lastSaleJobs.labels].some((j) => j?.status === 'failed') && (
                <span data-testid="print-error" className="text-red-700">
                  {[lastSaleJobs.receipt, lastSaleJobs.labels]
                    .map((j) => j?.error)
                    .find((e) => e) ?? 'Printer problem'}
                </span>
              )}
              <button
                type="button"
                data-testid="print-reprint"
                onClick={() => {
                  const q = getPrintQueue();
                  q.retry(lastSaleJobs.receipt.id);
                  if (lastSaleJobs.labels) q.retry(lastSaleJobs.labels.id);
                }}
                className="rounded border border-slate-300 px-2 py-0.5 text-slate-700 hover:bg-slate-50"
              >
                Reprint
              </button>
            </span>
          )}
          <button
            type="button"
            data-testid="print-setup-btn"
            onClick={() => setPrintSetupOpen((o) => !o)}
            className="rounded-lg border border-slate-300 px-3 py-1 font-medium text-slate-800 hover:bg-slate-50"
          >
            Print setup
          </button>
          <button
            type="button"
            data-testid="shift-zreport-btn"
            disabled={!viewReady && viewError === null}
            onClick={() => {
              void openShiftModal();
            }}
            className="rounded-lg border border-slate-300 px-3 py-1 font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-60"
          >
            {!viewReady
              ? viewError === null
                ? 'Checking shift…'
                : 'Retry shift check'
              : activeShiftId
                ? 'Shift Open · Z-Report'
                : 'Open Shift / Z-Report'}
          </button>
        </div>
      </div>

      {printSetupOpen && (
        <div
          data-testid="print-setup-panel"
          className="rounded-xl border border-slate-200 bg-white px-4 py-3 flex flex-wrap items-end gap-4 text-xs"
        >
          <label className="flex flex-col gap-1 font-semibold text-slate-700">
            Label printer on this device
            <select
              data-testid="print-label-size"
              value={printSettings.labelSize}
              onChange={(e) => {
                const next = sanitizePrintSettings({
                  ...printSettings,
                  labelSize: e.target.value as LabelMode,
                });
                setPrintSettings(next);
                savePrintSettings(next);
              }}
              className="rounded border border-slate-300 px-2 py-1 font-normal"
            >
              <option value="off">None: print dose slips on the receipt</option>
              {LABEL_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size.replace('x', ' × ')} mm labels
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 font-semibold text-slate-700">
            Dispenser initials
            <input
              data-testid="print-initials"
              type="text"
              maxLength={6}
              value={printSettings.dispenserInitials}
              onChange={(e) => {
                const next = sanitizePrintSettings({
                  ...printSettings,
                  dispenserInitials: e.target.value,
                });
                setPrintSettings(next);
                savePrintSettings(next);
              }}
              placeholder="blank = write-in line"
              className="w-40 rounded border border-slate-300 px-2 py-1 font-normal"
            />
          </label>
          <DirectPrintSetup
            settings={printSettings}
            onChange={(next) => {
              setPrintSettings(next);
              savePrintSettings(next);
            }}
          />
          <p className="max-w-md text-slate-500">
            Pharmacy name, address and TIN (if any) come from the licence. Instructions come from
            the dose shorthand on each line (e.g. 1x3x5). Setting is kept on this device only.
          </p>
        </div>
      )}

      {/* Optional Customer Bar (F2) */}
      {customerOpen && (
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 flex items-center gap-3 text-xs">
          <label htmlFor="pos-customer" className="font-semibold text-slate-700">
            Customer (Optional):
          </label>
          <input
            ref={customerInputRef}
            id="pos-customer"
            type="text"
            value={customerLabel}
            onChange={(e) => setCustomerLabel(e.target.value)}
            placeholder="Name or phone (leave blank for anonymous sale)"
            className="flex-1 rounded border border-slate-300 px-2.5 py-1 text-xs"
          />
          <button
            type="button"
            onClick={() => setCustomerOpen(false)}
            className="text-slate-500 underline"
          >
            Done
          </button>
        </div>
      )}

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
      {unknownBatch && (
        <div
          role="alert"
          data-testid="pos-unknown-batch"
          className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          <p className="font-medium">
            {unknownBatch.stockless
              ? `Batch ${unknownBatch.batchNo} of ${unknownBatch.brandName} shows no stock on this system.`
              : `Batch ${unknownBatch.batchNo} of ${unknownBatch.brandName} is not on record here.`}{' '}
            It could be a pack that was never received, or a recalled batch. Check the pack before
            selling.
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              data-testid="unknown-batch-sell"
              onClick={() => {
                const target = unknownBatch;
                setUnknownBatch(null);
                addProductToCart(target.productId, 1);
              }}
              className="rounded-lg bg-amber-600 px-3 py-1 text-xs font-semibold text-white"
            >
              Sell from the next batch (FEFO)
            </button>
            <button
              type="button"
              data-testid="unknown-batch-cancel"
              onClick={() => setUnknownBatch(null)}
              className="rounded-lg border border-slate-300 px-3 py-1 text-xs font-medium text-slate-700"
            >
              Cancel
            </button>
          </div>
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
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="pos-search"
              className="block text-xs font-semibold uppercase text-slate-500"
            >
              Search / Scan (&ldquo;3*amox&rdquo;, EAN-13, GS1)
            </label>
            <label className="cursor-pointer rounded border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
              Scan Image (ZXing)
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  void handleImageScan(e.target.files?.[0] ?? null);
                  e.target.value = '';
                }}
              />
            </label>
          </div>

          <input
            ref={searchInputRef}
            id="pos-search"
            data-testid="pos-search-input"
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              void handleSearchKeyDown(e);
            }}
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
              <h3 className="text-base font-semibold text-slate-900">
                Active Cart ({cart.length})
              </h3>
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

            {cart.length === 0 ? (
              <p className="py-8 text-center text-sm text-slate-400">
                Scan a barcode or type a medicine name to start a sale.
              </p>
            ) : (
              <ul data-testid="pos-cart-lines" className="divide-y divide-slate-100 space-y-2">
                {cart.map((line, idx) => {
                  const unitWord = doseUnitWord(line.dosageForm);
                  return (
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
                            {line.discountUgx > 0 && (
                              <span className="ml-2 text-amber-700">
                                -{formatUgx(ugx(line.discountUgx))}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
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
                            data-testid="cart-line-discount"
                            onClick={() => requestLineDiscount(idx)}
                            className="rounded border border-amber-300 px-1.5 py-0.5 text-xs text-amber-800 hover:bg-amber-50"
                            title="Line discount (Manager PIN)"
                          >
                            Disc
                          </button>
                          <button
                            type="button"
                            aria-label="Decrease quantity"
                            onClick={() => adjustLineQty(idx, -1)}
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
                            onClick={() => adjustLineQty(idx, 1)}
                            className="rounded border border-slate-300 px-2 py-0.5 text-xs font-mono"
                          >
                            +
                          </button>
                          <span className="w-24 text-right font-mono font-semibold text-sm">
                            {formatUgx(ugx(line.qty * line.unitPriceUgx - line.discountUgx))}
                          </span>
                        </div>
                      </div>

                      {/* Dosage shorthand row + presets + suggested qty */}
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                        <input
                          type="text"
                          placeholder="Dose e.g. 1x3x5"
                          value={line.dosageShorthand}
                          onChange={(e) => {
                            const rawVal = e.target.value;
                            const parsed = parseDosageShorthand(rawVal, unitWord);
                            updateCart((prev) =>
                              updateGroupMeta(prev, lineGroupKey(line), () => ({
                                dosageShorthand: rawVal,
                                labelInstructions: parsed?.instructions ?? null,
                                suggestedBaseQty: parsed?.suggestedBaseQty ?? null,
                              })),
                            );
                          }}
                          className="w-28 rounded border border-slate-200 px-2 py-0.5 text-xs font-mono"
                        />
                        {DOSAGE_SHORTHAND_PRESETS.slice(0, 3).map((preset) => (
                          <button
                            key={preset.code}
                            type="button"
                            onClick={() => {
                              const parsed = parseDosageShorthand(preset.shorthand, unitWord);
                              updateCart((prev) =>
                                updateGroupMeta(prev, lineGroupKey(line), () => ({
                                  dosageShorthand: preset.shorthand,
                                  labelInstructions: parsed?.instructions ?? preset.instructions,
                                  suggestedBaseQty: preset.suggestedBaseQty,
                                })),
                              );
                            }}
                            className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-200"
                          >
                            {preset.shorthand}
                          </button>
                        ))}
                        {line.labelInstructions && (
                          <span className="text-teal-800">{line.labelInstructions}</span>
                        )}
                        {line.labelInstructions &&
                          (
                            [
                              ['shake_well', 'Shake well'],
                              ['complete_course', 'Complete the course'],
                            ] as const
                          ).map(([code, text]) => {
                            const on = (line.labelWarnings ?? []).includes(code);
                            return (
                              <button
                                key={code}
                                type="button"
                                data-testid={`warn-${code}-${String(idx)}`}
                                aria-pressed={on}
                                onClick={() => {
                                  // The same set on every line of the request: ticked from this
                                  // line's state, so all lines end up agreeing.
                                  const turnOn = !on;
                                  updateCart((prev) =>
                                    updateGroupMeta(prev, lineGroupKey(line), (l) => {
                                      const cur = (l.labelWarnings ?? []).filter((c) => c !== code);
                                      return { labelWarnings: turnOn ? [...cur, code] : cur };
                                    }),
                                  );
                                }}
                                className={`rounded px-1.5 py-0.5 text-[11px] ${
                                  on
                                    ? 'bg-amber-200 text-amber-900'
                                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                                }`}
                              >
                                {text}
                              </button>
                            );
                          })}
                        {line.suggestedBaseQty &&
                          doseUnitIsBaseUnit(
                            unitWord,
                            productsById.get(line.productId)?.units.find((u) => u.baseQty === 1)
                              ?.name,
                          ) && (
                            <button
                              type="button"
                              onClick={() => {
                                if (!line.suggestedBaseQty) return;
                                const baseLevel = productsById
                                  .get(line.productId)
                                  ?.units.find((u) => u.baseQty === 1)?.level;
                                // Replaces EVERY line of this product, whatever its unit.
                                addProductToCart(line.productId, line.suggestedBaseQty, undefined, {
                                  ...(baseLevel ? { targetUnitLevel: baseLevel } : {}),
                                  replaceKeys: [
                                    ...new Set(
                                      cart
                                        .filter((l) => l.productId === line.productId)
                                        .map((l) => lineGroupKey(l)),
                                    ),
                                  ],
                                });
                              }}
                              className="rounded bg-teal-100 px-1.5 py-0.5 text-[11px] font-medium text-teal-900"
                            >
                              Set qty {line.suggestedBaseQty}
                            </button>
                          )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Totals & Primary Tender Actions */}
          <div className="border-t border-slate-200 pt-3 flex items-center justify-between">
            <div>
              <div className="text-xs uppercase tracking-wider text-slate-500">Cart Total</div>
              <div data-testid="cart-total" className="text-2xl font-bold font-mono text-slate-900">
                {formatUgx(netCartTotalUgx)}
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
                onClick={() => {
                  setTenderError(null);
                  if (ensureShiftOpen()) setTenderOpen(true);
                }}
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

            {tenderError && (
              <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {tenderError}
              </div>
            )}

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
                    onClick={() => {
                      setTenderError(null);
                      setPayments((prev) => [...prev, { method: 'cash', amountUgx: note }]);
                    }}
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
                <label className="block text-xs text-slate-600 mb-1">Ref *</label>
                <input
                  ref={momoRefInputRef}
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
                    if (!Number.isSafeInteger(amt) || amt <= 0) {
                      setTenderError('Enter a valid whole-number UGX MoMo amount.');
                      return;
                    }
                    if (!momoRef.trim()) {
                      setTenderError('Enter the Mobile Money transaction reference.');
                      return;
                    }
                    setTenderError(null);
                    setPayments((prev) => [
                      ...prev,
                      { method: momoMethod, amountUgx: ugx(amt), ref: momoRef.trim() },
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
                  <li
                    key={`${p.method}-${String(i)}`}
                    className="py-1 flex items-center justify-between"
                  >
                    <span>
                      {p.method} {p.ref ? `(${p.ref})` : ''}
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="font-mono">{formatUgx(p.amountUgx)}</span>
                      <button
                        type="button"
                        aria-label="Remove payment"
                        onClick={() => setPayments((prev) => prev.filter((_, idx) => idx !== i))}
                        className="text-red-600 hover:underline"
                      >
                        ×
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setPayments([]);
                  setTenderError(null);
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

      {/* Shift & Z-Report + Recent Sales Void / Refund Modal */}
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

            {shiftError && (
              <p
                role="alert"
                data-testid="shift-error"
                className="rounded border border-red-200 bg-red-50 p-2 text-xs text-red-800"
              >
                {shiftError}
              </p>
            )}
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
                    {(zReport.cashRefundsUgx as number) > 0 && (
                      <div data-testid="z-cash-refunds">
                        Cash paid out (returns, refunds of earlier shifts): −
                        {formatUgx(zReport.cashRefundsUgx)}
                      </div>
                    )}
                    {(zReport.wholesaleCashReceivedUgx as number) > 0 && (
                      <div data-testid="z-wholesale-cash">
                        Cash received on wholesale accounts: +
                        {formatUgx(zReport.wholesaleCashReceivedUgx)}
                      </div>
                    )}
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
                          <>
                            <button
                              type="button"
                              data-testid="sale-refund-btn"
                              onClick={() => requestRefundSale(s)}
                              className="text-amber-700 underline"
                            >
                              Refund
                            </button>
                            <button
                              type="button"
                              data-testid="sale-void-btn"
                              onClick={() => requestVoidSale(s)}
                              className="text-red-600 underline"
                            >
                              Void
                            </button>
                          </>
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
