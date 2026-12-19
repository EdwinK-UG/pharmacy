import { NO_SHIFT_PAYMENT_MESSAGE, SHIFT_DRAWER_NOTE } from './shift-drawer-note.js';
import { setCartOpen } from '../sync/activity.js';
import { getSyncService } from '../sync/service.js';
import { isContestedBarcode, isContestedScan } from '../sync/contested.js';
import {
  batchNosEqual,
  calculateTenderSummary,
  checkBatchSellable,
  computeShiftZReport,
  DEFAULT_POS_SETTINGS,
  DOSAGE_SHORTHAND_PRESETS,
  formatExpiryMmYyyy,
  formatUgx,
  generateUlid,
  AUTO_DOCUMENT_NUMBER,
  parseDosageShorthand,
  parseQtyPrefixedSearch,
  parseScanInput,
  toKampalaIsoDate,
  ugx,
  type BatchCandidate,
  type ShiftZReport,
  type TenderPaymentLine,
  type Ugx,
  type UgxRoundingStep,
  isPomRegClass,
  roleCan,
  loadSettings,
  defaultSaleUnit,
  PHARMACIST_ON_DUTY_RULE_ID,
  type DefaultSaleUnit,
} from '@dawa/core';
import {
  labelDocumentsFromReceipt,
  LABEL_SIZES,
  type BackgroundPrintQueue,
  type PrintJobStatus,
  type WarningCode,
} from '@dawa/print';
import type { SearchHit } from '@dawa/search';
import { flushSync } from 'react-dom';
import {
  lazy,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { getAppLedger } from '../db/client.js';
import { isWholesaleDraftId } from '../db/draft-ids.js';
import { guessedSentence } from '../products/scan-code.js';
import { useClearApproverOnUserChange, usableCarriedApprover } from '../auth/approver.js';
import { useAuth } from '../auth/context.js';
import type { ApprovalOutcome, ApprovalRequest } from '../auth/ApprovalPrompt.js';
import { actorId, getCurrentUser, requireUser } from '../auth/session.js';
import { runWithApproval } from '../auth/with-approval.js';
import { buildReceiptDocument, doseUnitWord, receiptOptionsFor } from '../print/documents.js';
import { showPoweredBy } from '../licence/store.js';
import {
  loadPrintSettings,
  sanitizePrintSettings,
  savePrintSettings,
  type LabelMode,
  type PrintSettings,
} from '../print/print-settings.js';
import type { QuickAddPrefill } from '../components/QuickAddProductModal.js';
import { NotInYourProducts } from './NotInYourProducts.js';
import { DirectPrintSetup } from '../print/DirectPrintSetup.js';
import { PrinterModelSetup } from '../print/PrinterModelSetup.js';
import { Banner, Button, GlassPanel, Input, Kbd, Modal, Pill } from '../ui/components.js';
import { phoneHub } from '../phone-link/hub.js';
import { isTauriRuntime } from '../pwa.js';
import { SellScanControl } from './SellScanControl.js';
import { Icon } from '../ui/Icon.js';
import { useMedia } from '../ui/use-media.js';
import { SellPatientBar } from '../patients/SellPatientBar.js';
import { PrescriptionFlow } from '../patients/PrescriptionFlow.js';
import type { ConfirmedMatch } from '../patients/rx-match.js';
import { deskContext } from '../wholesale/ledger-ctx.js';
import { OverflowMenu, PopoverButton } from '../ui/Popover.js';
import { createPrintQueue } from '../print/queue.js';
import {
  doseUnitIsBaseUnit,
  groupQtyInUnit,
  lineGroupKey,
  planRequest,
  quoteForChange,
  requestQuotedPrice,
  reallocateCart,
  rescanRequest,
  replaceGroups,
  requestUnitOf,
  updateGroupMeta,
} from './cart-model.js';
import { getLicenceStatus } from '../licence/store.js';
import { useTenantIdentity } from '../tenant.js';
import { attachHidScannerListener } from './hid-scanner.js';
import { getPosCatalogue } from './catalogue-app.js';
import { guideModeFor } from '../guided-sale/flag.js';
import {
  claimGuidedDraft,
  parkGuidedDraft,
  resumeGuidedDraft,
  takeGuidedDraft,
} from '../guided-sale/draft-store.js';

// Experimental guided sale (docs/design/guided-sale/PLAN.md): loaded only when the owner has
// switched it on and the person at the till has a guide, so the till pays nothing while it is off.
const GuidedSalePanel = lazy(() => import('../guided-sale/GuidedSalePanel.js'));
// Experimental voice sale (docs/design/voice-sale/PLAN.md): loaded only when enabled and opened.
const VoiceSalePanel = lazy(() => import('../voice-sale/VoiceSalePanel.js'));
import {
  checkVoiceCart,
  voiceProduct,
  coversCart,
  reviewKey,
  type CartReview,
} from '../voice-sale/cart-review.js';
import type { VoiceSaleCartAddition } from '../voice-sale/VoiceSalePanel.js';
import {
  parkVoiceDraft,
  noteVoiceRecheck,
  resumeVoiceDraft,
  reconcileVoiceDraft,
  claimVoiceDraft,
  clearVoiceDraft,
  takeVoiceDraft,
} from '../voice-sale/draft-store.js';
import { ACTIVE_DRAFT_CART_ID, loadDraftToRestore, writeActiveDraft } from './active-draft.js';
import {
  clearSoldCart,
  createDraftSaver,
  NO_TENDER,
  parkCart,
  saleCompletedCommand,
  sellCart,
  switchToParkedCart,
  tenderKeyEvent,
  tenderReducer,
} from './counter-steps.js';
import { applyLineDiscount } from './line-discount.js';
import { CartLineRow, type CartLineActions } from './CartLineRow.js';
import { CartTotalsBar } from './CartTotalsBar.js';
import { PrintStatusBar } from './PrintStatusBar.js';
import { SearchResultsList } from './SearchResultsList.js';
import { TenderDialog } from './TenderDialog.js';
import { useStableCallback } from './use-stable-callback.js';
import { pickAlternative, recheckNotice } from './counter-wording.js';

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
  /** `medicine` unless the shop marked it a device, cosmetic, supplement or other (P1b). */
  kind?: string;
  regClass: string;
  units: PosUnitOption[];
  barcodes: string[];
  batches: BatchCandidate[];
  totalSellableBase: number;
}

export interface CartLine {
  /** Local product snapshot for rechecking a Voice selection. Never included in ledger commands. */
  voiceProduct?: string;
  lineKey: string;
  productId: string;
  brandName: string;
  strengthLabel: string;
  dosageForm: string;
  /** Not a medicine: no dose row, no dispensing label (P1b). */
  nonMedicine?: boolean;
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
  /**
   * The pack price this line's request was quoted at (cart only: kept in the saved and parked
   * cart, never in an op). A quantity change keeps it while the cart is open (review of #189).
   */
  quotedPackPriceUgx?: number;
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

/** A field that takes typed text (a scan typed into it belongs to it, not to the cart). */
function isEditableField(el: Element | null): boolean {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement) {
    return ![
      'button',
      'checkbox',
      'radio',
      'submit',
      'reset',
      'file',
      'image',
      'range',
      'color',
    ].includes(el.type);
  }
  return el instanceof HTMLElement && el.isContentEditable;
}

/** The label of a parked cart: "Customer #n (k items)". */
const parkedLabel = (seq: number, lineCount: number) =>
  `Customer #${String(seq)} (${String(lineCount)} items)`;

export interface RetailPosProps {
  /** Catalogue edits made on this device (other devices' changes are not counted here). */
  catalogVersion: number;
  /**
   * Catalogue edits that arrived from other devices so far: each one is loaded once the cart is
   * empty, never in the middle of a customer (review R3-M4).
   */
  remoteCatalogueEdits?: number;
  onCartActiveChange: (active: boolean) => void;
  onCatalogMutated: () => void;
  /** Opens the add-product dialog ("No match? Add product"), optionally filled from the NDA register. */
  onAddProduct?: (prefill?: QuickAddPrefill) => void;
  /** May this user add products (`catalogue.edit`)? Others are told to ask the owner. */
  canAddProduct?: boolean;
}

export function RetailPos({
  catalogVersion,
  remoteCatalogueEdits = 0,
  onCartActiveChange,
  onCatalogMutated,
  onAddProduct,
  canAddProduct = false,
}: RetailPosProps) {
  const tenant = useTenantIdentity();
  const phone = useMedia('(max-width: 639px)');
  // A narrow computer window still has the desktop scan controls.
  const isPhone = !isTauriRuntime() && /iPhone|iPod|Android.*Mobile/i.test(navigator.userAgent);
  // Phone: the cart line whose options (unit, discount, dose) are open. Desktop shows them always.
  const [openLineKey, setOpenLineKey] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const customerInputRef = useRef<HTMLInputElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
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
  const { productsById } = useSyncExternalStore(catalogue.subscribe, catalogue.snapshot);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selectedHitIdx, setSelectedHitIdx] = useState(0);

  const [cart, setCart] = useState<CartLine[]>([]);
  // The unit a search or pick adds (owner setting, ADR-032): the strip unless the owner chose the
  // whole pack or single units. Read when the till opens; the default holds until then.
  const [saleUnitChoice, setSaleUnitChoice] = useState<DefaultSaleUnit>('strip');
  const saleUnitChoiceRef = useRef<DefaultSaleUnit>('strip');
  useEffect(() => {
    let alive = true;
    void getAppLedger()
      .then(({ db }) => loadSettings(db))
      .then(
        (s) => {
          if (!alive) return;
          saleUnitChoiceRef.current = s.pos.defaultSaleUnit;
          setSaleUnitChoice(s.pos.defaultSaleUnit);
        },
        () => undefined,
      );
    return () => {
      alive = false;
    };
  }, []);
  // Sync replays other devices' changes only while no cart is open (ADR-025).
  useEffect(() => {
    setCartOpen(cart.length > 0);
    return () => setCartOpen(false);
  }, [cart.length]);
  const [selectedLineIdx, setSelectedLineIdx] = useState(0);
  const [parkedCarts, setParkedCarts] = useState<ParkedCartRecord[]>([]);

  // Optional customer bar (F2)
  const [customerOpen, setCustomerOpen] = useState(false);
  const [customerLabel, setCustomerLabel] = useState('');
  // The retail patient picked on the customer bar (PT1); null for an anonymous or typed-label sale.
  const [patientId, setPatientId] = useState<string | null>(null);
  // "Photograph prescription" (PT1 part B), and the prescription whose items are in this cart.
  const [rxOpen, setRxOpen] = useState(false);
  const [rxId, setRxId] = useState<string | null>(null);
  /** Product ids the pharmacist matched to the prescription's lines: only a cart holding one counts as a supply. */
  const rxProductIds = useRef<Set<string>>(new Set());

  const [safetyAlert, setSafetyAlert] = useState<string | null>(null);
  // A scanned pack whose batch is not on record: it may be a recalled or never-received batch, so
  // the cashier decides instead of FEFO silently picking another batch (final review A, item 3).
  const [unknownBatch, setUnknownBatch] = useState<{
    productId: string;
    brandName: string;
    batchNo: string;
    stockless: boolean;
    /** The scanner sent the code without its separators, so the batch was split by a guess. */
    guessed: boolean;
  } | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  const catalogueActionPending = useRef(false);
  const cartChanging = useRef(false);
  const cartGeneration = useRef(0);
  const [rescanRequired, setRescanRequired] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /**
   * Scans and searches that arrived while the catalogue was being read, in order. They all run once
   * it is current: a second scan during a reload is queued, never thrown away (review R3-M4). Each
   * keeps its cart: one that would land in another cart (the sale was paid, the cart parked) or for
   * another user is not added, and the cashier is reminded to scan it again.
   */
  const catalogueQueue = useRef<
    { action: () => void | Promise<void>; generation: number; user: unknown }[]
  >([]);
  // The newest catalogue version: the queue waits for it, never for an older one it started with
  // (a queued scan checks the newest one, and would otherwise queue itself again).
  const catalogVersionRef = useRef(catalogVersion);
  useLayoutEffect(() => {
    catalogVersionRef.current = catalogVersion;
  }, [catalogVersion]);
  const afterCatalogueRefresh = useCallback(
    (action: () => void | Promise<void>) => {
      if (cartChanging.current) {
        setRescanRequired(true);
        return;
      }
      const user = getCurrentUser();
      if (!user) return;
      catalogueQueue.current.push({ action, generation: cartGeneration.current, user });
      // Already waiting for the catalogue: this one runs after the ones before it.
      if (catalogueActionPending.current) return;
      catalogueActionPending.current = true;
      setSafetyAlert(null);
      setStatusBanner('Updating the catalogue…');
      void (async () => {
        try {
          for (let next = catalogueQueue.current.shift(); next; ) {
            do {
              await catalogue.ensureCurrent(catalogVersionRef.current);
            } while (!catalogue.isCurrent(catalogVersionRef.current));
            if (!mounted.current) return;
            if (getCurrentUser() === next.user && cartGeneration.current === next.generation) {
              await next.action();
            } else {
              setRescanRequired(true);
            }
            next = catalogueQueue.current.shift();
          }
          if (mounted.current) setStatusBanner(null);
        } catch {
          catalogueQueue.current = [];
          if (mounted.current) {
            setStatusBanner(null);
            setSafetyAlert('Could not update the catalogue. Scan or search again.');
          }
        } finally {
          catalogueActionPending.current = false;
        }
      })();
    },
    [catalogue],
  );

  /**
   * A scan or search found nothing while another device's catalogue edit is owed (the full load
   * waits for an empty cart, review R3-M4): the product may be the one just added there. Only a
   * miss pays for the load: it is made now and the scan or search runs again, queued, so nothing is
   * dropped (review NIT on #185). False when nothing is owed: the miss is real.
   */
  const retryAfterOwedEdit = useCallback(
    (again: () => void | Promise<void>): boolean => {
      if (!catalogue.remoteEditOwed) return false;
      catalogue.applyRemoteEdit();
      afterCatalogueRefresh(again);
      return true;
    },
    [catalogue, afterCatalogueRefresh],
  );

  const canChangeCart = useCallback(() => {
    if (catalogueActionPending.current) {
      setStatusBanner(
        'An item is waiting for the catalogue. Wait for it before paying, parking, or switching carts.',
      );
      return false;
    }
    return !cartChanging.current;
  }, []);

  // Print jobs of the last sale (receipt and, with a label printer, its labels), kept live.
  const [lastSaleJobs, setLastSaleJobs] = useState<{
    saleId: string;
    receipt: PrintJobStatus;
    labels: PrintJobStatus | null;
  } | null>(null);

  // Tender modal state: open or not, and its payment lines (`tenderReducer`: Esc drops them)
  const [tender, sendTender] = useReducer(tenderReducer, NO_TENDER);
  const tenderOpen = tender.open;
  const payments = tender.payments;
  const [roundingStep, setRoundingStep] = useState<UgxRoundingStep>(
    DEFAULT_POS_SETTINGS.cashRoundingStep,
  );
  const [momoMethod, setMomoMethod] = useState<'momo_mtn' | 'momo_airtel'>('momo_mtn');
  const [momoAmountStr, setMomoAmountStr] = useState('');
  const [momoRef, setMomoRef] = useState('');
  const [tenderError, setTenderError] = useState<string | null>(null);
  const [submittingSale, setSubmittingSale] = useState(false);

  // Overrides (negative stock, discounts, voids, refunds) go through the shared approval dialog:
  // no PIN is asked of someone who holds the permission; otherwise a second person approves.
  const {
    requestApproval,
    approvalOpen,
    service: authService,
    user: signedInUser,
    locked,
    can: canPermission,
    guidedSale,
    voiceSale,
    dutyScope,
  } = useAuth();
  const voiceReview = useRef<CartReview | null>(null);
  const guideMode = useMemo(
    () => guideModeFor(guidedSale, signedInUser?.id),
    [guidedSale, signedInUser?.id],
  );
  const voiceSaleEnabled = voiceSale?.enabled === true && canPermission('sale.create');
  const [voiceOpen, setVoiceOpen] = useState(false);
  // A different person at the till clears the guide & voice notes, even when they have no guide
  // themselves (in-memory only: nothing runs on the sale path).
  useEffect(() => {
    if (signedInUser?.id) claimGuidedDraft(signedInUser.id);
    voiceReview.current = null;
    claimVoiceDraft(signedInUser?.id ?? null);
  }, [signedInUser?.id]);
  useEffect(() => {
    if (locked || !voiceSaleEnabled) {
      setVoiceOpen(false);
      voiceReview.current = null;
      claimVoiceDraft(null);
    }
  }, [locked, voiceSaleEnabled]);
  useEffect(() => {
    if (cart.length === 0) clearVoiceDraft();
  }, [cart.length]);
  const cartApproverRef = useRef<string | null>(null);
  /**
   * Asks for approval, then runs the approved action. Whatever the action throws (the core refuses
   * a void already done on another till, a closed shift, a read-only licence...) is shown: never a
   * silent failure the cashier takes for success (review R3-S3). `showError` picks where: the page
   * banner by default, the Shift dialog's own banner for actions taken inside it.
   */
  const askApproval = useCallback(
    (
      req: ApprovalRequest,
      onApprove: (o: ApprovalOutcome) => Promise<void> | void,
      showError: (message: string) => void = setSafetyAlert,
    ) => {
      void requestApproval(req)
        .then(async (o) => {
          if (o) await onApprove(o);
        })
        .catch((err: unknown) => {
          if (mounted.current) showError(err instanceof Error ? err.message : String(err));
        });
    },
    [requestApproval],
  );

  // The tender lines (cash notes, MoMo amounts and references) belong to ONE customer's cart. They
  // are cleared whenever the cart on screen changes hands: sold, parked, swapped for a parked one,
  // emptied, or the till changes user (review R3-M3). Otherwise customer A's MoMo payment would be
  // counted, and recorded, on customer B's sale.
  const resetTender = useCallback(() => {
    sendTender({ type: 'clearLines' });
    setMomoMethod('momo_mtn');
    setMomoAmountStr('');
    setMomoRef('');
    setTenderError(null);
  }, []);
  // A manager's approval belongs to one person's session: a user switch or lock drops it. The next
  // person never inherits an open tender or its lines either.
  useClearApproverOnUserChange(signedInUser?.id ?? null, () => {
    cartApproverRef.current = null;
    resetTender();
    sendTender({ type: 'cancel' });
  });
  // An approval given for one cart never carries over to the next customer, nor do tender lines.
  useEffect(() => {
    if (cart.length === 0) {
      cartApproverRef.current = null;
      resetTender();
    }
  }, [cart.length, resetTender]);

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

  // The cart as it is right now, for async work that must not act on a copy taken earlier.
  const cartRef = useRef(cart);
  useLayoutEffect(() => {
    cartRef.current = cart;
  }, [cart]);
  /** Set once the cart on this screen changed (a scan, a sale, a park...): the restore then stays out. */
  const cartTouchedRef = useRef(false);
  /**
   * The id the sale being made from this cart will have, from just before it is written until it
   * settles. Every save of the cart in that time carries it (review R3-M1, see active-draft.ts).
   */
  const pendingSaleIdRef = useRef<string | null>(null);

  /** Saves the cart on screen (best effort: a failure only means a crash would lose it). */
  const persistActiveDraft = useCallback(async (lines: readonly CartLine[]) => {
    // Read now, not after the await: a save asked for during a sale carries that sale's id.
    const saleId = pendingSaleIdRef.current;
    try {
      const { db, deviceId } = await getAppLedger();
      await writeActiveDraft(db, deviceId, lines, saleId);
    } catch {
      // Non-fatal: the cart on screen is unchanged; only its copy for a restart is missing.
    }
  }, []);

  /**
   * Every change to the cart goes through here, and `cartRef` takes it at once, not at the next
   * render: two scans in one task (a queue let go after a catalogue read, a fast scanner) each see
   * the other, so a second scan of a product adds to its line and is never lost (review of #189).
   */
  const updateCart = useCallback((updater: (prev: CartLine[]) => CartLine[], extending = false) => {
    cartTouchedRef.current = true;
    const next = updater(cartRef.current);
    reconcileVoiceDraft(next, cartRef.current, extending);
    if (!extending && voiceReview.current && voiceReview.current.key !== reviewKey(next))
      voiceReview.current = null;
    cartRef.current = next;
    setCart(next);
  }, []);

  /**
   * The cart on screen is saved 250 ms after it last changed, from an effect: a dose typed is one
   * write, not one per key, and a state updater has no side effect (review R3-N1). Never before this
   * screen changed the cart (the restore reads the saved one first). A sale, a park and a switch of
   * cart write the saved cart themselves, at once, and cancel the waiting save first
   * (counter-steps.ts): the sale's mark must be written before the sale (R3-M1), never 250 ms later.
   */
  const draftSaver = useMemo(
    () => createDraftSaver<CartLine>((lines) => persistActiveDraft(lines)),
    [persistActiveDraft],
  );
  useEffect(() => {
    if (cartTouchedRef.current) draftSaver.schedule(cart);
  }, [cart, draftSaver]);
  // Leaving the screen (a desk switch), the window going to the background or being closed: what is
  // waiting is saved at once, so a crash right after a change does not lose it (review of #189).
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') draftSaver.flush();
    };
    window.addEventListener('pagehide', draftSaver.flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', draftSaver.flush);
      document.removeEventListener('visibilitychange', onVisibility);
      draftSaver.flush();
    };
  }, [draftSaver]);

  /**
   * The saved draft cart, restored against today's stock, expiry and prices (needs the catalogue).
   * Once per mount, when the screen opens: the draft is what a restart or a desk switch left behind.
   * The row is read at restore time, never taken from an older view read: a read queued behind
   * other database work could predate a sale and put the sold cart back on screen. A draft that
   * became a sale (its sale exists) is dropped, never restored (review R3-M1), and nothing is
   * restored over a cart this screen has already changed (review #19).
   */
  const draftRestoreRef = useRef<'idle' | 'running' | 'done'>('idle');
  const restoreDraft = useCallback(async () => {
    if (draftRestoreRef.current !== 'idle') return;
    draftRestoreRef.current = 'running';
    let saved: Awaited<ReturnType<typeof loadDraftToRestore<CartLine>>>;
    try {
      await catalogue.ensureCurrent(catalogVersion);
      const { db } = await getAppLedger();
      saved = await loadDraftToRestore<CartLine>(db);
    } catch {
      // Not read: a later successful shift check ("Retry shift check") tries again.
      draftRestoreRef.current = 'idle';
      return;
    }
    draftRestoreRef.current = 'done';
    if (!mounted.current) return;
    if (saved.kind === 'sold') {
      setStatusBanner(`Sale ${saved.receiptNumber} is already completed: its cart was cleared.`);
      return;
    }
    if (saved.kind !== 'restore' || cartTouchedRef.current || cartRef.current.length > 0) return;
    try {
      // A restored cart is checked against today's stock, expiry and prices (final review A, 5;
      // R3-N9: a cart coming back is charged today's price, and the cashier is told)
      const re = reallocateCart(
        saved.lines,
        catalogue.snapshot().productsById,
        toKampalaIsoDate(Date.now()),
        () => `restored-${generateUlid()}`,
      );
      updateCart((prev) => (prev.length === 0 ? re.cart : prev));
      const notice = recheckNotice(re, 'saved');
      if (notice) setStatusBanner(notice);
    } catch {
      // ignore corrupt draft
    }
  }, [catalogue, catalogVersion, updateCart]);

  const loadPosView = useCallback(async () => {
    applyPosView(await readPosView());
  }, [readPosView, applyPosView]);

  /** After a catalogue edit, a void or a refund: read everything again, then this screen's view. */
  const reloadEverything = useCallback(async () => {
    await catalogue.reloadAll();
    await loadPosView();
  }, [catalogue, loadPosView]);

  // Normal sales defer expensive remote catalogue reads until the next customer.
  // Voice confirmation and checkout depend on current product and unit metadata.
  const cartEmpty = cart.length === 0;
  useEffect(() => {
    // A deferred edit can change registration, pack size or prescription status.
    if (
      !catalogue.remoteEditOwed ||
      (!cartEmpty && !voiceOpen && !cart.some((l) => l.voiceProduct))
    )
      return;
    catalogue.applyRemoteEdit();
    void catalogue.ensureCurrent(catalogVersion).catch(() => {
      if (voiceOpen || cart.some((l) => l.voiceProduct)) {
        setVoiceOpen(false);
        setSafetyAlert('Could not refresh the catalogue. Check the order again before continuing.');
      }
    });
  }, [cartEmpty, cart, voiceOpen, remoteCatalogueEdits, catalogue, catalogVersion]);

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
      await restoreDraft();
    })().catch(() => setSafetyAlert('Could not update the catalogue. Scan or search again.'));
  }, [catalogue, readPosView, applyPosView, restoreDraft, catalogVersion]);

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
    const search = () => catalogue.search(cleanQ, 8);
    const results = catalogue.isCurrent(catalogVersion)
      ? search()
      : catalogue.ensureCurrent(catalogVersion).then(search);
    void results.then(
      (res) => {
        if (!cancelled) {
          hitsQueryRef.current = cleanQ;
          hitsRef.current = res;
          selectedHitIdxRef.current = 0;
          // The list may wait for the next keystroke's render: typing comes first (R3-P2).
          startTransition(() => {
            setHits(res);
            setSelectedHitIdx(0);
          });
        }
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [query, productsById, catalogue, catalogVersion]);

  const addProductToCart = useCallback(
    function addProduct(
      productId: string,
      qty = 1,
      overrideBatchId?: string,
      options?: {
        targetUnitLevel?: string;
        /**
         * With no `targetUnitLevel`: which unit to add. Omitted, the owner's choice (ADR-032). A
         * scan passes `pack`, as before: the barcode is usually on the box.
         */
        unitChoice?: DefaultSaleUnit;
        /** Rebuild every line of these requests (all lines of the product for "Set qty"). */
        replaceKeys?: string[];
        /** A request that already carries a no-stock line keeps that approval when it shrinks. */
        keepNegativeApproval?: boolean;
        focusSearch?: boolean;
        /** "Use new price": the request is rebuilt at today's price, not the one it was quoted at. */
        useCatalogPrice?: boolean;
        /** Optional label dosage shorthand (e.g. from Voice sale spoken regimen "1x3x7"). */
        dosageShorthand?: string;
        /** Stage the complete confirmed order before publishing any line. */
        voiceCart?: CartLine[];
      },
    ): void {
      if (
        options?.voiceCart &&
        (cartChanging.current || catalogue.remoteEditOwed || !catalogue.isCurrent(catalogVersion))
      )
        throw new Error('Stock or cart changed. Check the order again.');
      if (cartChanging.current) {
        setRescanRequired(true);
        return;
      }
      if (!catalogue.isCurrent(catalogVersion)) {
        afterCatalogueRefresh(() => addProduct(productId, qty, overrideBatchId, options));
        return;
      }
      setSafetyAlert(null);
      setStatusBanner(null);
      const prod = catalogue.snapshot().productsById.get(productId);
      if (options?.voiceCart && !prod?.units.some((u) => u.level === options.targetUnitLevel))
        throw new Error('Product or unit changed. Check the order again.');
      if (!prod) {
        setSafetyAlert(`Product not found: ${productId}`);
        return;
      }

      const targetUnit = (options?.targetUnitLevel
        ? prod.units.find((u) => u.level === options.targetUnitLevel)
        : undefined) ??
        defaultSaleUnit(prod.units, options?.unitChoice ?? saleUnitChoiceRef.current) ?? {
          level: 'unit',
          name: 'Unit',
          baseQty: 1,
          sellPriceUgx: 0,
          splittable: true,
        };

      const currentCart = options?.voiceCart ?? cartRef.current;
      /** A scan or a search (not a change to a line already in the cart). */
      const fromScan = (options?.replaceKeys ?? []).length === 0;
      // Another scan or search of a product already in the cart, in the same unit: one more of that
      // request, at the price its lines were quoted at, never a second price on one line (review
      // of #189). A scanned GS1 lot (`overrideBatchId`) still gets its own lines.
      let replaceKeys = options?.replaceKeys ?? [];
      const again =
        replaceKeys.length === 0 && !overrideBatchId
          ? rescanRequest(currentCart, productId, targetUnit, qty)
          : null;
      if (again) {
        replaceKeys = [again.key];
        qty = again.qty;
      }
      const generation = cartGeneration.current;
      const replaced = currentCart.filter((l) => replaceKeys.includes(lineGroupKey(l)));
      if (
        options?.voiceCart &&
        replaced.length &&
        (options.dosageShorthand || replaced.some((l) => l.dosageShorthand || l.labelInstructions))
      )
        throw new Error('Review duplicate items with instructions separately in Sell.');
      if (
        !options?.voiceCart &&
        replaced.some(
          (l) =>
            l.voiceProduct &&
            l.suggestedBaseQty != null &&
            l.suggestedBaseQty !== qty * targetUnit.baseQty,
        )
      ) {
        setSafetyAlert(
          'Quantity would no longer match the label. Correct the dose or remove the item first.',
        );
        return;
      }
      const existingAllocations = currentCart
        .filter((l) => l.productId === productId && !replaceKeys.includes(lineGroupKey(l)))
        .map((l) => ({ batchId: l.batchId, qtyBase: l.qty * l.unitBaseQty }));
      const todayIso = toKampalaIsoDate(Date.now());

      const applyLines = (newLines: CartLine[]) => {
        if (cartChanging.current || generation !== cartGeneration.current) {
          setRescanRequired(true);
          return;
        }
        const rawShorthand = options?.dosageShorthand?.trim();
        const finalLines = rawShorthand
          ? newLines.map((l) => {
              const parsedDose = parseDosageShorthand(rawShorthand, doseUnitWord(l.dosageForm));
              return {
                ...l,
                dosageShorthand: rawShorthand,
                labelInstructions: parsedDose?.instructions ?? l.labelInstructions,
                suggestedBaseQty: parsedDose?.suggestedBaseQty ?? l.suggestedBaseQty,
              };
            })
          : newLines;
        if (options?.voiceCart) {
          const snapshot = voiceProduct(prod);
          if (replaced.some((l) => l.voiceProduct && l.voiceProduct !== snapshot))
            throw new Error('Remove the changed product and check it again.');
          const staged = replaceGroups(
            currentCart,
            replaceKeys,
            finalLines.map((l) => ({ ...l, voiceProduct: snapshot })),
          );
          currentCart.splice(0, currentCart.length, ...staged);
          return;
        }
        updateCart((prev) => replaceGroups(prev, replaceKeys, finalLines));
        if (fromScan) {
          setQuery('');
          if (options?.focusSearch !== false) searchInputRef.current?.focus();
        }
      };

      try {
        // A request rebuilt in the same unit (its quantity changed, a repeat scan) or given a scanned
        // GS1 lot keeps the price it was quoted at; only "Use new price" takes today's (review
        // R3-N9: no silent re-pricing).
        const quoted = options?.useCatalogPrice
          ? null
          : quoteForChange(currentCart, {
              productId,
              unitLevel: targetUnit.level,
              replaceKeys,
              lot: Boolean(overrideBatchId),
            });
        const plan = planRequest({
          prod,
          targetUnit: quoted === null ? targetUnit : { ...targetUnit, sellPriceUgx: quoted },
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

        if (options?.voiceCart)
          throw new Error('Insufficient sellable stock. Check quantities or use Sell.');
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
        if (options?.voiceCart) throw err;
        setSafetyAlert(err instanceof Error ? err.message : String(err));
      }
    },
    [catalogue, catalogVersion, afterCatalogueRefresh, updateCart, askApproval],
  );
  const addGuidedProduct = useCallback(
    (productId: string) => addProductToCart(productId),
    [addProductToCart],
  );
  const addVoiceLines = useCallback(
    (lines: readonly VoiceSaleCartAddition[]) => {
      if (
        !voiceSaleEnabled ||
        !signedInUser ||
        getCurrentUser()?.id !== signedInUser.id ||
        productsById !== catalogue.snapshot().productsById
      )
        throw new Error('Session or stock changed. Check the order again.');
      const voiceCart = [...cartRef.current];
      for (const line of lines) {
        addProductToCart(line.productId, line.qty, undefined, {
          voiceCart,
          targetUnitLevel: line.targetUnitLevel,
          focusSearch: false,
          ...(line.dosageShorthand ? { dosageShorthand: line.dosageShorthand } : {}),
        });
      }
      // An extra addition must not renew an earlier review or bless edits to that order.
      const prior = voiceReview.current;
      const same = coversCart(prior, cartRef.current, signedInUser.id, dutyScope);
      const merging = lines.some((line) =>
        cartRef.current.some(
          (l) => l.productId === line.productId && requestUnitOf(l) === line.targetUnitLevel,
        ),
      );
      const fresh = !cartRef.current.some((l) => l.voiceProduct);
      voiceReview.current =
        !merging && (fresh || same)
          ? {
              cashier: signedInUser.id,
              key: reviewKey(voiceCart),
              scope: dutyScope,
              issued: same ? prior.issued : Date.now(),
              reviewers: [
                ...new Set([
                  ...(same ? prior.reviewers : []),
                  ...lines.flatMap((l) => (l.reviewedBy ? [l.reviewedBy] : [])),
                ]),
              ],
            }
          : null;
      updateCart(() => voiceCart, true);
      setQuery('');
    },
    [
      addProductToCart,
      updateCart,
      voiceSaleEnabled,
      signedInUser,
      productsById,
      catalogue,
      dutyScope,
    ],
  );

  const handleBarcodeOrGs1Scan = useCallback(
    function handleScan(raw: string, focusSearch = true): void {
      if (cartChanging.current) {
        setRescanRequired(true);
        return;
      }
      if (!catalogue.isCurrent(catalogVersion)) {
        afterCatalogueRefresh(() => handleScan(raw, focusSearch));
        return;
      }
      const { barcodeToProductId, discontinuedBarcodes, productsById } = catalogue.snapshot();
      // A scan adds the whole pack, as before ADR-032: the barcode is usually on the box.
      const cartOptions = focusSearch
        ? { unitChoice: 'pack' as const }
        : { focusSearch: false, unitChoice: 'pack' as const };
      setSafetyAlert(null);
      setUnknownBatch(null);
      try {
        const parsed = parseScanInput(raw);
        const todayIso = toKampalaIsoDate(Date.now());

        if (parsed.kind === 'gs1') {
          const prodId =
            (parsed.gtin14 ? barcodeToProductId.get(parsed.gtin14) : undefined) ??
            (parsed.ean13 ? barcodeToProductId.get(parsed.ean13) : undefined);

          // Whichever code the lookup matched (GTIN-14 or EAN-13, either form), a contested one
          // is refused (ADR-025 §6).
          if (prodId && isContestedScan([parsed.gtin14, parsed.ean13])) {
            setSafetyAlert(
              `Check the product: this barcode was given to two different products on two devices. It now finds ${productsById.get(prodId)?.brandName ?? 'another product'}. Search the product by name to sell it; the owner fixes the barcode on Devices & sync.`,
            );
            return;
          }
          if (!prodId) {
            const off =
              (parsed.gtin14 ? discontinuedBarcodes.get(parsed.gtin14) : undefined) ??
              (parsed.ean13 ? discontinuedBarcodes.get(parsed.ean13) : undefined);
            if (off === undefined && retryAfterOwedEdit(() => handleScan(raw, focusSearch))) {
              return;
            }
            setSafetyAlert(
              off !== undefined
                ? `Discontinued product: ${off} cannot be sold. Reactivate it on the Products screen first.`
                : `Unknown GS1 GTIN: ${parsed.gtin14 ?? raw}`,
            );
            return;
          }

          // Hard patient-safety expiry check directly from GS1 AI(17)
          if (parsed.expiryDateIso && parsed.expiryDateIso < todayIso) {
            setSafetyAlert(
              `SAFETY BLOCK: Scanned pack (Batch ${parsed.batchNo ?? 'unknown'}) expired on ${formatExpiryMmYyyy(parsed.expiryDateIso)} (${parsed.expiryDateIso}). Cannot be sold.${
                parsed.separatorsGuessed ? ` ${guessedSentence('expiry')}` : ''
              }`,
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

          if (parsed.batchNo && !matchedBatch) {
            // The till holds only batches with stock or set aside (review R3-P6): a lot that sold
            // out (or was never received here) is read now, so a recalled or expired one is still
            // blocked and an empty one still says so.
            const batchNo = parsed.batchNo;
            const user = getCurrentUser();
            const brandName = prod?.brandName ?? prodId;
            const report = (found: BatchCandidate | null) => {
              if (!mounted.current || getCurrentUser() !== user) return;
              if (found) {
                const check = checkBatchSellable(found, todayIso);
                if (!check.sellable && check.reason !== 'empty') {
                  setSafetyAlert(
                    `SAFETY BLOCK: Batch ${found.batchNo} cannot be sold (${check.reason}).`,
                  );
                  return;
                }
              }
              setUnknownBatch({
                productId: prodId,
                brandName,
                batchNo,
                stockless: Boolean(found),
                guessed: parsed.separatorsGuessed,
              });
            };
            void catalogue.findBatch(prodId, batchNo).then(report, () => report(null));
            return;
          }

          if (parsed.batchNo && matchedBatch && (matchedBatch.qtyBase as number) <= 0) {
            setUnknownBatch({
              productId: prodId,
              brandName: prod?.brandName ?? prodId,
              batchNo: parsed.batchNo,
              stockless: Boolean(matchedBatch),
              guessed: parsed.separatorsGuessed,
            });
            return;
          }

          // Only override FEFO when the scanned batch actually has local stock > 0
          const usableOverrideId =
            matchedBatch && (matchedBatch.qtyBase as number) > 0 ? matchedBatch.id : undefined;
          addProductToCart(prodId, 1, usableOverrideId, cartOptions);
          return;
        }

        const prodId = barcodeToProductId.get(parsed.code);
        if (prodId && isContestedBarcode(parsed.code)) {
          // Two devices gave this code to two products (ADR-025): it may be the wrong one.
          setSafetyAlert(
            `Check the product: this barcode was given to two different products on two devices. It now finds ${productsById.get(prodId)?.brandName ?? 'another product'}. Search the product by name to sell it; the owner fixes the barcode on Devices & sync.`,
          );
          return;
        }
        if (!prodId) {
          const off = discontinuedBarcodes.get(parsed.code);
          if (off === undefined && retryAfterOwedEdit(() => handleScan(raw, focusSearch))) return;
          setSafetyAlert(
            off !== undefined
              ? `Discontinued product: ${off} cannot be sold. Reactivate it on the Products screen first.`
              : `Barcode not found in catalogue: ${parsed.code}`,
          );
          return;
        }
        addProductToCart(prodId, 1, undefined, cartOptions);
      } catch (err) {
        setSafetyAlert(err instanceof Error ? err.message : String(err));
      }
    },
    [catalogue, catalogVersion, afterCatalogueRefresh, addProductToCart, retryAfterOwedEdit],
  );

  // The USB/Bluetooth scanner (a keyboard to the browser). Its handlers are read through a ref, so
  // the listener is attached once per mount: re-attaching on a re-render would cut a scan in two.
  const scannerRef = useRef<{
    onScan: (raw: string, typed: string) => void;
    isScan: (payload: string) => boolean;
  }>({ onScan: () => undefined, isScan: () => true });
  useLayoutEffect(() => {
    scannerRef.current = {
      onScan: (raw, typed) => {
        // The start of the scan that reached the search box before it was taken for a scanner comes
        // out again. A scan the scanner itself paused in (its start already in the box) is joined
        // back together when that makes a known code (review R3-M6).
        const box = searchInputRef.current?.value ?? '';
        const rest = typed && box.endsWith(typed) ? box.slice(0, box.length - typed.length) : box;
        const known = catalogue.snapshot().barcodeToProductId;
        const joined = rest.trim() + raw;
        if (rest.trim() && !known.has(raw) && known.has(joined)) {
          setQuery('');
          handleBarcodeOrGs1Scan(joined);
          return;
        }
        if (typed) setQuery(rest);
        handleBarcodeOrGs1Scan(raw);
      },
      // A fast run of letters only is a word typed fast (a search), not a barcode.
      isScan: (payload) => {
        const { barcodeToProductId, discontinuedBarcodes } = catalogue.snapshot();
        return (
          barcodeToProductId.has(payload) ||
          discontinuedBarcodes.has(payload) ||
          payload.includes('\u001d') ||
          /\d/.test(payload)
        );
      },
    };
  }, [catalogue, handleBarcodeOrGs1Scan]);
  useEffect(
    () =>
      attachHidScannerListener({
        // A scan is read only for the Sell screen itself: never while the till is locked or a dialog
        // is open (Add product, a PIN, a prescription...), and never when another field has the focus:
        // that field gets the scan (review R3-S1).
        accept: () => {
          if (!getCurrentUser() || document.querySelector('[aria-modal="true"]')) return false;
          const el = document.activeElement;
          const search = searchInputRef.current;
          if (search && el === search) {
            // Typing inside the text (or over a selection) is a person editing it.
            const end = search.value.length;
            return search.selectionStart === end && search.selectionEnd === end;
          }
          return !isEditableField(el);
        },
        isScan: (payload) => scannerRef.current.isScan(payload),
        onScan: (raw, { typed }) => scannerRef.current.onScan(raw, typed),
        // Characters kept off the screen for a run that was not a scan go back into the box, at
        // once (flushSync), so an Enter that follows searches for all of them.
        onRelease: (text) => {
          if (document.activeElement !== searchInputRef.current) return;
          flushSync(() => setQuery((q) => q + text));
        },
      }),
    [],
  );

  // Phone link (ADR-023): a barcode scanned on the phone goes where a USB scanner's would. The
  // screens stay mounted (inert) behind the lock screen, so the hub itself refuses items while no
  // one is signed in (PhoneHub.setLocked, set by PhoneLinkWatcher).
  useEffect(
    () =>
      phoneHub.register({
        barcode: (raw) => {
          setSafetyAlert(null);
          handleBarcodeOrGs1Scan(raw);
        },
      }),
    [handleBarcodeOrGs1Scan],
  );

  // "No good match": no hit covers every word that was typed (a stocked "Panadol" is not "panadol
  // extra"), so the register is looked at too (P1c). The search engine's own answer is used, so a
  // typed strength or form ("amoxil 500", "pcm 500") and a close spelling count like in the ranking.
  const hasGoodMatch = useMemo(() => {
    const typed = parseQtyPrefixedSearch(query).query.trim();
    if (typed.length < 2) return true;
    return hits.some((h) => h.coversAllTokens === true);
  }, [query, hits]);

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
    if (!canChangeCart()) return false;
    if (activeShiftId) return true;
    sendTender({ type: 'hide' });
    if (!viewReady) {
      // The till has not finished reading its shift: wait, never offer to open a second one.
      setStatusBanner(
        viewError
          ? `The till could not read its shift (${viewError}). Press "Retry shift check" and try again.`
          : 'The till is still loading its shift. Try again in a moment.',
      );
      return false;
    }
    setSafetyAlert(NO_SHIFT_PAYMENT_MESSAGE);
    setShiftModalOpen(true);
    return false;
  }, [activeShiftId, canChangeCart, viewReady, viewError]);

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

      cartChanging.current = true;
      cartGeneration.current += 1;
      setSubmittingSale(true);
      setSafetyAlert(null);
      setTenderError(null);
      try {
        const { db, bus, deviceId } = await getAppLedger();
        const nowMs = Date.now();
        const createdAt = new Date(nowMs).toISOString();
        const saleId = `sale-${generateUlid(nowMs)}`;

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

        const hasVoice = cart.some((l) => l.voiceProduct);
        const scope = dutySettings.pharmacistOnDutyScope;
        let reviewedProducts: ReadonlyMap<string, PosProductRecord> | undefined;
        const ensureReviewed = (review = voiceReview.current) => {
          if (
            hasVoice &&
            (cart !== cartRef.current ||
              getCurrentUser() !== cashier ||
              catalogue.remoteEditOwed ||
              !catalogue.isCurrent(catalogVersionRef.current) ||
              reviewedProducts !== catalogue.snapshot().productsById ||
              !coversCart(review, cart, cashier.id, scope))
          ) {
            throw new Error('Session, approval or catalogue changed. Check the order again.');
          }
        };
        if (hasVoice) {
          if (catalogue.remoteEditOwed) catalogue.applyRemoteEdit();
          const current = await catalogue.ensureCurrent(catalogVersionRef.current);
          reviewedProducts = current.productsById;
          const ids = cart.filter((l) => l.voiceProduct).map((l) => l.productId);
          const active = await db
            .selectFrom('products')
            .select(['id', 'nda_reg_no'])
            .where('id', 'in', ids)
            .where('active', '=', 1)
            .execute();
          const registered = new Set(active.filter((p) => p.nda_reg_no?.trim()).map((p) => p.id));
          if (ids.some((id) => !active.some((p) => p.id === id)))
            throw new Error('Remove inactive products and check the order again.');
          const items = checkVoiceCart(cart, current.productsById, registered);
          const review = voiceReview.current;
          let valid = coversCart(review, cart, cashier.id, scope);
          if (
            ids.some((id) => isPomRegClass(current.productsById.get(id)?.regClass ?? '', scope)) &&
            !review?.reviewers.length
          )
            valid = false;
          if (valid && review?.reviewers.length) {
            const table = await authService.roleTable();
            for (const id of review.reviewers) {
              const user = await authService.getUser(id);
              if (
                !user?.active ||
                !['owner', 'pharmacist'].includes(user.role) ||
                !roleCan(table, user.role, 'duty.sign_in')
              )
                valid = false;
            }
          }
          if (!valid) {
            const decision = await requestApproval({
              permission: 'duty.sign_in',
              roles: ['owner', 'pharmacist'],
              title: 'Recheck voice order',
              detail:
                'Verify the patient details, prescription and final quantities before payment.\n' +
                items,
              confirmLabel: 'Approve order',
            });
            if (!decision) return;
            const updated = {
              cashier: cashier.id,
              key: reviewKey(cart),
              scope,
              issued: Date.now(),
              reviewers: [decision.approverUserId ?? cashier.id],
            };
            ensureReviewed(updated);
            voiceReview.current = updated;
            noteVoiceRecheck(cashier.id, decision.approverUserId);
          }
          ensureReviewed();
        }
        // The saved cart is marked with the sale's id before the sale is written, so a paid cart
        // never comes back on screen to be sold twice (review R3-M1; counter-steps.ts). Every save
        // until the sale settles carries that id. No mark, no sale.
        pendingSaleIdRef.current = saleId;
        const sale = await sellCart({ db, deviceId }, draftSaver, cart, saleId, () =>
          runWithApproval(
            requestApproval,
            (approverUserId) => {
              ensureReviewed();
              return bus.dispatch(
                saleCompletedCommand({
                  saleId,
                  // taken by the ledger as the sale is written (two quick sales never share one)
                  receiptNumber: AUTO_DOCUMENT_NUMBER,
                  cashierId: cashier.id,
                  customerLabel,
                  patientId,
                  shiftId: activeShiftId,
                  summary,
                  payments: effectivePayments,
                  lines: cart,
                  nowMs,
                  ...(complianceOverrides ? { complianceOverrides } : {}),
                }),
                {
                  tenantId: 'ten-local',
                  branchId: 'br-main',
                  deviceId,
                  actorUserId: cashier.id,
                  approverUserId,
                  nowMs,
                },
              );
            },
            hasManagerApproval
              ? usableCarriedApprover(cartApproverRef.current, signedInUser?.id ?? null)
              : null,
          ),
        );
        if (!sale) {
          setSubmittingSale(false);
          return;
        }
        cartApproverRef.current = null;
        const receiptNumber = sale.payload.number;

        // Supplied against a prescription: counted only if the cart holds a product the pharmacist
        // matched to one of its lines (best effort: the sale is already committed). A refusal is shown.
        if (rxId && cart.some((l) => rxProductIds.current.has(l.productId))) {
          try {
            await bus.dispatch(
              {
                type: 'prescription.dispensed',
                payload: { prescriptionId: rxId, saleId, at: createdAt },
              },
              {
                tenantId: 'ten-local',
                branchId: 'br-main',
                deviceId,
                actorUserId: cashier.id,
                nowMs,
              },
            );
          } catch (err) {
            setStatusBanner(
              `The sale is saved, but it was not counted against the prescription: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }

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
          const receipt = queue.enqueue(receiptDoc, receiptOptionsFor(settings, showPoweredBy()));
          const labelDocs = labelDocumentsFromReceipt(receiptDoc);
          const labels =
            settings.labelSize !== 'off' && labelDocs.length > 0
              ? queue.enqueueLabels(labelDocs, settings.labelSize, receiptNumber)
              : null;
          setLastSaleJobs({ saleId, receipt, labels });
        } catch (err) {
          printNote = ` · Printing could not start: ${err instanceof Error ? err.message : String(err)}`;
        }

        if (guideMode !== 'off') {
          // Guided sale notes go into the ledger after the sale, off the checkout path; a failure
          // here never touches the sale.
          const guidedDraft = takeGuidedDraft();
          void import('../guided-sale/record-sale.js')
            .then((m) =>
              m.recordGuidedSale({
                draft: guidedDraft,
                saleId,
                mode: guideMode,
                actorUserId: cashier.id,
              }),
            )
            .catch(() => undefined);
        }

        if (voiceSale?.enabled === true && hasVoice) {
          // Voice sale audit metadata goes into the ledger after the sale, off the checkout path;
          // a failure here never touches the sale.
          reconcileVoiceDraft(cart);
          const voiceDraft = takeVoiceDraft(cashier.id);
          if (voiceDraft) {
            void import('../voice-sale/record-sale.js')
              .then((m) =>
                m.recordVoiceSale({
                  draft: voiceDraft,
                  saleId,
                  actorUserId: cashier.id,
                }),
              )
              .catch(() => undefined);
          }
        }

        updateCart(() => []);
        // The saved cart is cleared (one retry; a failure is harmless: the row names this sale).
        await clearSoldCart({ db, deviceId });
        resetTender();
        setCustomerLabel('');
        setPatientId(null);
        setRxId(null);
        setCustomerOpen(false);
        sendTender({ type: 'cancel' });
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
        if (cart.some((l) => l.voiceProduct)) setTenderError(message);
        // A sale the core refused for stock or batch reasons means the numbers on screen are old
        // (stock moved elsewhere). Read them again and re-check the cart against them, so the
        // cashier is never stuck on a batch that is gone.
        if (/batch|stock|expired|recalled|quarantin|damag/i.test(message)) {
          void catalogue
            .reloadAll()
            .then((fresh) => {
              // against the cart as it is NOW: lines added while the catalogue reloaded stay. The
              // cart is still open, so it keeps the prices it was scanned at (R3-N9).
              const re = reallocateCart(
                cartRef.current,
                fresh.productsById,
                toKampalaIsoDate(Date.now()),
                () => `restored-${generateUlid()}`,
                'quoted',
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
        pendingSaleIdRef.current = null;
        cartChanging.current = false;
        setSubmittingSale(false);
      }
    },
    [
      cart,
      updateCart,
      resetTender,
      draftSaver,
      submittingSale,
      payments,
      subtotalUgx,
      discountUgx,
      roundingStep,
      customerLabel,
      patientId,
      rxId,
      activeShiftId,
      signedInUser?.id,
      tenant,
      printSettings,
      productsById,
      getPrintQueue,
      catalogue,
      loadPosView,
      onCatalogMutated,
      requestApproval,
      authService,
      ensureShiftOpen,
      guideMode,
      voiceSale?.enabled,
    ],
  );

  const parkCurrentCart = useCallback(async () => {
    const lines = cartRef.current;
    if (!canChangeCart() || lines.length === 0) return;
    cartChanging.current = true;
    cartGeneration.current += 1;
    try {
      const { db, deviceId } = await getAppLedger();
      const label = parkedLabel(parkSeqRef.current, lines.length);
      // Parked and taken off the screen in one write (counter-steps.ts): one copy, never two.
      const parkedId = await parkCart({ db, deviceId }, draftSaver, lines, label);
      // The guide notes go with the cart, so this customer's guide comes back with it.
      parkGuidedDraft(parkedId);
      parkVoiceDraft(parkedId);
      parkSeqRef.current += 1;
      updateCart(() => []);
      resetTender();
      setStatusBanner(`Parked cart: ${label}`);
      await loadPosView().catch(() => undefined);
      searchInputRef.current?.focus();
    } catch (err) {
      setSafetyAlert(
        `The cart was not parked: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      cartChanging.current = false;
    }
  }, [canChangeCart, loadPosView, resetTender, draftSaver, updateCart]);

  /**
   * Opens a parked cart. Several customers are served at once (PLAN §4.3): a cart in progress is
   * parked first, never thrown away (review R3-M2), all in one write with the switch itself.
   */
  const resumeParkedCart = useCallback(
    async (parked: ParkedCartRecord) => {
      if (!canChangeCart()) return;
      cartChanging.current = true;
      cartGeneration.current += 1;
      try {
        const { db, deviceId } = await getAppLedger();
        const current = cartRef.current;
        const parkedAs =
          current.length > 0 ? parkedLabel(parkSeqRef.current, current.length) : null;
        const re = reallocateCart(
          parked.lines,
          catalogue.snapshot().productsById,
          toKampalaIsoDate(Date.now()),
          () => `restored-${generateUlid()}`,
        );
        // The cart on screen is parked first, in the same write as the switch (counter-steps.ts).
        const parkedId = await switchToParkedCart({ db, deviceId }, draftSaver, {
          current,
          currentLabel: parkedAs,
          parkedId: parked.id,
          lines: re.cart,
        });
        if (parkedId) parkGuidedDraft(parkedId);
        if (parkedId) parkVoiceDraft(parkedId);
        resumeVoiceDraft(parked.id);
        resumeGuidedDraft(parked.id);
        if (parkedAs) parkSeqRef.current += 1;
        updateCart(() => re.cart);
        resetTender();
        setStatusBanner(
          [
            parkedAs ? `Parked cart: ${parkedAs}.` : null,
            `Back to ${parked.label}.`,
            recheckNotice(re, 'parked'),
          ]
            .filter(Boolean)
            .join(' '),
        );
        await loadPosView().catch(() => undefined);
        searchInputRef.current?.focus();
      } catch (err) {
        setSafetyAlert(
          `Could not open the parked cart: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        cartChanging.current = false;
      }
    },
    [canChangeCart, catalogue, loadPosView, resetTender, draftSaver, updateCart],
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
      const group = cart.filter((l) => lineGroupKey(l) === key);
      const voice = group.some((l) => l.voiceProduct);
      const qty = groupQtyInUnit(group, voice ? nextUnit : curUnit);
      if (
        (voice && qty === null) ||
        cart.some(
          (l) =>
            l.productId === line.productId &&
            requestUnitOf(l) === nextUnit.level &&
            (voice || l.voiceProduct),
        )
      ) {
        setSafetyAlert(
          'That unit would change or combine a confirmed quantity. Remove the line and check it again.',
        );
        return;
      }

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
        // The line is found by its key, not its place: lines can move while the PIN is asked
        // (a scan, a FEFO regroup), and the discount must not land on another line (review R3-S11).
        const safeDisc = approval.discountUgx ?? 0;
        if (!applyLineDiscount(cartRef.current, line.lineKey, safeDisc, approval.reason)) {
          setSafetyAlert(
            `The cart changed while the PIN was asked: give the discount on ${line.brandName} again.`,
          );
          return;
        }
        if (approval.approverUserId) cartApproverRef.current = approval.approverUserId;
        updateCart(
          (prev) => applyLineDiscount(prev, line.lineKey, safeDisc, approval.reason) ?? prev,
        );
        setStatusBanner(`Applied ${formatUgx(ugx(safeDisc))} discount on ${line.brandName}`);
      },
    );
  };

  // Global POS keyboard shortcuts (PLAN §4.3). One listener for the screen's life, which runs the
  // handler of the newest render: re-adding it on every keystroke cost work per key (R3-P2).
  const onPosKeyDown = (e: KeyboardEvent): void => {
    // A locked till takes no POS keys at all (the screen stays mounted behind the lock screen).
    if (!getCurrentUser()) return;
    if (approvalOpen || shiftModalOpen) {
      if (e.key === 'Escape') {
        setShiftModalOpen(false);
      }
      return;
    }
    // Another dialog is open (Add product, a prescription...): the keys are its own. F9 must not
    // sell, nor F4 park, the cart behind it (review R3-S2).
    if (
      [...document.querySelectorAll('[aria-modal="true"]')].some(
        (d) => !d.hasAttribute('data-pos-dialog'),
      )
    ) {
      return;
    }

    if (tenderOpen) {
      const action = tenderKeyEvent(e.key, {
        settled: tenderSummary.isSettled,
        submitting: submittingSale,
      });
      if (action === 'cancel') {
        // Same as the dialog's "Cancel (Esc)": its lines are dropped, never kept for later.
        e.preventDefault();
        resetTender();
        sendTender({ type: 'cancel' });
        searchInputRef.current?.focus();
      } else if (action === 'sell') {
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
      if (cart.length > 0 && ensureShiftOpen()) sendTender({ type: 'open' });
    } else if (e.key === 'F9') {
      e.preventDefault();
      if (cart.length > 0) {
        const exactSummary = calculateTenderSummary(subtotalUgx, discountUgx, [], roundingStep);
        void completeSale([{ method: 'cash', amountUgx: exactSummary.payableTotalUgx }]);
      }
    } else if (e.key === 'F10') {
      e.preventDefault();
      if (cart.length > 0 && ensureShiftOpen()) {
        sendTender({ type: 'open' });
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
  };
  const posKeyDownRef = useRef(onPosKeyDown);
  useLayoutEffect(() => {
    posKeyDownRef.current = onPosKeyDown;
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => posKeyDownRef.current(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  const submitSearch = async (trimmed: string): Promise<void> => {
    if (cartChanging.current) {
      setRescanRequired(true);
      return;
    }
    if (!catalogue.isCurrent(catalogVersion)) {
      afterCatalogueRefresh(() => submitSearch(trimmed));
      return;
    }
    const { barcodeToProductId, discontinuedBarcodes } = catalogue.snapshot();
    // Direct barcode or any GS1 DataMatrix / GS1-128 payload
    const looksLikeGs1 =
      trimmed.includes('\u001d') ||
      trimmed.startsWith(']d2') ||
      trimmed.startsWith(']C1') ||
      /^\(\d{2,4}\)/.test(trimmed) ||
      /^01\d{14}/.test(trimmed);

    if (barcodeToProductId.has(trimmed) || discontinuedBarcodes.has(trimmed) || looksLikeGs1) {
      handleBarcodeOrGs1Scan(trimmed);
      setQuery('');
      return;
    }

    const { qty, query: cleanQ } = parseQtyPrefixedSearch(trimmed);
    let activeHits = hitsRef.current;
    let idx = selectedHitIdxRef.current;
    // Avoid Enter-vs-worker race: if worker hasn't returned results for cleanQ yet, await it
    if (hitsQueryRef.current !== cleanQ) {
      const generation = cartGeneration.current;
      const user = getCurrentUser();
      try {
        activeHits = await catalogue.search(cleanQ, 8);
      } catch {
        if (mounted.current && getCurrentUser() === user) {
          setSafetyAlert('Could not update the catalogue. Scan or search again.');
        }
        return;
      }
      if (!mounted.current || getCurrentUser() !== user) return;
      if (cartChanging.current || cartGeneration.current !== generation) {
        setRescanRequired(true);
        return;
      }
      hitsQueryRef.current = cleanQ;
      hitsRef.current = activeHits;
      selectedHitIdxRef.current = 0;
      setHits(activeHits);
      idx = 0;
    }
    const top = activeHits[idx] ?? activeHits[0];
    if (top) {
      addProductToCart(top.productId, qty);
    } else {
      retryAfterOwedEdit(() => submitSearch(trimmed));
    }
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // + and - change the selected cart line's quantity. The box always has the focus at the counter
    // (PLAN §4.3), so they work from it while it is empty; typed into text, they are just characters.
    if ((e.key === '+' || e.key === '=' || e.key === '-') && query === '' && cart.length > 0) {
      e.preventDefault();
      adjustLineQty(Math.min(selectedLineIdx, cart.length - 1), e.key === '-' ? -1 : 1);
      return;
    }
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

      void submitSearch(trimmed);
    }
  };

  // An emptied cart no longer belongs to the prescription it was filled from.
  useEffect(() => {
    if (cart.length === 0) {
      setRxId(null);
      rxProductIds.current = new Set();
    }
  }, [cart.length]);

  /**
   * "Add items to cart" from a confirmed prescription: only the lines the pharmacist matched to a
   * product AND a unit (see `RxMatchStep`). Each match is recorded on the prescription.
   */
  const addRxItems = async (matches: ConfirmedMatch[], prescriptionId: string) => {
    if (!catalogue.isCurrent(catalogVersion)) {
      afterCatalogueRefresh(() => addRxItems(matches, prescriptionId));
      return;
    }
    for (const m of matches) {
      addProductToCart(m.productId, m.qty, undefined, { targetUnitLevel: m.unitLevel });
      rxProductIds.current.add(m.productId);
    }
    setRxId(prescriptionId);
    try {
      const { handle, ctx } = await deskContext();
      await handle.bus.dispatch(
        {
          type: 'prescription.items_matched',
          payload: {
            prescriptionId,
            matches: matches.map((m) => ({ lineNo: m.lineNo, productId: m.productId })),
          },
        },
        ctx,
      );
    } catch (err) {
      setStatusBanner(
        `The items are in the cart, but the match could not be saved on the prescription: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  const handleImageScan = async (file: File | null) => {
    if (!file) return;
    setSafetyAlert(null);
    try {
      // The barcode reader loads only when a photo is picked, not before sign-in (review R3-P7).
      const { decodeBarcodeFromBlob } = await import('./zxing-scanner.js');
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

  const suggestAlternative = useStableCallback((productId: string) => {
    const target = productsById.get(productId);
    if (!target) return;
    const alt = pickAlternative(target, productsById.values());
    if (alt) {
      setQuery(alt.brandName);
      setStatusBanner(`Alternative in stock: ${alt.brandName} (${alt.genericName})`);
    } else {
      setStatusBanner(
        `No in-stock alternative found for ${target.genericName || target.brandName}`,
      );
    }
  });

  const openShiftModal = async () => {
    let shiftId = activeShiftId;
    if (!viewReady) {
      // The first read failed (the button is only enabled then): read again. The dialog opens only
      // once the ledger has answered, so it never offers to open a shift that already exists.
      try {
        const view = await readPosView();
        applyPosView(view);
        shiftId = view.openShift?.id ?? null;
        // The first read failed, so the saved cart was not brought back either: do it now.
        void restoreDraft();
      } catch (err) {
        setViewError(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    setShiftError(null);
    setShiftModalOpen(true);
    if (shiftId) {
      try {
        const { db } = await getAppLedger();
        setZReport(await computeShiftZReport(db, shiftId));
      } catch (err) {
        setZReport(null);
        setShiftError(
          `Could not read the shift's figures: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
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
    const shiftId = activeShiftId;
    setShiftError(null);
    // A refused close is said inside the dialog (it covers the page): never a dialog that just sits
    // there while the cashier thinks the shift is closed (review R3-S3).
    try {
      const { bus, deviceId } = await getAppLedger();
      await bus.dispatch(
        {
          type: 'shift.closed',
          payload: {
            shiftId,
            closedAt: new Date().toISOString(),
            countedCashUgx: counted,
            expectedCashUgx: zReport.expectedCashUgx as number,
          },
        },
        { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() },
      );
    } catch (err) {
      setShiftError(
        `The shift was not closed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    try {
      const { db } = await getAppLedger();
      setZReport(await computeShiftZReport(db, shiftId));
    } catch (err) {
      setShiftError(
        `The shift is closed, but its figures could not be read: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    setActiveShiftId(null);
    await loadPosView().catch(() => undefined);
    // A till that is never idle for long still shows the other devices' changes at each shift
    // close (ADR-025): the Z report is done and no cart is open.
    void (async () => {
      const service = getSyncService();
      if (!service) return;
      await service.replayIfIdle(true);
      await service.checkpointIfIdle(true);
    })();
  };

  /** After a void or refund is saved: stock, the shift's figures and the sale list are read again. */
  const afterReversal = async (done: string) => {
    try {
      await reloadEverything();
      if (activeShiftId) {
        const { db } = await getAppLedger();
        setZReport(await computeShiftZReport(db, activeShiftId));
      }
      setStatusBanner(done);
    } catch (err) {
      setShiftError(
        `${done}, but the screen could not be refreshed (${
          err instanceof Error ? err.message : String(err)
        }). Close this dialog and open it again.`,
      );
    }
    onCatalogMutated(); // stock changed: alerts re-check
  };

  // Voids and refunds are started inside the Shift dialog, which covers the page: their messages,
  // and above all a refusal, are shown in the dialog itself (review R3-S3).
  const requestVoidSale = (sale: RecentSaleRecord) => {
    setShiftError(null);
    if (!activeShiftId) {
      setShiftError('Open a shift first: a void is counted in the shift where it happens.');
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
        await afterReversal(`Voided sale ${sale.number}`);
      },
      (message) => setShiftError(`Sale ${sale.number} was not voided: ${message}`),
    );
  };

  const requestRefundSale = async (sale: RecentSaleRecord) => {
    setShiftError(null);
    if (!activeShiftId) {
      setShiftError('Open a shift first: a refund is counted in the shift where it happens.');
      return;
    }
    let refundLines: { movementId: string; batchId: string; productId: string; qtyBase: number }[];
    let saleLineCount: number;
    try {
      const { db } = await getAppLedger();
      const lines = await db
        .selectFrom('sale_lines')
        .selectAll()
        .where('sale_id', '=', sale.id)
        .execute();
      saleLineCount = lines.length;
      refundLines = lines.flatMap((l) =>
        l.batch_id === null
          ? []
          : [
              {
                movementId: `mov-ref-${generateUlid()}`,
                batchId: l.batch_id,
                productId: l.product_id,
                qtyBase: l.qty_base,
              },
            ],
      );
    } catch (err) {
      setShiftError(
        `Sale ${sale.number} was not refunded: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    // A refund takes the whole sale back into stock. An item sold with no stock on record has no
    // batch to go back to, so the refund would quietly leave it out (review R3-N8): such a sale is
    // not refunded here, and the cashier is told before any PIN is asked. A void reverses all of it.
    if (refundLines.length < saleLineCount) {
      setShiftError(
        `Sale ${sale.number} has an item sold with no stock on record, so it cannot be refunded here. Use Void instead.`,
      );
      return;
    }
    if (refundLines.length === 0) {
      setShiftError(`Sale ${sale.number} has no items to refund.`);
      return;
    }
    askApproval(
      {
        permission: 'sale.refund',
        title: `Manager PIN — Refund Sale ${sale.number}`,
        detail: `Refunds the whole of sale ${sale.number} (${formatUgx(ugx(sale.totalUgx))}): everything on it goes back to stock.`,
        requireReason: true,
      },
      async ({ reason, approverUserId }) => {
        const { bus, deviceId } = await getAppLedger();
        await bus.dispatch(
          {
            type: 'sale.refunded',
            payload: {
              refundId: `ref-${generateUlid()}`,
              originalSaleId: sale.id,
              reason,
              createdAt: new Date().toISOString(),
              shiftId: activeShiftId,
              lines: refundLines,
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
        await afterReversal(`Refunded sale ${sale.number}`);
      },
      (message) => setShiftError(`Sale ${sale.number} was not refunded: ${message}`),
    );
  };

  const netCartTotalUgx = ugx(Math.max(0, (subtotalUgx as number) - (discountUgx as number)));

  /**
   * Requests whose catalogue price changed since the cart was quoted (here, or on another device):
   * shown on the request's first line with "Use new price", never applied silently (review R3-N9).
   */
  const priceChanges = useMemo(() => {
    const out = new Map<string, { priceUgx: number; unitName: string }>();
    const seen = new Set<string>();
    for (const line of cart) {
      const key = lineGroupKey(line);
      if (seen.has(key)) continue;
      seen.add(key);
      const unit = productsById
        .get(line.productId)
        ?.units.find((u) => u.level === requestUnitOf(line));
      if (!unit) continue;
      const quoted = requestQuotedPrice(cart.filter((l) => lineGroupKey(l) === key));
      if (quoted !== null && quoted !== unit.sellPriceUgx) {
        out.set(line.lineKey, { priceUgx: unit.sellPriceUgx, unitName: unit.name });
      }
    }
    return out;
  }, [cart, productsById]);

  /** The "Set qty N" chip shows when the dose suggests a quantity in the product's base unit. */
  const setQtyShownFor = (line: CartLine): boolean =>
    Boolean(line.suggestedBaseQty) &&
    doseUnitIsBaseUnit(
      doseUnitWord(line.dosageForm),
      productsById.get(line.productId)?.units.find((u) => u.baseQty === 1)?.name,
    );

  // What the memoised parts call. Each keeps one identity for the screen's life and finds its line by
  // key in the cart as it is now, so typing or a new line re-renders no other line (R3-P2).
  const lineOf = (lineKey: string) => cart.find((l) => l.lineKey === lineKey);
  const lineIndexOf = (lineKey: string) => cart.findIndex((l) => l.lineKey === lineKey);
  const onLineSelect = useStableCallback((idx: number) => setSelectedLineIdx(idx));
  const onLineToggleOpen = useStableCallback((lineKey: string) =>
    setOpenLineKey((k) => (k === lineKey ? null : lineKey)),
  );
  const onLineCycleUnit = useStableCallback((lineKey: string) => {
    const i = lineIndexOf(lineKey);
    if (i >= 0) cycleLineUnit(i);
  });
  const onLineDiscount = useStableCallback((lineKey: string) => {
    const i = lineIndexOf(lineKey);
    if (i >= 0) requestLineDiscount(i);
  });
  const onLineAdjustQty = useStableCallback((lineKey: string, delta: number) => {
    const i = lineIndexOf(lineKey);
    if (i >= 0) adjustLineQty(i, delta);
  });
  const onLineDose = useStableCallback((lineKey: string, rawVal: string) => {
    const line = lineOf(lineKey);
    if (!line) return;
    const parsed = parseDosageShorthand(rawVal, doseUnitWord(line.dosageForm));
    updateCart((prev) =>
      updateGroupMeta(prev, lineGroupKey(line), () => ({
        dosageShorthand: rawVal,
        labelInstructions: parsed?.instructions ?? null,
        suggestedBaseQty: parsed?.suggestedBaseQty ?? null,
      })),
    );
  });
  const onLinePreset = useStableCallback((lineKey: string, presetCode: string) => {
    const line = lineOf(lineKey);
    const preset = DOSAGE_SHORTHAND_PRESETS.find((p) => p.code === presetCode);
    if (!line || !preset) return;
    const parsed = parseDosageShorthand(preset.shorthand, doseUnitWord(line.dosageForm));
    updateCart((prev) =>
      updateGroupMeta(prev, lineGroupKey(line), () => ({
        dosageShorthand: preset.shorthand,
        labelInstructions: parsed?.instructions ?? preset.instructions,
        suggestedBaseQty: preset.suggestedBaseQty,
      })),
    );
  });
  const onLineToggleWarning = useStableCallback(
    (lineKey: string, code: WarningCode, turnOn: boolean) => {
      const line = lineOf(lineKey);
      if (!line) return;
      // The same set on every line of the request, so all lines end up agreeing.
      updateCart((prev) =>
        updateGroupMeta(prev, lineGroupKey(line), (l) => {
          const cur = (l.labelWarnings ?? []).filter((c) => c !== code);
          return { labelWarnings: turnOn ? [...cur, code] : cur };
        }),
      );
    },
  );
  const onLineUseNewPrice = useStableCallback((lineKey: string) => {
    const line = lineOf(lineKey);
    if (!line) return;
    const key = lineGroupKey(line);
    const unit = productsById
      .get(line.productId)
      ?.units.find((u) => u.level === requestUnitOf(line));
    const qty = unit
      ? groupQtyInUnit(
          cart.filter((l) => lineGroupKey(l) === key),
          unit,
        )
      : null;
    if (!unit || qty === null) return;
    addProductToCart(line.productId, qty, undefined, {
      targetUnitLevel: unit.level,
      replaceKeys: [key],
      keepNegativeApproval: true,
      useCatalogPrice: true,
    });
  });
  const onLineSetQty = useStableCallback((lineKey: string) => {
    const line = lineOf(lineKey);
    if (!line?.suggestedBaseQty) return;
    const baseLevel = productsById.get(line.productId)?.units.find((u) => u.baseQty === 1)?.level;
    // Replaces EVERY line of this product, whatever its unit.
    addProductToCart(line.productId, line.suggestedBaseQty, undefined, {
      ...(baseLevel ? { targetUnitLevel: baseLevel } : {}),
      replaceKeys: [
        ...new Set(cart.filter((l) => l.productId === line.productId).map((l) => lineGroupKey(l))),
      ],
    });
  });
  const cartLineActions = useMemo<CartLineActions>(
    () => ({
      onSelect: onLineSelect,
      onToggleOpen: onLineToggleOpen,
      onCycleUnit: onLineCycleUnit,
      onDiscount: onLineDiscount,
      onAdjustQty: onLineAdjustQty,
      onDose: onLineDose,
      onPreset: onLinePreset,
      onToggleWarning: onLineToggleWarning,
      onSetQty: onLineSetQty,
      onUseNewPrice: onLineUseNewPrice,
    }),
    [
      onLineSelect,
      onLineToggleOpen,
      onLineCycleUnit,
      onLineDiscount,
      onLineAdjustQty,
      onLineDose,
      onLinePreset,
      onLineToggleWarning,
      onLineSetQty,
      onLineUseNewPrice,
    ],
  );

  const pickSearchHit = useStableCallback((productId: string) =>
    addProductToCart(productId, parseQtyPrefixedSearch(query).qty),
  );
  const payExactCash = useStableCallback(() => {
    const exactSummary = calculateTenderSummary(subtotalUgx, discountUgx, [], roundingStep);
    void completeSale([{ method: 'cash', amountUgx: exactSummary.payableTotalUgx }]);
  });
  const openTender = useStableCallback(() => {
    setTenderError(null);
    if (ensureShiftOpen()) sendTender({ type: 'open' });
  });
  const addCashNote = useStableCallback((note: Ugx) => {
    setTenderError(null);
    sendTender({ type: 'add', payment: { method: 'cash', amountUgx: note } });
  });
  const addMomoPayment = useStableCallback(() => {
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
    sendTender({
      type: 'add',
      payment: { method: momoMethod, amountUgx: ugx(amt), ref: momoRef.trim() },
    });
    setMomoAmountStr('');
    setMomoRef('');
  });
  const removePayment = useStableCallback((index: number) => sendTender({ type: 'remove', index }));
  const cancelTender = useStableCallback(() => {
    resetTender();
    sendTender({ type: 'cancel' });
    // Same as Escape: the cashier is mid-sale, so the field gets the focus (not on a phone, where
    // that would raise the keyboard).
    if (!phone) searchInputRef.current?.focus();
  });

  // A reprint is written down first (ADR-034): who, which receipt, when. No record, no reprint.
  const recordReprint = useCallback(
    async (jobs: { saleId: string; receipt: PrintJobStatus; labels: PrintJobStatus | null }) => {
      const { bus, deviceId } = await getAppLedger();
      await bus.dispatch(
        {
          type: 'receipt.reprinted',
          payload: {
            saleId: jobs.saleId,
            receiptNumber: jobs.receipt.receiptNumber,
            at: new Date().toISOString(),
            labels: jobs.labels !== null,
          },
        },
        { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() },
      );
    },
    [],
  );

  return (
    <div className="space-y-4" data-area="sales">
      {/* One calm header: the title, the shift, help and the rest behind a menu. */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-2xl font-bold text-fg-1">Sell</h2>
        <div className="flex flex-wrap items-center gap-1.5">
          {voiceSaleEnabled && (
            <Button
              size="sm"
              variant="secondary"
              area="sales"
              data-testid="pos-voice-sale-btn"
              onClick={() => setVoiceOpen(true)}
            >
              Voice sale
            </Button>
          )}
          {lastSaleJobs && (
            <PrintStatusBar jobs={lastSaleJobs} queue={getPrintQueue()} onReprint={recordReprint} />
          )}
          <Button
            size="sm"
            variant={activeShiftId ? 'tonal' : 'secondary'}
            area="sales"
            data-testid="shift-zreport-btn"
            disabled={!viewReady && viewError === null}
            onClick={() => {
              void openShiftModal();
            }}
          >
            {!viewReady ? (
              viewError === null ? (
                'Checking shift…'
              ) : (
                'Retry shift check'
              )
            ) : activeShiftId ? (
              <>
                <span className="ds-hide-xs">Shift Open · Z-Report</span>
                <span className="ds-phone-only">Shift Open</span>
              </>
            ) : (
              <>
                <span className="ds-hide-xs">Open Shift / Z-Report</span>
                <span className="ds-phone-only">Open shift</span>
              </>
            )}
          </Button>
          <PopoverButton
            icon="help"
            label="Keyboard shortcuts"
            testId="pos-help-btn"
            panelTestId="pos-help-panel"
          >
            <div className="space-y-2 p-2 text-sm">
              <div className="ds-field-label !mb-1">Keyboard shortcuts</div>
              {(
                [
                  ['Enter', 'Add the selected product'],
                  ['Tab', 'Change unit'],
                  ['F2', 'Customer (optional)'],
                  ['F4', 'Park the cart'],
                  ['F8', 'Tender / split payment'],
                  ['F9', 'Exact cash'],
                  ['F10', 'Mobile money'],
                  ['+ / -', 'One more or one less of the selected line'],
                  ['Alt+N', 'Add a product'],
                ] as const
              ).map(([k, what]) => (
                <div key={k} className="flex items-center justify-between gap-6">
                  <span className="text-fg-2">{what}</span>
                  <Kbd>{k}</Kbd>
                </div>
              ))}
            </div>
          </PopoverButton>
          <OverflowMenu
            label="More actions"
            testId="pos-more-btn"
            entries={[
              {
                label: 'Print setup',
                icon: 'settings',
                testId: 'print-setup-btn',
                onSelect: () => setPrintSetupOpen((o) => !o),
              },
              {
                label: 'Customer (optional)',
                icon: 'users',
                hint: 'F2',
                testId: 'pos-customer-btn',
                onSelect: () => setCustomerOpen(true),
              },
              {
                label: 'Scan a barcode photo',
                icon: 'scan',
                testId: 'pos-scan-photo-btn',
                onSelect: () => photoInputRef.current?.click(),
              },
            ]}
          />
          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            data-testid="pos-scan-photo-input"
            onChange={(e) => {
              void handleImageScan(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {printSetupOpen && (
        <GlassPanel
          data-testid="print-setup-panel"
          className="flex flex-wrap items-end gap-4 px-4 py-3 text-xs"
        >
          <label className="ds-field-label !mb-0 flex flex-col gap-1">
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
              className="ds-input !min-h-9 max-sm:!min-h-11 !text-xs max-sm:!text-base font-normal normal-case tracking-normal"
            >
              <option value="off">None: print dose slips on the receipt</option>
              {LABEL_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size.replace('x', ' × ')} mm labels
                </option>
              ))}
            </select>
          </label>
          <label className="ds-field-label !mb-0 flex flex-col gap-1">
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
              className="ds-input !min-h-9 max-sm:!min-h-11 !w-40 !text-xs max-sm:!text-base font-normal normal-case tracking-normal"
            />
          </label>
          <PrinterModelSetup
            settings={printSettings}
            onChange={(next) => {
              setPrintSettings(next);
              savePrintSettings(next);
            }}
          />
          <DirectPrintSetup
            settings={printSettings}
            onChange={(next) => {
              setPrintSettings(next);
              savePrintSettings(next);
            }}
          />
          <p className="max-w-md text-fg-3">
            Pharmacy name, address and TIN (if any) come from the licence. Instructions come from
            the dose shorthand on each line (e.g. 1x3x5). Setting is kept on this device only.
          </p>
        </GlassPanel>
      )}

      {/* Optional Customer Bar (F2) */}
      {customerOpen && (
        <SellPatientBar
          label={customerLabel}
          patientId={patientId}
          inputRef={customerInputRef}
          onChange={(label, id) => {
            setCustomerLabel(label);
            setPatientId(id);
          }}
          onClose={() => setCustomerOpen(false)}
          onPrescription={() => setRxOpen(true)}
        />
      )}
      {rxOpen && (
        <PrescriptionFlow
          patient={patientId ? { id: patientId, name: customerLabel } : null}
          onClose={() => setRxOpen(false)}
          catalogue={{ search: (q, n) => catalogue.search(q, n), products: productsById }}
          onAddToCart={(matches, id) => void addRxItems(matches, id)}
        />
      )}
      {guideMode !== 'off' && signedInUser && (
        <Suspense fallback={null}>
          <GuidedSalePanel
            mode={guideMode}
            userId={signedInUser.id}
            cart={cart}
            productsById={productsById}
            catalogVersion={catalogVersion}
            ruleLibraryJson={guidedSale?.ruleLibraryJson ?? ''}
            onAddProduct={addGuidedProduct}
            requestApproval={requestApproval}
          />
        </Suspense>
      )}
      {voiceSaleEnabled && voiceOpen && signedInUser && !catalogue.remoteEditOwed && (
        <Suspense fallback={null}>
          <VoiceSalePanel
            open={voiceOpen}
            userId={signedInUser.id}
            userRole={signedInUser.role}
            dutyScope={dutyScope}
            canDutySignIn={canPermission('duty.sign_in')}
            locked={locked}
            productsById={productsById}
            catalogVersion={catalogVersion}
            searchCatalogue={(q, limit) => catalogue.search(q, limit)}
            defaultUnitChoice={saleUnitChoiceRef.current}
            onAddLines={addVoiceLines}
            onClose={() => setVoiceOpen(false)}
            requestApproval={requestApproval}
          />
        </Suspense>
      )}

      {/* Alerts */}
      {rescanRequired && (
        <Banner
          tone="low"
          role="alert"
          data-testid="pos-rescan-reminder"
          className="!py-3 !text-sm"
        >
          An additional item was not added. Scan or select it again, then dismiss this reminder.
          <Button size="sm" variant="ghost" onClick={() => setRescanRequired(false)}>
            Dismiss rescan reminder
          </Button>
        </Banner>
      )}
      {safetyAlert && (
        <Banner
          tone="expired"
          role="alert"
          data-testid="pos-safety-alert"
          className="flex items-start gap-2 !py-3 !text-sm !font-semibold"
        >
          <Icon name="warn" size={18} className="mt-0.5 shrink-0" />
          <span>{safetyAlert}</span>
        </Banner>
      )}
      {unknownBatch && (
        <Banner tone="low" role="alert" data-testid="pos-unknown-batch" className="!py-3 !text-sm">
          <p className="font-medium">
            {unknownBatch.stockless
              ? `Batch ${unknownBatch.batchNo} of ${unknownBatch.brandName} shows no stock on this system.`
              : `Batch ${unknownBatch.batchNo} of ${unknownBatch.brandName} is not on record here.`}{' '}
            It could be a pack that was never received, or a recalled batch. Check the pack before
            selling.
          </p>
          {unknownBatch.guessed && (
            <p className="mt-1" data-testid="pos-unknown-batch-guessed">
              {guessedSentence('batch')}
            </p>
          )}
          <div className="mt-2 flex gap-2">
            <Button
              variant="warm"
              size="sm"
              data-testid="unknown-batch-sell"
              onClick={() => {
                const target = unknownBatch;
                setUnknownBatch(null);
                // It came from a scan: the whole pack, as a scan adds.
                addProductToCart(target.productId, 1, undefined, { unitChoice: 'pack' });
              }}
            >
              Sell from the next batch (FEFO)
            </Button>
            <Button
              size="sm"
              data-testid="unknown-batch-cancel"
              onClick={() => setUnknownBatch(null)}
            >
              Cancel
            </Button>
          </div>
        </Banner>
      )}
      {statusBanner && (
        <Banner tone="brand" data-testid="pos-status-banner">
          {statusBanner}
        </Banner>
      )}

      {/* Parked Carts Tabs */}
      {parkedCarts.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-fg-3">Parked:</span>
          {parkedCarts.map((pc) => (
            <Pill
              as="button"
              key={pc.id}
              tone="low"
              data-testid={`parked-cart-${pc.id}`}
              onClick={() => {
                void resumeParkedCart(pc);
              }}
            >
              <Icon name="pause" size={13} />
              {pc.label}
            </Pill>
          ))}
        </div>
      )}

      {/* Main POS Grid: Search + Cart */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start">
        {/* Search Column */}
        <GlassPanel
          as="section"
          area="sales"
          className="p-4 max-sm:p-3 lg:col-span-5 xl:col-span-6"
        >
          <label htmlFor="pos-search" className="sr-only">
            Scan or search
          </label>
          <div className="ds-scanrow flex items-stretch gap-2">
            <div className="min-w-0 flex-1">
              <Input
                ref={searchInputRef}
                id="pos-search"
                data-testid="pos-search-input"
                type="text"
                autoFocus
                icon="scan"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder={isPhone ? 'Scan or type a name…' : 'USB scanner or product name…'}
                title={
                  isPhone
                    ? undefined
                    : 'Scan with a USB or Bluetooth barcode scanner in keyboard mode.'
                }
                aria-describedby="pos-scan-hint"
                autoComplete="off"
              />
            </div>
            <SellScanControl
              isPhone={isPhone}
              onDetected={(text) => {
                setSafetyAlert(null);
                handleBarcodeOrGs1Scan(text, !isPhone);
                // The field keeps the focus after a scan, so the next scan or key goes straight
                // into it (after the scanner closes). Not on a phone: that would raise the keyboard.
                if (!isPhone) window.setTimeout(() => searchInputRef.current?.focus(), 0);
              }}
            />
          </div>
          <p id="pos-scan-hint" className="sr-only">
            {isPhone
              ? 'Use the camera to scan a barcode.'
              : 'Scan a pack with a USB or Bluetooth barcode scanner in keyboard mode.'}{' '}
            You can also type &ldquo;3*amox&rdquo; to add 3.
          </p>

          <SearchResultsList
            hits={hits}
            selectedIdx={selectedHitIdx}
            productsById={productsById}
            saleUnitChoice={saleUnitChoice}
            onPick={pickSearchHit}
            onSuggest={suggestAlternative}
          />
          {query.trim().length >= 2 && hits.length === 0 && onAddProduct && (
            <div className="py-4 text-center" data-testid="pos-no-match">
              <p className="text-sm text-fg-2">No product matches &ldquo;{query.trim()}&rdquo;.</p>
              {canAddProduct && (
                <Button variant="tonal" className="mt-2" onClick={() => onAddProduct()}>
                  No match? Add product
                </Button>
              )}
            </div>
          )}
          {query.trim().length >= 2 && !hasGoodMatch && onAddProduct && (
            <NotInYourProducts
              query={query.trim()}
              canAdd={canAddProduct}
              noHits={hits.length === 0}
              onAdd={(prefill) => onAddProduct(prefill)}
            />
          )}
        </GlassPanel>

        {/* Cart Column */}
        <GlassPanel
          as="section"
          level={1}
          area="sales"
          className="flex flex-col justify-between gap-4 p-4 lg:col-span-7 xl:col-span-6"
        >
          <div>
            <div className="mb-3 flex items-center justify-between border-b border-hairline pb-3">
              <h3 className="text-lg font-bold text-fg-1">Active Cart ({cart.length})</h3>
              <Button
                size="sm"
                data-testid="park-cart-btn"
                disabled={cart.length === 0}
                onClick={() => {
                  void parkCurrentCart();
                }}
              >
                Park<span className="ds-hide-xs"> (F4)</span>
              </Button>
            </div>

            {cart.length === 0 ? (
              <p className="py-10 text-center text-sm text-fg-3">
                Scan a barcode or type a medicine name to start a sale.
              </p>
            ) : (
              <ul data-testid="pos-cart-lines" className="space-y-2">
                {cart.map((line, idx) => (
                  <CartLineRow
                    key={line.lineKey}
                    line={line}
                    idx={idx}
                    selected={idx === selectedLineIdx}
                    open={openLineKey === line.lineKey}
                    phone={phone}
                    setQtyShown={setQtyShownFor(line)}
                    newPriceUgx={priceChanges.get(line.lineKey)?.priceUgx ?? null}
                    newPriceUnit={priceChanges.get(line.lineKey)?.unitName ?? null}
                    actions={cartLineActions}
                  />
                ))}
              </ul>
            )}
          </div>

          {/* Totals & Primary Tender Actions */}
          <CartTotalsBar
            netTotalUgx={netCartTotalUgx}
            disabled={cart.length === 0 || submittingSale}
            onExactCash={payExactCash}
            onTender={openTender}
          />
        </GlassPanel>
      </div>

      {/* Tender Modal */}
      {tenderOpen && (
        <TenderDialog
          roundingStep={roundingStep}
          onRoundingStep={setRoundingStep}
          error={tenderError}
          summary={tenderSummary}
          payments={payments}
          momoMethod={momoMethod}
          onMomoMethod={setMomoMethod}
          momoAmountStr={momoAmountStr}
          onMomoAmount={setMomoAmountStr}
          momoRef={momoRef}
          onMomoRef={setMomoRef}
          momoRefInputRef={momoRefInputRef}
          onAddCash={addCashNote}
          onAddMomo={addMomoPayment}
          onRemovePayment={removePayment}
          onCancel={cancelTender}
          onComplete={() => {
            void completeSale();
          }}
          submitting={submittingSale}
        />
      )}

      {/* Shift & Z-Report + Recent Sales Void / Refund Modal */}
      {shiftModalOpen && (
        <Modal label="Shift & Z-Report" data-pos-dialog="shift">
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xl font-bold">Shift &amp; Z-Report</h3>
              <Button variant="ghost" size="sm" onClick={() => setShiftModalOpen(false)}>
                Close
              </Button>
            </div>

            {shiftError && (
              <Banner
                tone="expired"
                role="alert"
                data-testid="shift-error"
                className="!py-2 !text-xs"
              >
                {shiftError}
              </Banner>
            )}
            {!activeShiftId ? (
              <div className="space-y-2">
                <p className="text-sm text-fg-2">{SHIFT_DRAWER_NOTE}</p>
                <div className="flex items-end gap-2">
                  <div className="flex-1">
                    <label className="ds-field-label">Opening Float (UGX)</label>
                    <input
                      type="number"
                      step="1"
                      value={openingFloatStr}
                      onChange={(e) => setOpeningFloatStr(e.target.value)}
                      className="ds-input ds-num"
                    />
                  </div>
                  <Button
                    variant="primary"
                    onClick={() => {
                      void handleOpenShift();
                    }}
                  >
                    Open Shift
                  </Button>
                </div>
              </div>
            ) : (
              zReport && (
                <div className="space-y-3 text-sm">
                  <GlassPanel
                    level={0}
                    className="ds-num grid grid-cols-1 gap-2 p-3 text-xs font-semibold sm:grid-cols-2"
                  >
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
                  </GlassPanel>
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <label className="ds-field-label">Counted Cash (UGX)</label>
                      <input
                        type="number"
                        step="1"
                        value={countedCashStr}
                        onChange={(e) => setCountedCashStr(e.target.value)}
                        className="ds-input ds-num"
                      />
                    </div>
                    <Button
                      variant="primary"
                      onClick={() => {
                        void handleCloseShift();
                      }}
                    >
                      Close Shift
                    </Button>
                  </div>
                </div>
              )
            )}

            {recentSales.length > 0 && (
              <div>
                <h4 className="ds-field-label">Recent Sales</h4>
                <ul className="max-h-48 divide-y divide-hairline overflow-y-auto text-sm">
                  {recentSales.map((s) => (
                    <li key={s.id} className="flex items-center justify-between gap-2 py-2">
                      <span>
                        <span className="ds-num font-semibold">{s.number}</span> · {s.status}
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="ds-num font-semibold">{formatUgx(ugx(s.totalUgx))}</span>
                        {s.status === 'completed' && (
                          <>
                            <Button
                              size="sm"
                              variant="tonal"
                              area="wholesale"
                              data-testid="sale-refund-btn"
                              onClick={() => {
                                void requestRefundSale(s);
                              }}
                            >
                              Refund
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              data-testid="sale-void-btn"
                              onClick={() => requestVoidSale(s)}
                            >
                              Void
                            </Button>
                          </>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
