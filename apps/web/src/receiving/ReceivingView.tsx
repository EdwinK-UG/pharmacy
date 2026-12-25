import { SpeakQuantity } from '../label-capture/SpeakQuantity.js';
import { ReceivePack } from './ReceivePack.js';
import { LabelButton } from '../label-capture/LabelCapture.js';
import { isAndroidShell } from '../android-shell.js';
import { practiceInvoice } from '../test-data/practice-invoice.js';
import { CameraScanButton } from '../ui/CameraScanner.js';
import { phoneHub } from '../phone-link/hub.js';
import { PhoneLinkButton } from '../phone-link/PhoneLinkButton.js';
import { describeSaved, saveFile } from '../files/save-file.js';
import {
  divRoundHalfUpUgx,
  formatUgx,
  autoBatchNo,
  generateUlid,
  isNonMedicine,
  NO_EXPIRY_DATE,
  loadSettings,
  nextAutoBatchSeq,
  nextDocumentNumber,
  parseScanInput,
  supplierShortCode,
  toKampalaIsoDate,
  ugx,
  type BatchMergeCandidate,
} from '@dawa/core';
import {
  buildConsentedCaptureBundle,
  draftFromCloudInvoice,
  extractInvoiceFromTableRows,
  inferColumnMapping,
  matchInvoiceLine,
  normalizeBatchNo,
  normalizeDescriptionKey,
  normalizeExpiry,
  normalizePack,
  parsePhotoLayout,
  PHOTO_COLUMN_KEYS,
  rowNumberRemovedFrom,
  serializePhotoLayout,
  suggestSellingPriceUgx,
  validateDraftGrn,
  type CellConfidence,
  type CellFieldName,
  type CsvColumnMap,
  type DraftInvoice,
  type DraftInvoiceLine,
  type LearnedSupplierAlias,
  type MatchableProduct,
  type PhotoColumnKey,
  type PhotoColumnLayout,
  type PhotoPageResult,
  type ReaderFlags,
} from '@dawa/ingest';
import { NON_DRUG_ITEMS, type NdaEntry } from '@dawa/core/reference';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { actorId } from '../auth/session.js';
import { getAppLedger } from '../db/client.js';
import { loadAllNdaEntries } from '../reference/nda-client.js';
import { BatchMergeNote } from './BatchMergeNote.js';
import { GrnRecordPanel } from './GrnRecordPanel.js';
import {
  planGrnBatches,
  pendingQuestions,
  choiceKey,
  type StaffChoice,
} from './batch-merge-plan.js';
import {
  applyDeliveryLabel,
  applyLineEdit,
  productLabel,
  emptyLabelAmounts,
  labelUnitProblem,
} from './line-edit.js';
import { readInvoiceTable } from './read-table.js';
import { appendPhotoPageLines, dropLineConfidences, newPageConfidences } from './photo-append.js';
import { resolveReaderFlags } from './reader-flags.js';
import {
  handleGs1Key,
  mapGroupSeparatorSubstitute,
  readGroupSeparatorSubstitute,
} from '../pos/hid-scanner.js';
import type { QuickAddPrefill } from '../components/QuickAddProductModal.js';
import {
  buildQuickAddPrefill,
  matchPatchForNewProduct,
  type QuickAddSaved,
} from './quick-add-prefill.js';
import { PackPhotoButton, PackPhotoPanel } from '../packscan/PackPhoto.js';
import { usePackPhoto } from '../packscan/use-pack-photo.js';
import type { CloudInvoiceResponse } from '@dawa/cloud-reading';
import { ReadingToggle } from '../reading/ReadingToggle.js';
import { matchInvoiceInCloud, readInvoiceInCloud } from '../reading/cloud-client.js';
import { cloudMaxWanted } from '../reading/mode.js';
import { headerCheckFrom, headerNeedsCheck, type HeaderCheck } from './header-check.js';
import { applyCloudPicks, planCloudMatch } from './cloud-match.js';
import { loadCloudIdentity } from '../reading/identity.js';
import { CloudReadError } from '../reading/policy.js';
import { newReadSessionId } from '../reading/session-id.js';
import { useReadingFlow } from '../reading/useReadingFlow.js';
import { GUESSED_NOTE, GUESSED_NOTE_TITLE, packFieldsFromScan } from '../products/scan-code.js';
import { noExpiryAfterRematch, showNoExpiryTick } from './no-expiry.js';
import {
  buildNewBatchLine,
  buildUseScannedPatch,
  resolveScanToTick,
  type ScanTickOutcome,
  type ScanTickScan,
} from './scan-to-tick.js';
import { InfoTip } from '../ui/InfoTip.js';
import { isStaleModuleError, markUnsavedWork } from '../stale-version.js';

interface SupplierOption {
  id: string;
  name: string;
  tin: string | null;
}

interface RecentGrnSummary {
  id: string;
  grnNo: string;
  supplierName: string;
  invoiceNo: string;
  totalUgx: number;
  postedAt: string;
}

export interface ReceivingViewProps {
  catalogVersion: number;
  onGrnPosted?: () => void;
  /**
   * Opens Quick Add (the app's one add-product form). `prefill` starts the form from an invoice
   * line; `onSaved` hears about the product that was created, so the line can be matched to it.
   */
  onNewProduct?: (prefill?: QuickAddPrefill, onSaved?: (saved: QuickAddSaved) => void) => void;
}

/** The product select's "create it" choice. Never a product id (those start with `prod-`). */
const NEW_PRODUCT_OPTION = '__new_product__';

/** Unsettled lines that get register suggestions straight away on import. */
const EAGER_SUGGESTION_LINES = 10;

const PHOTO_COLUMN_LABELS: Record<PhotoColumnKey, string> = {
  serial: 'Serial no.',
  description: 'Description',
  pack: 'Pack',
  batchNo: 'Batch',
  expiryDate: 'Expiry',
  invoicedQty: 'Quantity',
  unitCostUgx: 'Rate',
  lineTotalUgx: 'Amount',
  tax: 'Tax',
  ignore: 'Ignore',
};

/**
 * The banner text for a failed step. A screen part that could not load means the till is on an
 * older version than the site: say that plainly (the app moves onto the new version, or its notice
 * says what to do) instead of the browser's message about a module.
 */
function errorText(err: unknown): string {
  if (isStaleModuleError(err)) {
    return 'Part of this screen could not load because DawaTill was updated. The till moves onto the new version by itself; if it does not, follow the notice at the top of the screen.';
  }
  return err instanceof Error ? err.message : String(err);
}

function emptyDraft(): DraftInvoice {
  return {
    sourceTier: 'MANUAL',
    supplierName: '',
    invoiceNo: '',
    invoiceDate: toKampalaIsoDate(Date.now()),
    subtotalUgx: 0,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: 0,
    lines: [],
  };
}

/**
 * Width of a grid cell from its content (RX1): the input is as wide as the value (plus one
 * character of room), between a minimum and a maximum, so a batch like "BDAUV0079" or a long pack
 * text shows completely without clicking into the cell. `.rcv-fit` (ds.css) turns the number into
 * a width in `ch`; engines with `field-sizing: content` size the field by the browser instead.
 */
function fit(value: string | number | null | undefined, min: number, max: number): CSSProperties {
  const n = Math.min(max, Math.max(min, String(value ?? '').length + 1));
  return { '--fit': n, '--fit-min': min, '--fit-max': max } as CSSProperties;
}

/**
 * "from the pack code" under a batch or expiry a scanned pack filled. When the scanner left out the
 * code's separators the split was a guess, so the note turns amber and asks for a check (R5-S6).
 */
function FromPackNote({ testId, guessed }: { testId: string; guessed: boolean }) {
  return guessed ? (
    <div
      data-testid={testId}
      className="mt-0.5 text-[11px] text-amber-800"
      title={GUESSED_NOTE_TITLE}
    >
      {GUESSED_NOTE}
    </div>
  ) : (
    <div data-testid={testId} className="mt-0.5 text-[11px] text-slate-500">
      from the pack code
    </div>
  );
}

/** Product description: wraps onto as many lines as the name needs instead of hiding its end. */
function DescriptionField(props: {
  value: string;
  onChange: (v: string) => void;
  lowConf: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Engines with `field-sizing: content` grow the box themselves; the others are measured here,
    // on every edit and whenever the column width changes (window resize, invoice preview opening).
    if (typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content')) return;
    const measure = (): void => {
      el.style.height = 'auto';
      el.style.height = `${String(el.scrollHeight)}px`;
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    let lastWidth = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === lastWidth) return;
      lastWidth = el.clientWidth;
      measure();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [props.value]);
  return (
    <textarea
      ref={ref}
      rows={1}
      value={props.value}
      placeholder="Item description"
      onChange={(e) => props.onChange(e.target.value.replace(/[\r\n]+/g, ' '))}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.preventDefault();
      }}
      className={`rcv-desc w-full rounded border px-2 py-1 text-xs ${
        props.lowConf ? 'border-amber-400 bg-amber-50' : 'border-slate-300'
      }`}
    />
  );
}

export function ReceivingView({ catalogVersion, onGrnPosted, onNewProduct }: ReceivingViewProps) {
  const [suppliers, setSuppliers] = useState<SupplierOption[]>([]);
  const [selectedSupplierId, setSelectedSupplierId] = useState<string>('');
  const [newSupplierName, setNewSupplierName] = useState('');
  const [addingSupplier, setAddingSupplier] = useState(false);

  const [catalogue, setCatalogue] = useState<MatchableProduct[]>([]);
  const [aliases, setAliases] = useState<LearnedSupplierAlias[]>([]);
  const [existingInvoicesBySupplier, setExistingInvoicesBySupplier] = useState<
    Map<string, string[]>
  >(() => new Map());
  // Batches already in stock, so a receipt of the same batch adds to it (ADR-022).
  const [existingBatches, setExistingBatches] = useState<BatchMergeCandidate[]>([]);
  // What staff chose for a line whose batch exists with another expiry, by `choiceKey`.
  const [batchChoices, setBatchChoices] = useState<Record<string, StaffChoice | undefined>>({});
  const [lastCostByProduct, setLastCostByProduct] = useState<Map<string, number>>(() => new Map());
  const [savedTemplatesBySupplier, setSavedTemplatesBySupplier] = useState<
    Map<string, CsvColumnMap>
  >(() => new Map());
  // Photo layouts the clerk confirmed, per supplier (supplier.template_saved, sourceKind 'ocr').
  const [photoLayoutsBySupplier, setPhotoLayoutsBySupplier] = useState<
    Map<string, PhotoColumnLayout>
  >(() => new Map());
  // The photo being read: its OCR tokens (so columns can be changed without OCR again) and the
  // columns used. Null for any other source.
  const [photoSession, setPhotoSession] = useState<{
    pages: PhotoPageResult[];
    flags: ReaderFlags;
    layout: PhotoColumnLayout | null;
    sources: Array<string | null | undefined>;
  } | null>(null);
  // An invoice read by the cloud reader: its pages share one id so they count once (ADR-022).
  // Cloud reading Max: invoice details the check changed (shown amber with the reason).
  const [headerCheck, setHeaderCheck] = useState<HeaderCheck | null>(null);
  const [cloudSession, setCloudSession] = useState<{ sessionId: string; pages: number } | null>(
    null,
  );
  const [photoLayoutDraft, setPhotoLayoutDraft] = useState<PhotoColumnLayout | null>(null);
  // Columns the clerk applied by hand: every later page of this invoice is read with them too.
  const [photoOverride, setPhotoOverride] = useState<PhotoColumnLayout | null>(null);
  const draftRef = useRef<DraftInvoice | null>(null);
  // The NDA register for "did you mean" suggestions (loaded in the background, offline).
  const [ndaEntries, setNdaEntries] = useState<readonly NdaEntry[]>([]);
  const readerFlags = useMemo(() => resolveReaderFlags(), []);
  const [recentGrns, setRecentGrns] = useState<RecentGrnSummary[]>([]);
  // Owner setting (default on): a line with no batch anywhere may get a made-up, flagged batch id.
  const [autoBatchAllowed, setAutoBatchAllowed] = useState(true);
  // Products that are not medicines may have no expiry (a cannula, gloves).
  const [expiryOptionalIds, setExpiryOptionalIds] = useState<ReadonlySet<string>>(new Set());

  const [draft, setDraft] = useState<DraftInvoice>(emptyDraft);
  draftRef.current = draft;
  const [confidences, setConfidences] = useState<CellConfidence[]>([]);
  const [acceptedSellPrices, setAcceptedSellPrices] = useState<Record<string, string | null>>({});
  const [markupPct, setMarkupPct] = useState(25);
  const [captureSourceKind, setCaptureSourceKind] = useState<'invoice' | 'pack_photo'>('invoice');

  // CSV/XLSX mapping wizard state
  const [sampleMapping, setSampleMapping] = useState(false);
  const [wizardRows, setWizardRows] = useState<string[][] | null>(null);
  const [wizardSourceTier, setWizardSourceTier] = useState<'T0_CSV' | 'T0_XLSX'>('T0_CSV');
  const [wizardMap, setWizardMap] = useState<CsvColumnMap>({
    description: 0,
    invoicedQty: 1,
    unitCostUgx: 2,
  });

  // Attached document / image preview & Data Capture Kit state
  const [attachedFile, setAttachedFile] = useState<{
    name: string;
    mimeType: string;
    bytes: Uint8Array;
    previewUrl: string | null;
  } | null>(null);
  const [captureConsent, setCaptureConsent] = useState(false);

  // Lines whose batch / expiry came from a GS1 pack code (by row id), until the person edits them.
  // `guessed`: the scanner sent that code without its separators, so the split was a guess (R5-S6).
  const [packFilled, setPackFilled] = useState<
    Record<string, { batch?: boolean; expiry?: boolean; guessed?: boolean } | undefined>
  >({});
  // "Read batch & expiry from a photo": one reading at a time, for the line it was taken for.
  const readingFlow = useReadingFlow();
  const photo = usePackPhoto(undefined, readingFlow);
  const [photoRow, setPhotoRow] = useState<string | null>(null);
  // Scan-to-tick input
  const [scanTickInput, setScanTickInput] = useState('');
  // A scan whose batch/expiry disagrees with the line: the user must choose before anything changes.
  const [scanConflict, setScanConflict] = useState<{
    outcome: Extract<ScanTickOutcome, { kind: 'conflict' }>;
    scan: ScanTickScan;
    guessed: boolean;
  } | null>(null);

  // Status / error banners
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  // Invoice lines being entered are lost by a reload: the till must not reload to update while they
  // are open. A chosen photo alone is not (it is picked again in a moment).
  const unsavedDraft = draft.lines.length > 0 || draft.invoiceNo.trim() !== '';
  useEffect(() => {
    markUnsavedWork('receiving', unsavedDraft);
  }, [unsavedDraft]);
  useEffect(() => () => markUnsavedWork('receiving', false), []);
  /** A GRN post is under way: the button waits, and a second click does nothing. */
  const [posting, setPosting] = useState(false);
  const postingRef = useRef(false);

  const csvInputRef = useRef<HTMLInputElement>(null);
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const photoNextPageInputRef = useRef<HTMLInputElement>(null);

  const loadReferenceData = useCallback(async () => {
    const { db } = await getAppLedger();
    const [supRows, prodRows, genRows, unitRows, bcRows, aliasRows, grnRows, batchRows, tplRows] =
      await Promise.all([
        db
          .selectFrom('suppliers')
          .selectAll()
          .where('active', '=', 1)
          .orderBy('name', 'asc')
          .execute(),
        db
          .selectFrom('products')
          .selectAll()
          .where('active', '=', 1)
          .orderBy('brand_name', 'asc')
          .execute(),
        db.selectFrom('generics').selectAll().execute(),
        db.selectFrom('product_units').selectAll().execute(),
        db.selectFrom('product_barcodes').selectAll().execute(),
        db.selectFrom('supplier_aliases').selectAll().execute(),
        db.selectFrom('grns').selectAll().orderBy('posted_at', 'desc').execute(),
        db.selectFrom('batches').selectAll().orderBy('received_at', 'desc').execute(),
        db.selectFrom('supplier_import_templates').selectAll().execute(),
      ]);

    setAutoBatchAllowed((await loadSettings(db)).receiving.autoBatchId);
    setExpiryOptionalIds(new Set(prodRows.filter((p) => isNonMedicine(p.kind)).map((p) => p.id)));

    const sups: SupplierOption[] = supRows.map((s) => ({
      id: s.id,
      name: s.name,
      tin: s.tin,
    }));
    setSuppliers(sups);
    setSelectedSupplierId((prev) =>
      prev && sups.some((s) => s.id === prev) ? prev : (sups[0]?.id ?? ''),
    );

    const genMap = new Map(genRows.map((g) => [g.id, g.inn_name]));
    const unitsByProd = new Map<string, Array<{ level: string; baseQty: number; name: string }>>();
    for (const u of unitRows) {
      const list = unitsByProd.get(u.product_id);
      const entry = { level: u.level, baseQty: u.base_qty, name: u.name };
      if (list) list.push(entry);
      else unitsByProd.set(u.product_id, [entry]);
    }
    const bcByProd = new Map<string, string[]>();
    for (const b of bcRows) {
      const list = bcByProd.get(b.product_id);
      if (list) list.push(b.code);
      else bcByProd.set(b.product_id, [b.code]);
    }

    const matchable: MatchableProduct[] = prodRows.map((p) => ({
      id: p.id,
      brandName: p.brand_name,
      genericName: p.generic_id ? (genMap.get(p.generic_id) ?? null) : null,
      strength: p.strength_value ? `${p.strength_value}${p.strength_unit ?? ''}` : null,
      dosageForm: p.dosage_form,
      barcodes: bcByProd.get(p.id) ?? [],
      units: unitsByProd.get(p.id) ?? [{ level: 'unit', baseQty: 1, name: 'Unit' }],
    }));
    setCatalogue(matchable);

    setAliases(
      aliasRows.map((a) => ({
        supplierId: a.supplier_id,
        supplierCode: a.supplier_code,
        normalizedDescription: a.normalized_description,
        productId: a.product_id,
        unitLevel: a.unit_level,
      })),
    );

    const invMap = new Map<string, string[]>();
    for (const g of grnRows) {
      if (g.status !== 'posted') continue;
      const list = invMap.get(g.supplier_id);
      if (list) list.push(g.invoice_no);
      else invMap.set(g.supplier_id, [g.invoice_no]);
    }
    setExistingInvoicesBySupplier(invMap);

    const supNameById = new Map(sups.map((s) => [s.id, s.name]));
    setRecentGrns(
      grnRows.slice(0, 8).map((g) => ({
        id: g.id,
        grnNo: g.grn_no,
        supplierName: supNameById.get(g.supplier_id) ?? g.supplier_id,
        invoiceNo: g.invoice_no,
        totalUgx: g.total_ugx,
        postedAt: g.posted_at,
      })),
    );

    const costMap = new Map<string, number>();
    for (const b of batchRows) {
      if (!costMap.has(b.product_id)) {
        costMap.set(b.product_id, b.cost_per_base_unit);
      }
    }
    setLastCostByProduct(costMap);
    setExistingBatches(
      batchRows.map((b) => ({
        id: b.id,
        productId: b.product_id,
        batchNo: b.batch_no,
        expiryDate: b.expiry_date,
        status: b.status as BatchMergeCandidate['status'],
        batchAuto: b.batch_auto === 1,
      })),
    );

    const photoMap = new Map<string, PhotoColumnLayout>();
    const tplMap = new Map<string, CsvColumnMap>();
    for (const t of tplRows) {
      if (t.source_kind === 'ocr') {
        const layout = parsePhotoLayout(t.column_map_json);
        if (layout) photoMap.set(t.supplier_id, layout);
        continue;
      }
      try {
        const parsed = JSON.parse(t.column_map_json) as CsvColumnMap;
        tplMap.set(`${t.supplier_id}:${t.source_kind}`, parsed);
      } catch {
        // ignore malformed template
      }
    }
    setSavedTemplatesBySupplier(tplMap);
    setPhotoLayoutsBySupplier(photoMap);
  }, []);

  useEffect(() => {
    if (!readerFlags.reference) return;
    let live = true;
    loadAllNdaEntries()
      .then((entries) => {
        if (live) setNdaEntries(entries);
      })
      .catch(() => {
        // Suggestions are a convenience: with no register the reader simply offers none.
      });
    return () => {
      live = false;
    };
  }, [readerFlags.reference]);

  useEffect(() => {
    void loadReferenceData();
  }, [loadReferenceData, catalogVersion]);

  // Clean up object URL on unmount or file swap
  useEffect(() => {
    const url = attachedFile?.previewUrl;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [attachedFile]);

  const applyAutoMatching = useCallback(
    (incoming: DraftInvoice, supplierId: string): DraftInvoice => {
      // Ranking the whole NDA register costs ~8 ms a line (4x that on the pilot PC): only the first
      // lines the catalogue does not settle get suggestions now; the rest on request ("Suggest").
      let unsettled = 0;
      const matchedLines = incoming.lines.map((line) => {
        const withId = line.rowId ? line : { ...line, rowId: generateUlid() };
        if (withId.matchedProductId) return withId;
        const m = matchInvoiceLine({
          supplierId: supplierId || null,
          supplierCode: withId.supplierCode ?? null,
          gtin: withId.gtin ?? null,
          description: withId.description,
          packBaseQty: withId.packBaseQty,
          catalogue,
          aliases,
          reference:
            readerFlags.reference && ndaEntries.length > 0 && unsettled < EAGER_SUGGESTION_LINES
              ? { ndaEntries }
              : undefined,
        });
        if (!m.bestMatch) unsettled++;
        if (m.bestMatch) {
          return {
            ...withId,
            matchedProductId: m.bestMatch.productId,
            matchedUnitLevel: m.bestMatch.unitLevel,
            matchSource: m.bestMatch.source,
            matchScore: m.bestMatch.score,
          };
        }
        // Suggestions only: the clerk picks one to start a new product from; nothing is created.
        return m.suggestions.length > 0
          ? { ...withId, referenceSuggestions: m.suggestions }
          : withId;
      });
      return { ...incoming, lines: matchedLines };
    },
    [catalogue, aliases, readerFlags.reference, ndaEntries],
  );

  // The matcher as of the latest render: a cloud read takes seconds, and the catalogue may finish
  // loading (or change) while it runs.
  const applyAutoMatchingRef = useRef(applyAutoMatching);
  applyAutoMatchingRef.current = applyAutoMatching;

  const asOfDateIso = toKampalaIsoDate(Date.now());
  const unitProblem = useMemo(
    () => labelUnitProblem(draft.lines, catalogue),
    [draft.lines, catalogue],
  );
  const validation = useMemo(
    () =>
      validateDraftGrn({
        draft,
        supplierId: selectedSupplierId,
        asOfDateIso,
        existingSupplierInvoiceNos: existingInvoicesBySupplier.get(selectedSupplierId) ?? [],
        lastCostPerBaseUnitByProductId: lastCostByProduct,
        autoBatchAllowed,
        expiryOptionalProductIds: expiryOptionalIds,
      }),
    [
      draft,
      selectedSupplierId,
      asOfDateIso,
      existingInvoicesBySupplier,
      lastCostByProduct,
      autoBatchAllowed,
      expiryOptionalIds,
    ],
  );

  // Which lines add to a batch that is already in stock, and which need an answer first.
  const mergePlan = useMemo(() => {
    const byId = new Map(catalogue.map((p) => [p.id, p]));
    return planGrnBatches(
      draft.lines.map((l, idx) => {
        const prod = l.matchedProductId ? byId.get(l.matchedProductId) : undefined;
        const unit = prod?.units.find((u) => u.level === l.matchedUnitLevel) ?? prod?.units[0];
        const base = unit?.baseQty ?? l.packBaseQty;
        return {
          rowKey: l.rowId ?? String(idx),
          productId: l.matchedProductId ?? null,
          batchNo: l.batchNo,
          expiryDate: l.noExpiry ? NO_EXPIRY_DATE : (l.expiryDate ?? asOfDateIso),
          qtyBase: (l.receivedQty + l.freeQty) * base,
          willBeAuto: l.noBatchOnInvoice === true && !normalizeBatchNo(l.batchNo),
        };
      }),
      existingBatches,
      batchChoices,
    );
  }, [catalogue, draft.lines, existingBatches, batchChoices, asOfDateIso]);

  const lowConfKeySet = useMemo(() => {
    const s = new Set<string>();
    for (const c of confidences) {
      if (c.confidence < 0.85) {
        s.add(`${String(c.lineIndex)}:${c.field}`);
      }
    }
    return s;
  }, [confidences]);

  const isLowConf = (lineIndex: number, field: CellFieldName): boolean =>
    lowConfKeySet.has(`${String(lineIndex)}:${field}`);
  /** Border for a number cell: amber when the reader was unsure of it (PR #170 review). */
  const numBorder = (lineIndex: number, field: CellFieldName): string =>
    isLowConf(lineIndex, field) ? 'border-amber-400 bg-amber-50' : 'border-slate-300';

  /** What each description was read as, by line (for the "was: ..." hint). */
  const readDescriptions = useMemo(() => {
    const m = new Map<number, string>();
    for (const c of confidences) if (c.field === 'description') m.set(c.lineIndex, c.rawText);
    return m;
  }, [confidences]);

  async function handleCreateSupplier() {
    const name = newSupplierName.trim();
    if (!name) return;
    setErrorBanner(null);
    const { bus, deviceId } = await getAppLedger();
    const supplierId = `sup-${generateUlid()}`;
    await bus.dispatch(
      {
        type: 'supplier.upserted',
        payload: {
          supplierId,
          fields: { name, tin: null },
        },
      },
      {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorId(),
      },
    );
    setNewSupplierName('');
    setAddingSupplier(false);
    await loadReferenceData();
    setSelectedSupplierId(supplierId);
    setStatusBanner(`Supplier "${name}" added.`);
  }

  async function handleCsvOrXlsxUpload(file: File | null, sample = false) {
    if (!file) return;
    setErrorBanner(null);
    setStatusBanner(null);
    setPhotoSession(null);
    setCloudSession(null);
    setPhotoLayoutDraft(null);
    setPhotoOverride(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const isXlsx = /\.xlsx?$/i.test(file.name);
      const rows = await readInvoiceTable(bytes, isXlsx);
      if (rows.length < 2) {
        setErrorBanner('File needs a header row and at least one invoice line.');
        return;
      }
      setAttachedFile({
        name: file.name,
        mimeType:
          file.type ||
          (isXlsx
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : 'text/csv'),
        bytes,
        previewUrl: null,
      });
      const tplKey = `${selectedSupplierId}:${isXlsx ? 'xlsx' : 'csv'}`;
      const savedMap = selectedSupplierId ? savedTemplatesBySupplier.get(tplKey) : undefined;
      setWizardMap((sample ? undefined : savedMap) ?? inferColumnMapping(rows[0] ?? []));
      setWizardSourceTier(isXlsx ? 'T0_XLSX' : 'T0_CSV');
      setSampleMapping(sample);
      setWizardRows(rows);
    } catch (err) {
      setErrorBanner(errorText(err));
    }
  }

  async function applyWizardMapping() {
    if (!wizardRows) return;
    const supplierObj = suppliers.find((s) => s.id === selectedSupplierId);
    const extracted = extractInvoiceFromTableRows(wizardRows, wizardMap, {
      sourceTier: wizardSourceTier,
      supplierName: supplierObj?.name ?? draft.supplierName,
      invoiceNo: sampleMapping && !draft.invoiceNo.trim() ? 'TEST-001' : draft.invoiceNo,
      invoiceDate: draft.invoiceDate ?? asOfDateIso,
    });
    const matched = applyAutoMatching(extracted, selectedSupplierId);
    setAcceptedSellPrices({});
    setDraft(matched);
    setHeaderCheck(null);
    setConfidences(extracted.confidences);
    setWizardRows(null);

    if (sampleMapping) {
      setStatusBanner(
        'Sample invoice imported. Check the three product matches and amounts before posting.',
      );
      return;
    }
    // Remember column mapping per supplier in the ledger
    if (selectedSupplierId) {
      const { bus, deviceId } = await getAppLedger();
      await bus.dispatch(
        {
          type: 'supplier.template_saved',
          payload: {
            templateId: `tpl-${selectedSupplierId}-${wizardSourceTier.toLowerCase()}`,
            supplierId: selectedSupplierId,
            name: `${supplierObj?.name ?? 'Supplier'} ${wizardSourceTier} template`,
            sourceKind: wizardSourceTier === 'T0_XLSX' ? 'xlsx' : 'csv',
            columnMapJson: JSON.stringify(wizardMap),
            updatedAt: new Date().toISOString(),
          },
        },
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId,
          actorUserId: actorId(),
        },
      );
      await loadReferenceData();
    }
    setStatusBanner(
      `Imported ${String(matched.lines.length)} line(s) via ${wizardSourceTier} (mapping remembered).`,
    );
  }

  async function handlePdfUpload(file: File | null) {
    if (!file) return;
    setErrorBanner(null);
    setStatusBanner(null);
    setPhotoSession(null);
    setCloudSession(null);
    setPhotoLayoutDraft(null);
    setPhotoOverride(null);
    setBusyMessage('Extracting digital PDF text layer (T0)...');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      setAttachedFile({
        name: file.name,
        mimeType: 'application/pdf',
        bytes,
        previewUrl: null,
      });
      const { extractInvoiceFromPdfFile } = await import('./pdf-extractor.js');
      const extracted = await extractInvoiceFromPdfFile(file);
      const matched = applyAutoMatching(extracted, selectedSupplierId);
      setAcceptedSellPrices({});
      setDraft(matched);
      setHeaderCheck(null);
      setConfidences(extracted.confidences);
      setStatusBanner(`Extracted ${String(matched.lines.length)} line(s) from digital PDF (T0).`);
    } catch (err) {
      setErrorBanner(errorText(err));
    } finally {
      setBusyMessage(null);
    }
  }

  /** Reads an invoice photo. `appendPage`: it is the next page of the invoice already on screen. */
  /**
   * Reads an invoice photo with the reader this device and shop chose (ADR-022): cloud first, with
   * the offline / upgrade prompts and the automatic fall back; or the reader on this computer.
   * `appendPage`: it is the next page of the invoice already on screen.
   */
  async function handlePhotoUpload(file: File | null, appendPage = false) {
    if (!file) return;
    // The next page of an invoice read on this computer is read on this computer.
    if (appendPage && photoSession !== null) return runOfflinePhoto(file, true);
    setErrorBanner(null);
    setStatusBanner(null);
    const append = appendPage && cloudSession !== null;
    const sessionId = append && cloudSession ? cloudSession.sessionId : newReadSessionId();
    try {
      const max = cloudMaxWanted();
      const outcome = await readingFlow.read<CloudInvoiceResponse, undefined>({
        cloud: async () => {
          setBusyMessage(
            max
              ? 'Reading the invoice with cloud reading Max (read, then checked)...'
              : 'Reading the invoice with cloud reading...',
          );
          const identity = await loadCloudIdentity();
          if (!identity) throw new CloudReadError('licence_invalid', 'No licence on this computer');
          return readInvoiceInCloud([file], sessionId, identity, max ? { max: true } : {});
        },
        offline: async () => {
          await (append ? runOfflineNextPage(file) : runOfflinePhoto(file, false));
          return undefined;
        },
      });
      if (outcome.source === 'cancelled') return;
      if (outcome.source === 'cloud') {
        const added = await applyCloudInvoice(file, outcome.value, sessionId, append);
        if (outcome.value.meta.mode === 'max') await runCloudMatch(added, sessionId);
        else if (max) {
          const note =
            'Cloud reading Max is off on the reader, so this invoice was read with normal cloud reading.';
          setStatusBanner((prev) => (prev ? `${note} ${prev}` : note));
        }
      } else if (outcome.fellBack) {
        const note = outcome.fellBack.message;
        setStatusBanner((prev) => (prev ? `${note} ${prev}` : note));
      }
    } catch (err) {
      setErrorBanner(errorText(err));
    } finally {
      setBusyMessage(null);
    }
  }

  // Phone link (ADR-023): what the phone sends lands here as if it were typed or chosen on this
  // computer. Latest-closure refs, so a handler registered once always runs the current code.
  const phoneRefs = useRef({
    photoUpload: handlePhotoUpload,
    scanToTick: handleScanToTick,
    readPack: photo.read,
  });
  phoneRefs.current = {
    photoUpload: handlePhotoUpload,
    scanToTick: handleScanToTick,
    readPack: photo.read,
  };
  // The line a pack photo from the phone is for: set by the phone photo button on that line.
  const phonePackRow = useRef<string | null>(null);
  const phoneInvoiceChain = useRef<Promise<void>>(Promise.resolve());
  useEffect(
    () =>
      phoneHub.register({
        barcode: (text) => {
          phoneRefs.current.scanToTick(text);
        },
        invoice: (file, meta) => {
          // Pages arrive in order; each is read after the one before has finished and the screen has
          // shown it, so a later page is appended to the invoice and never starts a new one.
          phoneInvoiceChain.current = phoneInvoiceChain.current.then(async () => {
            await phoneRefs.current.photoUpload(file, (meta.page ?? 1) > 1);
            await new Promise((r) => setTimeout(r, 150));
          });
        },
        pack: (file) => {
          const row = phonePackRow.current;
          if (!row) return false;
          setPhotoRow(row);
          void phoneRefs.current.readPack(file);
          return true;
        },
      }),
    [],
  );

  function attachInvoicePhoto(file: File) {
    return file.arrayBuffer().then((buf) => {
      setAttachedFile({
        name: file.name,
        mimeType: file.type || 'image/png',
        bytes: new Uint8Array(buf),
        previewUrl: URL.createObjectURL(file),
      });
    });
  }

  /**
   * Cloud reading Max, step 3 (ADR-040): for the lines just added that this pharmacy's own product
   * search did not settle, the cloud picks one of the search's own top five products, or none. Only
   * product names, strength, form and pack sizes are sent. The pick fills the product cell; staff
   * still check and tick every line. If matching fails, the lines stay as the search left them.
   */
  async function runCloudMatch(added: readonly DraftInvoiceLine[], sessionId: string) {
    const plan = planCloudMatch({
      lines: added,
      fromIndex: 0,
      catalogue,
      aliases,
      supplierId: selectedSupplierId || null,
    });
    if (plan.lines.length === 0) return;
    setBusyMessage('Matching the lines to your products...');
    try {
      const identity = await loadCloudIdentity();
      if (!identity) return;
      const resp = await matchInvoiceInCloud(plan.lines, sessionId, identity);
      setDraft((prev) => ({ ...prev, lines: applyCloudPicks(prev.lines, plan, resp.picks).lines }));
      const asked = resp.picks.filter((p) => plan.byLine.has(p.line));
      const picked = asked.filter((p) => p.pick !== null).length;
      const none = asked.length - picked;
      const note = `Cloud check picked a product for ${String(picked)} line(s)${
        none > 0 ? ` and found none of your products fits ${String(none)}` : ''
      }. Check each product before you tick the line.`;
      setStatusBanner((prev) => (prev ? `${prev} ${note}` : note));
    } catch (err) {
      const note = `Product matching did not run (${errorText(err)}). Match those lines by hand.`;
      setStatusBanner((prev) => (prev ? `${prev} ${note}` : note));
    }
  }

  /**
   * Puts a cloud-read invoice (or its next page) into the grid; amber cells need confirming.
   * Returns the lines it added, after the product search.
   */
  async function applyCloudInvoice(
    file: File,
    resp: CloudInvoiceResponse,
    sessionId: string,
    append: boolean,
  ): Promise<DraftInvoiceLine[]> {
    const extracted = draftFromCloudInvoice(resp);
    const matched = applyAutoMatchingRef.current(extracted, selectedSupplierId);
    const notes = resp.notes.length > 0 ? ` ${resp.notes.join(' ')}` : '';
    setCloudSession({ sessionId, pages: (append && cloudSession ? cloudSession.pages : 0) + 1 });
    if (append) {
      const base = draftRef.current?.lines.length ?? 0;
      setDraft((prev) => ({
        ...appendPhotoPageLines(prev, matched.lines, resp.header.total),
        invoiceNo: prev.invoiceNo || matched.invoiceNo,
        invoiceDate: prev.invoiceDate ?? matched.invoiceDate,
      }));
      setConfidences((prev) => [...prev, ...newPageConfidences(extracted.confidences, 0, base)]);
      setHeaderCheck((prev) => headerCheckFrom(resp.header, prev));
      setStatusBanner(
        `Cloud reading: page ${String((cloudSession?.pages ?? 0) + 1)} added ${String(matched.lines.length)} line(s). Check amber cells and tick each line.${notes}`,
      );
      return matched.lines;
    }
    await attachInvoicePhoto(file);
    setPhotoSession(null);
    setPhotoLayoutDraft(null);
    setPhotoOverride(null);
    setAcceptedSellPrices({});
    setDraft(matched);
    setHeaderCheck(headerCheckFrom(resp.header));
    setConfidences(extracted.confidences);
    setStatusBanner(
      `Cloud reading found ${String(matched.lines.length)} line(s). Amber cells need checking; tick each line when the goods are counted.${notes}`,
    );
    return matched.lines;
  }

  /** The next page of a cloud-read invoice, read on this computer (cloud unavailable or declined). */
  async function runOfflineNextPage(file: File) {
    setBusyMessage('Reading the next page on this computer...');
    const { extractInvoiceFromImageFile } = await import('./ocr-extractor.js');
    const extracted = await extractInvoiceFromImageFile(file, { flags: readerFlags });
    const matched = applyAutoMatchingRef.current(extracted.draft, selectedSupplierId);
    const base = draftRef.current?.lines.length ?? 0;
    setDraft((prev) => appendPhotoPageLines(prev, matched.lines, null));
    setConfidences((prev) => [
      ...prev,
      ...newPageConfidences(extracted.draft.confidences, 0, base),
    ]);
    setCloudSession((prev) => (prev ? { ...prev, pages: prev.pages + 1 } : prev));
    setStatusBanner(
      `Read on this computer: ${String(matched.lines.length)} more line(s). Review amber cells and tick each line.`,
    );
  }

  /** The reader on this computer (PaddleOCR): unchanged from before cloud reading. */
  async function runOfflinePhoto(file: File, appendPage = false) {
    setErrorBanner(null);
    setStatusBanner(null);
    setBusyMessage(
      appendPage
        ? 'Reading the next page with offline PaddleOCR (T1)...'
        : 'Running offline PaddleOCR (T1) on invoice photo...',
    );
    try {
      const append = appendPage && photoSession !== null;
      if (!append) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const previewUrl = URL.createObjectURL(file);
        setAttachedFile({
          name: file.name,
          mimeType: file.type || 'image/png',
          bytes,
          previewUrl,
        });
      }
      const { extractInvoiceFromImageFile, rereadPhotoPages } = await import('./ocr-extractor.js');
      const template =
        readerFlags.layoutMemory && selectedSupplierId
          ? (photoLayoutsBySupplier.get(selectedSupplierId) ?? null)
          : null;
      const previousPages = append && photoSession ? photoSession.pages : [];
      const extracted = await extractInvoiceFromImageFile(file, {
        flags: readerFlags,
        template,
        previousPages,
        columnOverride: append ? photoOverride : null,
      });
      const matched = applyAutoMatching(extracted.draft, selectedSupplierId);
      setPhotoSession({
        pages: extracted.pages,
        flags: readerFlags,
        layout: extracted.draft.layout,
        sources: extracted.draft.pageLayoutSources,
      });
      if (!append) setPhotoOverride(null);
      if (!(append && photoOverride)) setPhotoLayoutDraft(extracted.draft.layout);
      if (append) {
        // Only the lines this page added: the earlier pages' lines may have been edited by now, so
        // the page is applied to the draft as it is NOW, never to the one captured at upload time.
        const before = rereadPhotoPages(previousPages, {
          flags: readerFlags,
          template,
          columnOverride: photoOverride,
        }).lines.length;
        const added = matched.lines.slice(before);
        const base = draftRef.current?.lines.length ?? 0;
        const addedConf = newPageConfidences(extracted.draft.confidences, before, base);
        const declared =
          extracted.draft.totalUgx !== extracted.draft.subtotalUgx
            ? extracted.draft.totalUgx
            : null;
        setDraft((prev) => appendPhotoPageLines(prev, added, declared));
        setConfidences((prev) => [...prev, ...addedConf]);
        setStatusBanner(
          `Page ${String(extracted.pages.length)}: ${String(added.length)} more line(s) read. Review amber cells and tick each line.`,
        );
      } else {
        setAcceptedSellPrices({});
        setDraft(matched);
        setHeaderCheck(null);
        setConfidences(extracted.draft.confidences);
        setStatusBanner(
          extracted.draft.templateRejected
            ? 'The saved photo layout for this supplier did not fit this page. Open "Photo columns" below, set the columns, and read it again.'
            : `OCR extracted ${String(matched.lines.length)} line(s). Review amber low-confidence cells and tick each line.`,
        );
      }
    } catch (err) {
      setErrorBanner(errorText(err));
    } finally {
      setBusyMessage(null);
    }
  }

  /** The clerk changed the photo's columns: read the table again from the same OCR text (no OCR). */
  async function applyPhotoColumns() {
    if (!photoSession || !photoLayoutDraft) return;
    const { rereadPhotoPages } = await import('./ocr-extractor.js');
    const reread = rereadPhotoPages(photoSession.pages, {
      flags: photoSession.flags,
      columnOverride: photoLayoutDraft,
    });
    const matched = applyAutoMatching(reread, selectedSupplierId);
    setPhotoOverride(photoLayoutDraft);
    setPhotoSession((prev) =>
      prev ? { ...prev, layout: photoLayoutDraft, sources: reread.pageLayoutSources } : prev,
    );
    setDraft((prev) => ({
      ...matched,
      // keep the header fields as they are on screen (the clerk may have fixed them)
      supplierName: prev.supplierName || matched.supplierName,
      invoiceNo: prev.invoiceNo || matched.invoiceNo,
      invoiceDate: prev.invoiceDate ?? matched.invoiceDate,
    }));
    setConfidences(reread.confidences);
    setStatusBanner(
      `Read again with your columns: ${String(matched.lines.length)} line(s). Review amber cells and tick each line.`,
    );
  }

  /** Remember this supplier's photo columns (confirmed or corrected) for their next photo. */
  async function savePhotoLayout() {
    if (!photoLayoutDraft || !selectedSupplierId) {
      setErrorBanner('Choose the supplier first: the columns are remembered per supplier.');
      return;
    }
    try {
      const supplierObj = suppliers.find((s) => s.id === selectedSupplierId);
      const { bus, deviceId } = await getAppLedger();
      await bus.dispatch(
        {
          type: 'supplier.template_saved',
          payload: {
            templateId: `tpl-${selectedSupplierId}-ocr`,
            supplierId: selectedSupplierId,
            name: `${supplierObj?.name ?? 'Supplier'} photo layout`,
            sourceKind: 'ocr',
            columnMapJson: serializePhotoLayout(photoLayoutDraft),
            updatedAt: new Date().toISOString(),
          },
        },
        { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() },
      );
      await loadReferenceData();
      setStatusBanner(`Photo columns remembered for ${supplierObj?.name ?? 'this supplier'}.`);
    } catch (err) {
      setErrorBanner(errorText(err));
    }
  }

  function addManualLine() {
    setDraft((prev) => {
      const lineIndex = prev.lines.length;
      const nextLine: DraftInvoiceLine = {
        rowId: generateUlid(),
        lineIndex,
        description: '',
        packText: '10x10',
        packBaseQty: 100,
        batchNo: '',
        expiryDate: null,
        invoicedQty: 1,
        receivedQty: 1,
        freeQty: 0,
        unitCostUgx: 0,
        lineTotalUgx: 0,
        verified: false,
      };
      return { ...prev, lines: [...prev.lines, nextLine] };
    });
  }

  // Check again at post time. Different packs or costs may round to the same suggestion.
  function sellOffer(line: DraftInvoiceLine, index: number) {
    const key = line.rowId ?? String(index);
    const price = suggestSellingPriceUgx(line.unitCostUgx, markupPct, 100);
    const signature =
      line.costIssue || line.unitCostUgx <= 0 || price <= 0
        ? null
        : JSON.stringify([
            line.matchedProductId,
            line.matchedUnitLevel,
            line.packBaseQty,
            line.unitCostUgx,
            markupPct,
            price,
          ]);
    return {
      key,
      price,
      signature,
      approved: signature !== null && acceptedSellPrices[key] === signature ? price : null,
    };
  }

  function updateLine(index: number, patch: Partial<DraftInvoiceLine>) {
    if (
      'matchedProductId' in patch ||
      'matchedUnitLevel' in patch ||
      'packBaseQty' in patch ||
      'unitCostUgx' in patch
    ) {
      const key = draft.lines[index]?.rowId ?? String(index);
      setAcceptedSellPrices((prev) => (prev[key] ? { ...prev, [key]: null } : prev));
    }
    setDraft((prev) => {
      const lines = prev.lines.map((l, idx) => (idx === index ? applyLineEdit(l, patch) : l));
      const subtotalUgx = lines.reduce((s, l) => s + l.lineTotalUgx, 0);
      return {
        ...prev,
        lines,
        subtotalUgx,
        totalUgx: subtotalUgx - prev.discountUgx + prev.taxUgx,
      };
    });
  }

  /** Create a catalogue product from this line (or from nothing); a line is matched on save. */
  function startNewProduct(line?: DraftInvoiceLine, index?: number) {
    if (!onNewProduct) return;
    if (!line || index === undefined) {
      onNewProduct();
      return;
    }
    // Lines read from a file may have no row id yet; the line is found again by it on save.
    const rowId = line.rowId ?? generateUlid();
    if (!line.rowId) updateLine(index, { rowId });
    onNewProduct(buildQuickAddPrefill(line), (saved) => {
      // The line may have moved or gone while the form was open: find it again by its row id.
      setDraft((prev) => ({
        ...prev,
        lines: prev.lines.map((l) =>
          l.rowId === rowId ? { ...l, ...matchPatchForNewProduct(l, saved) } : l,
        ),
      }));
    });
  }

  /** Register suggestions for one line, on request (an empty list means "looked, found none"). */
  function suggestForLine(index: number) {
    const line = draft.lines[index];
    if (!line) return;
    const m = matchInvoiceLine({
      supplierId: selectedSupplierId || null,
      description: line.description,
      packBaseQty: line.packBaseQty,
      catalogue,
      aliases,
      reference: { ndaEntries },
    });
    updateLine(index, { referenceSuggestions: m.suggestions });
  }

  /** Start a new product from a register suggestion the clerk picked: the form opens prefilled and is checked. */
  function startNewProductFromSuggestion(
    line: DraftInvoiceLine,
    index: number,
    suggestion: { source: 'nda' | 'non_drug'; refId: string },
  ) {
    if (!onNewProduct) return;
    const rowId = line.rowId ?? generateUlid();
    if (!line.rowId) updateLine(index, { rowId });
    const prefill: QuickAddPrefill = { ...buildQuickAddPrefill(line) };
    if (suggestion.source === 'nda') {
      const entry = ndaEntries.find((e) => e.nda === suggestion.refId);
      if (entry) prefill.nda = entry;
    } else {
      const item = NON_DRUG_ITEMS.find((i) => i.id === suggestion.refId);
      if (item) prefill.nonDrug = item;
    }
    onNewProduct(prefill, (saved) => {
      setDraft((prev) => ({
        ...prev,
        lines: prev.lines.map((l) =>
          l.rowId === rowId ? { ...l, ...matchPatchForNewProduct(l, saved) } : l,
        ),
      }));
    });
  }

  function removeLine(index: number) {
    setAcceptedSellPrices((prev) =>
      Object.fromEntries(
        draft.lines.flatMap((line, i) =>
          line.rowId && i !== index ? [[line.rowId, prev[line.rowId] ?? null]] : [],
        ),
      ),
    );
    setConfidences((prev) => dropLineConfidences(prev, index));
    setDraft((prev) => {
      const lines = prev.lines
        .filter((_, idx) => idx !== index)
        .map((l, idx) => ({ ...l, lineIndex: idx }));
      const subtotalUgx = lines.reduce((s, l) => s + l.lineTotalUgx, 0);
      return {
        ...prev,
        lines,
        subtotalUgx,
        totalUgx: subtotalUgx - prev.discountUgx + prev.taxUgx,
      };
    });
  }

  /**
   * Apply a scan's patch to a line and remember which of batch / expiry it changed, so the line
   * says "from the pack code" until the person edits that field ("check it" when `guessed`).
   */
  function applyPackPatch(index: number, patch: Partial<DraftInvoiceLine>, guessed: boolean) {
    const line = draft.lines[index];
    if (!line) return;
    const rowId = line.rowId ?? generateUlid();
    const batch = patch.batchNo !== undefined && patch.batchNo !== line.batchNo;
    const expiry = patch.expiryDate !== undefined && patch.expiryDate !== line.expiryDate;
    updateLine(index, { ...patch, rowId });
    if (batch || expiry) {
      setPackFilled((prev) => ({
        ...prev,
        [rowId]: {
          batch: batch || prev[rowId]?.batch === true,
          expiry: expiry || prev[rowId]?.expiry === true,
          guessed,
        },
      }));
    }
  }

  function clearPackFlag(index: number, field: 'batch' | 'expiry') {
    const rowId = draft.lines[index]?.rowId;
    if (!rowId || !packFilled[rowId]?.[field]) return;
    setPackFilled((prev) => ({ ...prev, [rowId]: { ...prev[rowId], [field]: false } }));
  }

  function handleScanToTick(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    setScanTickInput('');
    let parsed;
    try {
      parsed = parseScanInput(trimmed);
    } catch {
      setErrorBanner(`Scan-to-tick: "${trimmed}" is not a GS1 DataMatrix or barcode.`);
      return;
    }

    const code =
      parsed.kind === 'gs1'
        ? (parsed.ean13 ?? parsed.gtin14)
        : parsed.kind === 'barcode'
          ? parsed.code
          : null;
    if (!code) {
      setErrorBanner(`Scan-to-tick: "${trimmed}" is not a GS1 DataMatrix or barcode.`);
      return;
    }

    const matchedProd = catalogue.find((p) => p.barcodes.includes(code));
    const scan: ScanTickScan = {
      productId: matchedProd?.id ?? null,
      gtin: parsed.kind === 'gs1' ? parsed.gtin14 : null,
      // A serial (AI 21) is never a batch; a batch too long for GS1 means a lost separator.
      batchNo: packFieldsFromScan(trimmed)?.batchNo ?? null,
      expiryDateIso: parsed.kind === 'gs1' ? parsed.expiryDateIso : null,
    };
    const guessed = parsed.kind === 'gs1' && parsed.separatorsGuessed;
    setScanConflict(null);
    const outcome = resolveScanToTick(draft.lines, scan);

    if (outcome.kind === 'no-match') {
      setErrorBanner(`Scan-to-tick: ${outcome.message}`);
      return;
    }
    if (outcome.kind === 'conflict') {
      setStatusBanner(null);
      setErrorBanner(`Scan-to-tick: ${outcome.message} Nothing was changed; choose below.`);
      setScanConflict({ outcome, scan, guessed });
      return;
    }
    applyPackPatch(outcome.lineIndex, outcome.patch, guessed);
    setErrorBanner(null);
    setStatusBanner(
      outcome.alreadyVerified
        ? `Scan-to-tick: line ${String(outcome.lineIndex + 1)} was already verified.`
        : `Scan-to-tick: verified line ${String(outcome.lineIndex + 1)}.`,
    );
  }

  function resolveScanConflict(choice: 'use-scanned' | 'add-line' | 'keep') {
    const pending = scanConflict;
    setScanConflict(null);
    setErrorBanner(null);
    if (!pending || choice === 'keep') {
      setStatusBanner('Scan-to-tick: kept the invoice line unchanged.');
      return;
    }
    const { outcome, scan, guessed } = pending;
    if (choice === 'use-scanned' && outcome.lineIndex !== null) {
      applyPackPatch(outcome.lineIndex, buildUseScannedPatch(scan), guessed);
      setStatusBanner(
        `Scan-to-tick: line ${String(outcome.lineIndex + 1)} now uses the scanned batch and expiry.`,
      );
      return;
    }
    if (choice === 'add-line') {
      const ref =
        draft.lines[outcome.lineIndex ?? -1] ??
        draft.lines.find((l) => l.matchedProductId === scan.productId);
      if (!ref) return;
      const newRowId = generateUlid();
      setDraft((prev) => ({
        ...prev,
        lines: [...prev.lines, buildNewBatchLine(ref, scan, newRowId, prev.lines.length)],
      }));
      setPackFilled((prev) => ({
        ...prev,
        [newRowId]: { batch: !!scan.batchNo, expiry: !!scan.expiryDateIso, guessed },
      }));
      setStatusBanner(
        'Scan-to-tick: added a new line for the scanned batch. Enter the received quantity.',
      );
    }
  }

  async function handlePostGrn() {
    // One post at a time (R3-S7): a double click used to post the delivery, then try again, be
    // refused as a duplicate invoice, and replace the "Posted" message with that error.
    if (postingRef.current) return;
    postingRef.current = true;
    setPosting(true);
    try {
      await postGrn();
    } finally {
      postingRef.current = false;
      setPosting(false);
    }
  }

  async function postGrn() {
    setErrorBanner(null);
    setStatusBanner(null);

    if (!selectedSupplierId) {
      setErrorBanner('Select or add a supplier before posting the GRN.');
      return;
    }
    if (!draft.invoiceNo.trim()) {
      setErrorBanner('Enter the supplier invoice number before posting.');
      return;
    }
    if (unitProblem) {
      setErrorBanner(unitProblem);
      return;
    }
    if (!validation.canPost) {
      setErrorBanner(validation.errors[0]?.message ?? 'Fix all validation errors before posting.');
      return;
    }

    try {
      const { db, bus, deviceId } = await getAppLedger();
      const grnNo = await nextDocumentNumber(db, 'GRN', deviceId);
      const grnId = `grn-${generateUlid()}`;
      const postedAt = new Date().toISOString();
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorId(),
        asOfDateIso,
      };

      const productById = new Map(catalogue.map((p) => [p.id, p]));
      // A line marked "No batch on invoice" with no batch from the pack gets a made-up id, flagged
      // as automatic: NB-<supplier>-<yyyymmdd>-<n>, numbered after the highest already used.
      const supplierName = suppliers.find((x) => x.id === selectedSupplierId)?.name ?? '';
      const short = supplierShortCode(supplierName);
      let nextSeq = await nextAutoBatchSeq(db, short, asOfDateIso);
      const autoNos = new Map<number, string>();
      draft.lines.forEach((l, i) => {
        if (l.noBatchOnInvoice && !normalizeBatchNo(l.batchNo)) {
          autoNos.set(i, autoBatchNo(short, asOfDateIso, nextSeq));
          nextSeq += 1;
        }
      });
      // Lines that add to a batch already in stock reuse its id; a different expiry must have been
      // answered by now (the screen shows the question under the line).
      const plan = planGrnBatches(
        draft.lines.map((l, idx) => {
          const p = l.matchedProductId ? productById.get(l.matchedProductId) : undefined;
          const u = p?.units.find((x) => x.level === l.matchedUnitLevel) ?? p?.units[0];
          return {
            rowKey: l.rowId ?? String(idx),
            productId: l.matchedProductId ?? null,
            batchNo: l.batchNo,
            expiryDate: l.noExpiry ? NO_EXPIRY_DATE : (l.expiryDate ?? asOfDateIso),
            qtyBase: (l.receivedQty + l.freeQty) * (u?.baseQty ?? l.packBaseQty),
            willBeAuto: l.noBatchOnInvoice === true && !normalizeBatchNo(l.batchNo),
          };
        }),
        existingBatches,
        batchChoices,
      );
      const open = pendingQuestions(plan);
      if (open.length > 0) {
        const first = plan.findIndex((x) => x.action === 'ask');
        setErrorBanner(
          `Line ${String(first + 1)}: this batch is already in stock${open.length > 1 ? ` (and ${String(open.length - 1)} more line(s))` : ''}. Choose what to do with it under the line before posting.`,
        );
        return;
      }
      const batchIdByRow = new Map<string, string>();
      const grnLines = draft.lines.map((l, idx) => {
        const prod = l.matchedProductId ? productById.get(l.matchedProductId) : undefined;
        const unit = prod?.units.find((u) => u.level === l.matchedUnitLevel) ?? prod?.units[0];
        const unitBaseQty = unit?.baseQty ?? l.packBaseQty;
        const totalUnitsReceived = l.receivedQty + l.freeQty;
        const qtyBaseReceived = totalUnitsReceived * unitBaseQty;
        const costPerBaseUnitUgx =
          qtyBaseReceived > 0
            ? (divRoundHalfUpUgx(ugx(l.lineTotalUgx), qtyBaseReceived) as number)
            : 0;
        const rowKey = l.rowId ?? String(idx);
        const acceptedSell = sellOffer(l, idx).approved;
        const step = plan[idx];
        let batchId = `batch-${generateUlid()}`;
        let lineExpiry = l.noExpiry ? NO_EXPIRY_DATE : (l.expiryDate ?? asOfDateIso);
        if (step?.action === 'existing') {
          batchId = step.existing.id;
          // The batch's own expiry governs; staff chose it over the invoice's.
          lineExpiry = step.existing.expiryDate;
        } else if (step?.action === 'same_note') {
          batchId = batchIdByRow.get(step.withRow) ?? batchId;
          // One batch has one expiry: the earlier line's, never the earliest by accident.
          lineExpiry = step.expiryDate;
        }
        batchIdByRow.set(rowKey, batchId);

        return {
          lineId: `gl-${generateUlid()}`,
          movementId: `mov-grn-${generateUlid()}`,
          batchId,
          productId: l.matchedProductId ?? '',
          description: l.description || prod?.brandName || 'Item',
          packText: l.packText,
          invoicedQty: l.invoicedQty,
          receivedQty: l.receivedQty,
          freeQty: l.freeQty,
          unitLevel: unit?.level ?? l.matchedUnitLevel ?? 'unit',
          unitBaseQty,
          qtyBaseReceived,
          unitCostUgx: l.unitCostUgx,
          costPerBaseUnitUgx,
          lineTotalUgx: l.lineTotalUgx,
          batchNo: autoNos.get(idx) ?? normalizeBatchNo(l.batchNo),
          ...(autoNos.has(idx) ? { batchAuto: true } : {}),
          expiryDate: lineExpiry,
          gtin: l.gtin ?? null,
          discrepancyReason: l.discrepancyReason ?? null,
          verified: l.verified,
          newSellPriceUgx: acceptedSell ?? null,
        };
      });

      await bus.dispatch(
        {
          type: 'grn.posted',
          payload: {
            grnId,
            grnNo,
            supplierId: selectedSupplierId,
            invoiceNo: draft.invoiceNo.trim(),
            invoiceDate: draft.invoiceDate ?? asOfDateIso,
            subtotalUgx: draft.subtotalUgx,
            discountUgx: draft.discountUgx,
            taxUgx: draft.taxUgx,
            totalUgx: draft.totalUgx,
            payableId: `ap-${generateUlid()}`,
            verifiedBy: actorId(),
            postedAt,
            lines: grnLines,
          },
        },
        ctx,
      );

      onGrnPosted?.();

      // Learn supplier description aliases for every matched line (PLAN §5.3 step 4)
      for (const l of draft.lines) {
        if (!l.matchedProductId || !l.description.trim()) continue;
        const normDesc = normalizeDescriptionKey(l.description);
        if (!normDesc) continue;
        const alreadyKnown = aliases.some(
          (a) =>
            a.supplierId === selectedSupplierId &&
            a.normalizedDescription === normDesc &&
            a.productId === l.matchedProductId,
        );
        if (!alreadyKnown) {
          await bus.dispatch(
            {
              type: 'supplier.alias_learned',
              payload: {
                aliasId: `alias-${generateUlid()}`,
                supplierId: selectedSupplierId,
                supplierCode: l.supplierCode ?? null,
                normalizedDescription: normDesc,
                productId: l.matchedProductId,
                unitLevel: l.matchedUnitLevel ?? 'unit',
                createdAt: postedAt,
              },
            },
            ctx,
          );
        }
      }

      setStatusBanner(
        `Posted ${grnNo} (${String(grnLines.length)} batch(es) received, payable ${formatUgx(ugx(draft.totalUgx))} recorded).`,
      );
      setDraft(emptyDraft());
      setHeaderCheck(null);
      setConfidences([]);
      setBatchChoices({});
      setAcceptedSellPrices({});
      setPhotoSession(null);
      setCloudSession(null);
      setPhotoLayoutDraft(null);
      setPhotoOverride(null);
      await loadReferenceData();
    } catch (err) {
      setErrorBanner(errorText(err));
    }
  }

  async function handleExportCaptureBundle() {
    setErrorBanner(null);
    if (!captureConsent) {
      setErrorBanner('Check the explicit consent box before exporting a Data Capture Kit bundle.');
      return;
    }
    try {
      const rawBytes =
        attachedFile?.bytes ?? new TextEncoder().encode(JSON.stringify(draft, null, 2));
      const bundle = await buildConsentedCaptureBundle({
        consentGranted: true,
        sourceKind: captureSourceKind,
        fileName: attachedFile?.name ?? `${draft.invoiceNo || 'manual-grn'}.json`,
        mimeType: attachedFile?.mimeType ?? 'application/json',
        rawBytes,
        draft: {
          ...draft,
          supplierName:
            suppliers.find((s) => s.id === selectedSupplierId)?.name ?? draft.supplierName,
        },
        redacted: true,
      });

      const bundleName = `capture-${(draft.invoiceNo || 'grn').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
      const saved = await saveFile(bundleName, JSON.stringify(bundle, null, 2), 'application/json');
      setStatusBanner(
        `Exported consented Data Capture Kit bundle ${describeSaved(saved)} (save into git-ignored data/fixtures-private/).`,
      );
    } catch (err) {
      setErrorBanner(errorText(err));
    }
  }

  return (
    <section
      data-testid="receiving-view"
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs space-y-5"
    >
      {readingFlow.dialog}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-1">
            <h2 className="text-lg font-semibold text-slate-900">Receive stock</h2>
            <InfoTip>
              Pick the supplier, add what arrived (from a file, a photo or by hand), scan the boxes
              to tick them off, then post.
            </InfoTip>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ReceivePack
            key={selectedSupplierId}
            lines={draft.lines}
            catalogue={catalogue}
            disabled={posting || !!busyMessage || catalogue.length === 0}
            onAdd={(line) => {
              setDraft((prev) => ({
                ...prev,
                lines: [...prev.lines, { ...line, lineIndex: prev.lines.length }],
              }));
              setScanConflict(null);
              setStatusBanner(
                'Added ' +
                  line.description +
                  ' · batch ' +
                  line.batchNo +
                  (line.invoicedQty
                    ? '. Check the quantity and enter cost per selected unit before posting.'
                    : '. Enter the quantity and cost, then check against the invoice.'),
              );
              window.setTimeout(() => {
                const input = document.querySelector<HTMLInputElement>(
                  '[data-row-id="' + line.rowId + '"] input[title="Invoiced qty"]',
                );
                input?.focus();
                input?.select();
              }, 0);
            }}
          />
          {onNewProduct && (
            <button
              type="button"
              data-testid="grn-new-product-btn"
              onClick={() => startNewProduct()}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              + New product
            </button>
          )}

          <button
            type="button"
            data-testid="grn-add-line-btn"
            onClick={addManualLine}
            className="rounded-lg bg-[var(--brand-primary-700)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-95"
          >
            + Add Line
          </button>
        </div>
      </div>
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,.xlsx,.xls"
            data-testid="grn-csv-input"
            className="hidden"
            onChange={(e) => {
              void handleCsvOrXlsxUpload(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => csvInputRef.current?.click()}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Upload CSV / XLSX
          </button>
          {__DAWA_TEST_MODE__ && isAndroidShell() && (
            <div className="w-full rounded-lg border border-hairline p-3 text-sm">
              <p className="mb-2">
                Choose a supplier and try a 3-line invoice for UGX 82,000. Load sample data in
                Products first for product matches. For opening stock, use Move in from another
                system in Backups.
              </p>
              <button
                type="button"
                data-testid="grn-practice-invoice"
                className="rounded-lg border bg-white px-3 py-2 font-semibold text-teal-800 disabled:opacity-50"
                disabled={
                  !selectedSupplierId || draft.lines.length > 0 || !!wizardRows || !!attachedFile
                }
                onClick={() =>
                  void handleCsvOrXlsxUpload(
                    new File([practiceInvoice], 'Practice invoice.csv', { type: 'text/csv' }),
                    true,
                  )
                }
              >
                Try sample invoice
              </button>
            </div>
          )}

          <input
            ref={pdfInputRef}
            type="file"
            accept=".pdf,application/pdf"
            data-testid="grn-pdf-input"
            className="hidden"
            onChange={(e) => {
              void handlePdfUpload(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => pdfInputRef.current?.click()}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Upload PDF (T0)
          </button>

          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            data-testid="grn-photo-input"
            className="hidden"
            onChange={(e) => {
              void handlePhotoUpload(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => photoInputRef.current?.click()}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Read invoice photo
          </button>
          <PhoneLinkButton
            size="sm"
            testId="grn-phone-link"
            label="Send invoice photo from phone"
          />
          <ReadingToggle testId="grn-reading" />
          {(photoSession || cloudSession) && (
            <>
              <input
                ref={photoNextPageInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                data-testid="grn-photo-next-page-input"
                className="hidden"
                onChange={(e) => {
                  void handlePhotoUpload(e.target.files?.[0] ?? null, true);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                data-testid="grn-photo-next-page"
                onClick={() => photoNextPageInputRef.current?.click()}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                + Next page (photo)
              </button>
            </>
          )}
        </div>
      </div>

      {busyMessage && (
        <div className="rounded-lg border border-sky-200 bg-sky-50 px-3.5 py-2 text-xs text-sky-900">
          {busyMessage}
        </div>
      )}
      {statusBanner && (
        <div
          data-testid="grn-status-banner"
          className="rounded-lg border border-teal-200 bg-teal-50 px-3.5 py-2 text-xs text-teal-900"
        >
          {statusBanner}
        </div>
      )}
      {errorBanner && (
        <div
          role="alert"
          data-testid="grn-error-banner"
          className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs text-red-800"
        >
          {errorBanner}
        </div>
      )}
      {photoSession && photoLayoutDraft && (
        <details
          data-testid="grn-photo-columns"
          className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs text-slate-700"
        >
          <summary className="cursor-pointer font-medium">
            Photo columns{' '}
            {photoSession.sources[0] === 'template'
              ? '(this supplier\u2019s remembered layout)'
              : photoSession.sources[0] === 'override'
                ? '(set by you)'
                : photoSession.sources[0] === 'data'
                  ? '(worked out from the figures)'
                  : '(found in the table header)'}
            {photoSession.pages.length > 1
              ? ` \u2022 ${String(photoSession.pages.length)} pages`
              : ''}
          </summary>
          <div className="mt-2 space-y-2">
            <p className="text-slate-500">
              Left to right as they appear on the invoice. If a column is wrong, change what it
              holds, read the invoice again, and remember it for this supplier&rsquo;s next photo.
            </p>
            <div className="flex flex-wrap gap-2">
              {photoLayoutDraft.columns.map((col, ci) => (
                <label key={`${col.key}-${String(ci)}`} className="flex items-center gap-1">
                  <span className="text-slate-400">{String(ci + 1)}</span>
                  <select
                    data-testid={`grn-photo-col-${String(ci)}`}
                    value={col.key}
                    onChange={(e) =>
                      setPhotoLayoutDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              columns: prev.columns.map((c, i) =>
                                i === ci ? { ...c, key: e.target.value as PhotoColumnKey } : c,
                              ),
                            }
                          : prev,
                      )
                    }
                    className="rounded border border-slate-300 bg-white px-1.5 py-0.5"
                  >
                    {PHOTO_COLUMN_KEYS.map((k) => (
                      <option key={k} value={k}>
                        {PHOTO_COLUMN_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-testid="grn-photo-columns-apply"
                onClick={() => void applyPhotoColumns()}
                className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-medium hover:bg-slate-50"
              >
                Read again with these columns
              </button>
              <button
                type="button"
                data-testid="grn-photo-columns-save"
                onClick={() => void savePhotoLayout()}
                className="rounded-md bg-[var(--brand-primary-700)] px-2.5 py-1 font-medium text-white hover:opacity-95"
              >
                Columns are right: remember for this supplier
              </button>
            </div>
          </div>
        </details>
      )}
      {scanConflict && (
        <div
          role="alertdialog"
          aria-label="Scanned batch does not match the invoice line"
          data-testid="grn-scan-conflict"
          className="rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-3 text-xs text-amber-950 space-y-2"
        >
          <p className="font-semibold">Scanned box does not match the invoice line</p>
          <ul className="list-disc pl-5">
            {scanConflict.outcome.conflicts.map((c) => (
              <li key={c.field}>
                {c.field === 'batchNo' ? 'Batch' : 'Expiry'}: invoice line has{' '}
                <strong>{c.lineValue || '(blank)'}</strong>, box shows{' '}
                <strong>{c.scannedValue}</strong>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            {scanConflict.outcome.lineIndex !== null && (
              <button
                type="button"
                data-testid="grn-scan-use-scanned"
                onClick={() => resolveScanConflict('use-scanned')}
                className="rounded-md bg-amber-700 px-2.5 py-1 font-medium text-white"
              >
                Use scanned batch (replace line {String(scanConflict.outcome.lineIndex + 1)})
              </button>
            )}
            {scanConflict.scan.batchNo && (
              <button
                type="button"
                data-testid="grn-scan-add-line"
                onClick={() => resolveScanConflict('add-line')}
                className="rounded-md border border-amber-700 px-2.5 py-1 font-medium text-amber-900"
              >
                Add scanned batch as new line
              </button>
            )}
            <button
              type="button"
              data-testid="grn-scan-keep"
              onClick={() => resolveScanConflict('keep')}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700"
            >
              Keep line as is
            </button>
          </div>
        </div>
      )}

      {headerCheck && headerCheck.notes.length > 0 && (
        <div
          data-testid="grn-header-review"
          role="status"
          className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900"
        >
          <p className="font-medium">
            The cloud check changed the invoice details marked amber. Check them against the invoice
            before you save:
          </p>
          <ul className="mt-1 list-disc pl-5">
            {headerCheck.notes.map((n, i) => (
              <li key={i}>Cloud check: {n}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Invoice header metadata */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3 bg-slate-50 rounded-lg p-3.5 border border-slate-200">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1.5">Supplier</label>
          <div className="flex gap-1.5">
            <select
              data-testid="grn-supplier-select"
              value={selectedSupplierId}
              onChange={(e) => setSelectedSupplierId(e.target.value)}
              data-check={headerNeedsCheck(headerCheck, 'supplier') ? 'amber' : undefined}
              className={`min-w-0 flex-1 truncate rounded-md border px-2.5 py-1.5 text-xs ${headerNeedsCheck(headerCheck, 'supplier') ? 'border-amber-400 bg-amber-50' : 'border-slate-300 bg-white'}`}
            >
              <option value="">-- Select Supplier --</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              data-testid="grn-new-supplier-toggle"
              onClick={() => setAddingSupplier((v) => !v)}
              className="rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-700 hover:bg-slate-100"
            >
              +
            </button>
          </div>
          {addingSupplier && (
            <div className="mt-2 flex gap-1.5">
              <input
                type="text"
                data-testid="grn-new-supplier-name"
                placeholder="Supplier name (TIN optional)"
                value={newSupplierName}
                onChange={(e) => setNewSupplierName(e.target.value)}
                className="flex-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs"
              />
              <button
                type="button"
                data-testid="grn-new-supplier-save"
                onClick={() => void handleCreateSupplier()}
                className="rounded-md bg-teal-700 px-2.5 py-1 text-xs font-medium text-white"
              >
                Save
              </button>
            </div>
          )}
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1.5">Invoice No</label>
          <input
            type="text"
            data-testid="grn-invoice-no"
            placeholder="e.g. INV-2026-0418"
            value={draft.invoiceNo}
            onChange={(e) => setDraft((p) => ({ ...p, invoiceNo: e.target.value }))}
            data-check={headerNeedsCheck(headerCheck, 'invoiceNo') ? 'amber' : undefined}
            className={`w-full rounded-md border px-2.5 py-1.5 text-xs ${headerNeedsCheck(headerCheck, 'invoiceNo') ? 'border-amber-400 bg-amber-50' : 'border-slate-300 bg-white'}`}
          />
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1.5">Invoice Date</label>
          <input
            type="date"
            data-testid="grn-invoice-date"
            value={draft.invoiceDate ?? asOfDateIso}
            onChange={(e) => setDraft((p) => ({ ...p, invoiceDate: e.target.value }))}
            data-check={headerNeedsCheck(headerCheck, 'invoiceDate') ? 'amber' : undefined}
            className={`w-full rounded-md border px-2.5 py-1.5 text-xs ${headerNeedsCheck(headerCheck, 'invoiceDate') ? 'border-amber-400 bg-amber-50' : 'border-slate-300 bg-white'}`}
          />
        </div>

        <div>
          <label
            htmlFor="grn-scan-tick"
            className="block text-xs font-medium text-slate-600 mb-1.5"
          >
            Scan-to-Tick (GS1 / Barcode)
          </label>
          <div className="ds-scanrow flex items-stretch gap-2" data-dense="">
            <input
              id="grn-scan-tick"
              type="text"
              data-testid="grn-scan-tick"
              placeholder="Scan a box with a USB scanner"
              title="Click here to scan with a USB or Bluetooth barcode scanner in keyboard mode."
              value={scanTickInput}
              onChange={(e) =>
                setScanTickInput(
                  mapGroupSeparatorSubstitute(e.target.value, readGroupSeparatorSubstitute()),
                )
              }
              onKeyDown={(e) => {
                // GS1 group separator from a HID scanner (Ctrl+], keyCode 29, \x1d) => FNC1
                if (handleGs1Key(e, (c) => setScanTickInput((v) => v + c))) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleScanToTick(scanTickInput);
                }
              }}
              className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            />
            <CameraScanButton
              testId="grn-scan-camera"
              iconOnlyOnPhone
              shortLabel="This camera"
              onDetected={(text) => handleScanToTick(text)}
            />
            <PhoneLinkButton testId="grn-scan-phone" shortLabel="Other phone" />
          </div>
        </div>
      </div>

      {/* CSV/XLSX Column Mapping Wizard */}
      {wizardRows && (
        <div
          data-testid="grn-csv-wizard"
          className="rounded-lg border border-amber-300 bg-amber-50/60 p-4 space-y-3"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-amber-950">
              {sampleMapping ? (
                'Sample invoice columns'
              ) : (
                <>Column Mapping Wizard ({wizardSourceTier}) &mdash; Remembered per Supplier</>
              )}
            </h3>
            <button
              type="button"
              onClick={() => {
                if (sampleMapping) setAttachedFile(null);
                setWizardRows(null);
              }}
              className="text-xs text-slate-600 underline"
            >
              Cancel
            </button>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
            {(
              [
                ['description', 'Description *'],
                ['pack', 'Pack'],
                ['batchNo', 'Batch No'],
                ['expiryDate', 'Expiry'],
                ['invoicedQty', 'Qty *'],
                ['freeQty', 'Free Qty'],
                ['unitCostUgx', 'Unit Cost *'],
                ['lineTotalUgx', 'Line Amount'],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="block">
                <span className="text-slate-700 font-medium">{label}</span>
                <select
                  value={wizardMap[key] ?? -1}
                  onChange={(e) => {
                    const val = Number.parseInt(e.target.value, 10);
                    setWizardMap((prev) => ({
                      ...prev,
                      [key]: val < 0 ? null : val,
                    }));
                  }}
                  className="mt-1 w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  <option value={-1}>(None)</option>
                  {(wizardRows[0] ?? []).map((hdr, idx) => (
                    <option key={`${hdr}-${String(idx)}`} value={idx}>
                      Col {String(idx + 1)}: {hdr || '(blank)'}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              data-testid="grn-wizard-apply"
              onClick={() => void applyWizardMapping()}
              className="rounded-lg bg-teal-700 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-teal-800"
            >
              Apply Mapping &amp; Import {String(wizardRows.length - 1)} Row(s)
            </button>
          </div>
        </div>
      )}

      {/* Side-by-side layout when photo attached */}
      <div className={attachedFile?.previewUrl ? 'grid grid-cols-1 lg:grid-cols-3 gap-4' : ''}>
        {attachedFile?.previewUrl && (
          <div className="rounded-lg border border-slate-200 p-2 bg-slate-50">
            <div className="text-xs font-medium text-slate-600 mb-1.5 truncate">
              Source: {attachedFile.name}
            </div>
            <img
              src={attachedFile.previewUrl}
              alt="Uploaded invoice preview"
              className="w-full max-h-96 object-contain rounded border border-slate-200 bg-white"
            />
          </div>
        )}

        <div
          className={attachedFile?.previewUrl ? 'lg:col-span-2 overflow-x-auto' : 'overflow-x-auto'}
        >
          <div className="flex items-center justify-between mb-2">
            <div className="text-xs text-slate-600">
              Markup suggestion:{' '}
              <input
                type="number"
                min={0}
                max={200}
                value={markupPct}
                onChange={(e) => {
                  setAcceptedSellPrices({});
                  setMarkupPct(Math.max(0, Number.parseInt(e.target.value, 10) || 0));
                }}
                className="w-14 rounded border border-slate-300 px-1.5 py-0.5 text-xs font-mono"
              />
              % &middot; Amber cells = low OCR confidence (&lt;85%)
            </div>
            <div
              data-testid="grn-total"
              data-check={headerNeedsCheck(headerCheck, 'total') ? 'amber' : undefined}
              className={`text-xs font-mono font-semibold text-slate-800 ${headerNeedsCheck(headerCheck, 'total') ? 'rounded bg-amber-100 px-1.5 ring-1 ring-amber-400' : ''}`}
            >
              Total: {formatUgx(ugx(draft.totalUgx))}
            </div>
          </div>

          <table className="grn-lines w-full text-xs border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-left text-slate-600">
                <th className="py-2 px-1.5">✔</th>
                <th className="py-2 px-1.5">Invoice Description &amp; Product Match</th>
                <th className="py-2 px-1.5">Pack</th>
                <th className="py-2 px-1.5">Batch</th>
                <th className="py-2 px-1.5">Expiry</th>
                <th className="py-2 px-1.5">Inv / Rcv / Free</th>
                <th className="py-2 px-1.5">Unit Cost</th>
                <th className="py-2 px-1.5">Suggested Sell</th>
                <th className="py-2 px-1.5" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {draft.lines.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-6 text-center text-slate-400">
                    Choose Receive by label to read a carton offline, add a line or import an
                    invoice.
                  </td>
                </tr>
              ) : (
                draft.lines.map((line, idx) => {
                  const rowKey = line.rowId ?? `line-${String(idx)}`;
                  const was = rowNumberRemovedFrom(readDescriptions.get(idx), line.description);
                  const matchedProd = line.matchedProductId
                    ? catalogue.find((p) => p.id === line.matchedProductId)
                    : undefined;
                  const offer = sellOffer(line, idx);
                  return (
                    <Fragment key={rowKey}>
                      <tr
                        data-row-id={line.rowId}
                        data-testid={`grn-line-${String(idx)}`}
                        className="grn-line align-top"
                      >
                        <td className="py-2 px-1.5" data-cell="tick" data-label="Ticked off">
                          <input
                            type="checkbox"
                            data-testid={`grn-line-verify-${String(idx)}`}
                            aria-label={`Verify line ${String(idx + 1)}`}
                            checked={line.verified}
                            onChange={(e) => updateLine(idx, { verified: e.target.checked })}
                          />
                        </td>
                        <td className="py-2 px-1.5 space-y-1 min-w-56 w-full" data-cell="desc">
                          <DescriptionField
                            value={line.description}
                            lowConf={isLowConf(idx, 'description')}
                            onChange={(v) => updateLine(idx, { description: v })}
                          />
                          {line.reviewNotes && line.reviewNotes.length > 0 && (
                            <ul
                              data-testid={`grn-line-review-${String(idx)}`}
                              className="text-[11px] text-amber-800 list-disc pl-4"
                            >
                              {line.reviewNotes.map((n) => (
                                <li key={n}>Cloud check: {n}</li>
                              ))}
                            </ul>
                          )}
                          {was !== null && (
                            <div
                              data-testid={`grn-line-was-${String(idx)}`}
                              className="text-[11px] text-slate-500"
                            >
                              was: {was}{' '}
                              <button
                                type="button"
                                data-testid={`grn-line-was-undo-${String(idx)}`}
                                aria-label={`Undo row-number removal, line ${String(idx + 1)}`}
                                className="underline"
                                onClick={() => updateLine(idx, { description: was })}
                              >
                                Undo
                              </button>
                            </div>
                          )}
                          <select
                            data-testid={`grn-line-product-${String(idx)}`}
                            disabled={!!line.labelProductId}
                            title={
                              line.labelProductId
                                ? 'Remove this line and read a new pack to change product.'
                                : undefined
                            }
                            value={line.matchedProductId ?? ''}
                            onChange={(e) => {
                              if (e.target.value === NEW_PRODUCT_OPTION) {
                                startNewProduct(line, idx);
                                return;
                              }
                              const prodId = e.target.value || null;
                              const prod = catalogue.find((p) => p.id === prodId);
                              const unit =
                                prod?.units.find((u) => u.baseQty === line.packBaseQty) ??
                                prod?.units[0];
                              updateLine(idx, {
                                matchedProductId: prodId,
                                matchedUnitLevel: unit?.level ?? null,
                                matchSource: prodId ? 'manual' : null,
                                // "No expiry" belongs to a non-medicine: re-matching to anything else drops it.
                                noExpiry: noExpiryAfterRematch(
                                  line.noExpiry,
                                  prodId,
                                  expiryOptionalIds,
                                ),
                              });
                            }}
                            className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                          >
                            {onNewProduct && (
                              <option value={NEW_PRODUCT_OPTION}>+ New product…</option>
                            )}
                            <option value="">-- Match Catalogue Product --</option>
                            {catalogue.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.brandName}
                                {p.strength ? ` ${p.strength}` : ''}
                                {p.genericName ? ` (${p.genericName})` : ''}
                              </option>
                            ))}
                          </select>
                          <LabelButton
                            receiving
                            compact
                            product={
                              matchedProd
                                ? productLabel(matchedProd) + ' · ' + line.packText
                                : line.description || 'Delivery line ' + String(idx + 1)
                            }
                            existing={{
                              batch: line.batchNo ?? '',
                              expiry: line.expiryDate ?? '',
                            }}
                            revision={line}
                            onApply={(pair) => {
                              // The immutable row object pins the exact draft revision, even if rows move.
                              const id = line.rowId ?? generateUlid();
                              setDraft((prev) => ({
                                ...prev,
                                lines: applyDeliveryLabel(prev.lines, line, pair, id),
                              }));
                              clearPackFlag(idx, 'batch');
                              clearPackFlag(idx, 'expiry');
                              if (photoRow === rowKey) {
                                photo.clear();
                                setPhotoRow(null);
                              }
                            }}
                          />
                          {line.referenceSuggestions &&
                            line.referenceSuggestions.length > 0 &&
                            !matchedProd && (
                              <div
                                data-testid={`grn-line-suggestions-${String(idx)}`}
                                className="flex flex-wrap items-center gap-1 text-[11px] text-slate-500"
                              >
                                <span>Did you mean:</span>
                                {line.referenceSuggestions.slice(0, 3).map((sg) => (
                                  <button
                                    key={`${sg.source}-${sg.refId}`}
                                    type="button"
                                    disabled={!onNewProduct}
                                    title={`${sg.source === 'nda' ? 'NDA register' : 'Common item'} \u2022 ${String(Math.round(sg.score * 100))}% \u2014 starts a new product from it; you check it first`}
                                    onClick={() => startNewProductFromSuggestion(line, idx, sg)}
                                    className="rounded-full border border-slate-300 bg-slate-50 px-2 py-0.5 text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                                  >
                                    {sg.label}
                                  </button>
                                ))}
                              </div>
                            )}
                          {readerFlags.reference &&
                            ndaEntries.length > 0 &&
                            !matchedProd &&
                            line.referenceSuggestions === undefined &&
                            line.description.trim() !== '' && (
                              <button
                                type="button"
                                data-testid={`grn-line-suggest-${String(idx)}`}
                                onClick={() => suggestForLine(idx)}
                                className="text-[11px] text-slate-500 underline hover:text-slate-700"
                              >
                                Suggest names from the NDA register
                              </button>
                            )}
                          {line.arithmetic === 'mismatch' && (
                            <p
                              data-testid={`grn-line-arith-${String(idx)}`}
                              className="text-[11px] text-amber-700"
                            >
                              Quantity &times; rate does not equal the amount: check all three.
                            </p>
                          )}
                          {line.batchStruck && (
                            <p className="text-[11px] text-amber-700">
                              The batch was crossed out on the invoice: check it against the pack.
                            </p>
                          )}
                          {matchedProd && matchedProd.units.length > 0 && (
                            <select
                              data-testid={`grn-line-unit-${String(idx)}`}
                              value={line.matchedUnitLevel ?? matchedProd.units[0]?.level ?? ''}
                              onChange={(e) => {
                                const unit = matchedProd.units.find(
                                  (u) => u.level === e.target.value,
                                );
                                if (line.labelProductId && unit) {
                                  updateLine(idx, {
                                    ...emptyLabelAmounts(),
                                    matchedUnitLevel: unit.level,
                                    packText: String(unit.baseQty),
                                    packBaseQty: unit.baseQty,
                                    discrepancyReason: null,
                                  });
                                  setStatusBanner(
                                    'Unit changed. Re-enter quantity and price for this pack.',
                                  );
                                } else
                                  updateLine(idx, { matchedUnitLevel: e.target.value || null });
                              }}
                              className="w-full rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700"
                            >
                              {matchedProd.units.map((u) => (
                                <option key={u.level} value={u.level}>
                                  Unit: {u.name} ({String(u.baseQty)} base)
                                </option>
                              ))}
                            </select>
                          )}
                          {line.matchSource && (
                            <div className="text-[10px] text-teal-700">
                              {line.matchSource === 'cloud'
                                ? 'Matched by the cloud check: confirm it is the right product'
                                : `Matched via ${line.matchSource}`}
                            </div>
                          )}
                          {line.matchNote && (
                            <div
                              data-testid={`grn-line-match-note-${String(idx)}`}
                              className="text-[10px] text-slate-600"
                            >
                              {line.matchNote}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-1.5" data-cell="pack" data-label="Pack">
                          <input
                            type="text"
                            readOnly={!!line.labelProductId}
                            title={
                              line.labelProductId ? 'Change the unit under the product.' : undefined
                            }
                            value={line.packText}
                            onChange={(e) => {
                              const p = normalizePack(e.target.value);
                              updateLine(idx, { packText: e.target.value, packBaseQty: p.baseQty });
                            }}
                            style={fit(line.packText, 6, 24)}
                            className="rcv-fit rounded border border-slate-300 px-1.5 py-1 text-xs"
                          />
                          <div className="text-[10px] text-slate-400 mt-0.5">
                            {String(line.packBaseQty)} base
                          </div>
                        </td>
                        <td className="py-2 px-1.5" data-cell="batch" data-label="Batch">
                          <input
                            type="text"
                            data-testid={`grn-line-batch-${String(idx)}`}
                            value={line.batchNo}
                            placeholder={line.noBatchOnInvoice ? 'From the pack' : 'Batch No'}
                            onChange={(e) => {
                              clearPackFlag(idx, 'batch');
                              updateLine(idx, { batchNo: e.target.value });
                            }}
                            style={fit(
                              line.batchNo || (line.noBatchOnInvoice ? 'From the pack' : ''),
                              12,
                              32,
                            )}
                            className={`rcv-fit rounded border px-1.5 py-1 text-xs font-mono ${
                              isLowConf(idx, 'batchNo')
                                ? 'border-amber-400 bg-amber-50'
                                : 'border-slate-300'
                            }`}
                          />
                          {line.rowId && packFilled[line.rowId]?.batch === true && (
                            <FromPackNote
                              testId={`grn-line-batch-frompack-${String(idx)}`}
                              guessed={packFilled[line.rowId]?.guessed === true}
                            />
                          )}
                          <label
                            className="mt-1 flex items-center gap-1 text-[11px] text-slate-600"
                            title="The invoice shows no batch number. Scan the pack or type the batch from it when you tick the line. If the pack has none either, an automatic batch id is made (when the owner allows it) and flagged. The expiry is still required."
                          >
                            <input
                              type="checkbox"
                              data-testid={`grn-line-nobatch-${String(idx)}`}
                              checked={line.noBatchOnInvoice === true}
                              onChange={(e) =>
                                updateLine(idx, { noBatchOnInvoice: e.target.checked })
                              }
                            />
                            No batch on invoice
                          </label>
                          {line.noBatchOnInvoice === true && !normalizeBatchNo(line.batchNo) && (
                            <div
                              data-testid={`grn-line-autobatch-${String(idx)}`}
                              title="An automatic batch id is made when you post. A recall cannot find it by batch number."
                              className="mt-0.5 text-[11px] text-amber-800"
                            >
                              {autoBatchAllowed
                                ? 'auto id when posted'
                                : 'needs a batch from the pack'}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-1.5" data-cell="expiry" data-label="Expiry">
                          <input
                            type="text"
                            data-testid={`grn-line-expiry-${String(idx)}`}
                            value={line.noExpiry ? '' : (line.expiryDate ?? '')}
                            disabled={line.noExpiry === true}
                            placeholder={line.noExpiry ? 'No expiry' : 'YYYY-MM-DD or MM/YY'}
                            onChange={(e) => {
                              const raw = e.target.value;
                              clearPackFlag(idx, 'expiry');
                              const norm = normalizeExpiry(raw);
                              updateLine(idx, { expiryDate: norm ?? (raw || null) });
                            }}
                            style={fit(
                              line.noExpiry ? 'No expiry' : (line.expiryDate ?? ''),
                              11,
                              14,
                            )}
                            className={`rcv-fit rounded border px-1.5 py-1 text-xs font-mono ${
                              isLowConf(idx, 'expiryDate')
                                ? 'border-amber-400 bg-amber-50'
                                : 'border-slate-300'
                            }`}
                          />
                          <div className="mt-1">
                            <PackPhotoButton
                              testId={`grn-photo-${String(idx)}`}
                              busy={photo.busy}
                              label="Photo"
                              reading="chip"
                              onUsePhone={() => {
                                const id = line.rowId ?? generateUlid();
                                if (!line.rowId) updateLine(idx, { rowId: id });
                                phonePackRow.current = id;
                                void phoneHub.drain();
                              }}
                              onFile={(f) => {
                                const id = line.rowId ?? generateUlid();
                                if (!line.rowId) updateLine(idx, { rowId: id });
                                setPhotoRow(id);
                                void photo.read(f);
                              }}
                            />
                          </div>
                          <BatchMergeNote
                            step={mergePlan[idx]}
                            index={idx}
                            batchNo={line.batchNo}
                            invoiceExpiry={line.expiryDate ?? ''}
                            onChoose={(choice) =>
                              setBatchChoices((prev) => ({
                                ...prev,
                                [choiceKey({
                                  rowKey: line.rowId ?? String(idx),
                                  productId: line.matchedProductId ?? null,
                                  batchNo: line.batchNo,
                                  expiryDate: line.noExpiry
                                    ? NO_EXPIRY_DATE
                                    : (line.expiryDate ?? asOfDateIso),
                                })]: choice,
                              }))
                            }
                            onCorrectExpiry={() =>
                              document
                                .querySelector<HTMLInputElement>(
                                  `[data-testid="grn-line-expiry-${String(idx)}"]`,
                                )
                                ?.focus()
                            }
                          />
                          {line.rowId && packFilled[line.rowId]?.expiry === true && (
                            <FromPackNote
                              testId={`grn-line-expiry-frompack-${String(idx)}`}
                              guessed={packFilled[line.rowId]?.guessed === true}
                            />
                          )}
                          {showNoExpiryTick(line, expiryOptionalIds) && (
                            <label
                              className="mt-1 flex items-center gap-1 text-[11px] text-slate-600"
                              title="Gloves, cannulas and similar items often carry no expiry date. This is only offered for items that are not medicines: a medicine always needs its expiry."
                            >
                              <input
                                type="checkbox"
                                data-testid={`grn-line-noexpiry-${String(idx)}`}
                                checked={line.noExpiry === true}
                                onChange={(e) => updateLine(idx, { noExpiry: e.target.checked })}
                              />
                              No expiry
                            </label>
                          )}
                        </td>
                        <td
                          className="py-2 px-1.5 space-y-1"
                          data-cell="qty"
                          data-label="Qty: invoiced / received / free"
                        >
                          <div className="flex gap-1">
                            <input
                              type="number"
                              min={0}
                              title="Invoiced qty"
                              style={fit(line.invoicedQty, 3, 8)}
                              value={line.labelProductId && line.qtyIssue ? '' : line.invoicedQty}
                              onChange={(e) => {
                                if (line.labelProductId && !/^\d+$/.test(e.target.value)) {
                                  updateLine(idx, {
                                    invoicedQty: 0,
                                    receivedQty: 0,
                                    qtyIssue: emptyLabelAmounts().qtyIssue,
                                  });
                                  return;
                                }
                                const n = Math.max(0, Number.parseInt(e.target.value, 10) || 0);
                                updateLine(idx, { invoicedQty: n, receivedQty: n });
                              }}
                              data-testid={`grn-line-qty-${String(idx)}`}
                              className={`rcv-fit rcv-num rounded border px-1 py-1 text-xs font-mono ${numBorder(idx, 'invoicedQty')}`}
                            />
                            <input
                              type="number"
                              min={0}
                              title="Received qty"
                              style={fit(line.receivedQty, 3, 8)}
                              value={line.receivedQty}
                              onChange={(e) => {
                                const n = Math.max(0, Number.parseInt(e.target.value, 10) || 0);
                                updateLine(idx, { receivedQty: n });
                              }}
                              className="rcv-fit rcv-num rounded border border-slate-300 px-1 py-1 text-xs font-mono"
                            />
                            <input
                              type="number"
                              min={0}
                              title="Free qty"
                              style={fit(line.freeQty, 3, 8)}
                              value={line.freeQty}
                              onChange={(e) => {
                                const n = Math.max(0, Number.parseInt(e.target.value, 10) || 0);
                                updateLine(idx, { freeQty: n });
                              }}
                              data-testid={`grn-line-free-${String(idx)}`}
                              className={`rcv-fit rcv-num rounded border px-1 py-1 text-xs font-mono ${numBorder(idx, 'freeQty')}`}
                            />
                          </div>
                          {matchedProd && (
                            <SpeakQuantity
                              delivery
                              target={[productLabel(matchedProd), line.batchNo, line.expiryDate]
                                .filter(Boolean)
                                .join(' · ')}
                              revision={line}
                              units={matchedProd.units}
                              disabled={posting || !!busyMessage}
                              onCount={({ line: amount }) => {
                                if (draftRef.current?.lines[idx] !== line)
                                  throw new Error(
                                    'This line changed. Check the invoice and repeat.',
                                  );
                                const current =
                                  line.matchedUnitLevel ?? matchedProd.units[0]?.level;
                                const changed = amount.unit.level !== current;
                                if (!line.labelProductId) {
                                  if (changed)
                                    throw new Error(
                                      'Quantity unchanged. Speak the actual received quantity in the selected invoice unit.',
                                    );
                                  updateLine(idx, {
                                    receivedQty: amount.count,
                                    verified: false,
                                    discrepancyReason: null,
                                  });
                                  return 'Received quantity only. Check against the invoice.';
                                }
                                if (changed && line.freeQty)
                                  throw new Error(
                                    'Check the free units before changing the delivery unit.',
                                  );
                                if (changed) {
                                  const unit = matchedProd.units.find(
                                    (u) => u.level === amount.unit.level,
                                  );
                                  if (!unit) throw new Error('Check the selected pack.');
                                  updateLine(idx, {
                                    ...emptyLabelAmounts(),
                                    matchedUnitLevel: unit.level,
                                    packText: String(unit.baseQty),
                                    packBaseQty: unit.baseQty,
                                    invoicedQty: amount.count,
                                    receivedQty: amount.count,
                                    qtyIssue: null,
                                    discrepancyReason: null,
                                  });
                                  return 'Unit changed. Enter cost per ' + unit.name + '.';
                                }
                                updateLine(idx, {
                                  invoicedQty: amount.count,
                                  receivedQty: amount.count,
                                  discrepancyReason: null,
                                  verified: false,
                                });
                                return 'Check the quantity against the invoice.';
                              }}
                            />
                          )}
                          {line.receivedQty !== line.invoicedQty && (
                            <select
                              value={line.discrepancyReason ?? ''}
                              onChange={(e) =>
                                updateLine(idx, {
                                  discrepancyReason:
                                    (e.target.value as DraftInvoiceLine['discrepancyReason']) ||
                                    null,
                                })
                              }
                              className="w-full rounded border border-amber-400 bg-amber-50 px-1 py-0.5 text-[11px]"
                            >
                              <option value="">Discrepancy reason...</option>
                              <option value="short">Short delivery</option>
                              <option value="damaged">Damaged</option>
                              <option value="wrong_item">Wrong item</option>
                              <option value="over">Over delivery</option>
                            </select>
                          )}
                        </td>
                        <td className="py-2 px-1.5" data-cell="cost" data-label="Unit cost">
                          <input
                            type="number"
                            min={0}
                            value={line.labelProductId && line.costIssue ? '' : line.unitCostUgx}
                            onChange={(e) =>
                              line.labelProductId && !/^\d+$/.test(e.target.value)
                                ? updateLine(idx, {
                                    unitCostUgx: 0,
                                    costIssue: emptyLabelAmounts().costIssue,
                                  })
                                : updateLine(idx, {
                                    unitCostUgx: Math.max(
                                      0,
                                      Number.parseInt(e.target.value, 10) || 0,
                                    ),
                                  })
                            }
                            style={fit(line.unitCostUgx, 7, 14)}
                            data-testid={`grn-line-cost-${String(idx)}`}
                            className={`rcv-fit rcv-num rounded border px-1.5 py-1 text-xs font-mono ${numBorder(idx, 'unitCostUgx')}`}
                          />
                          <div
                            data-testid={`grn-line-amount-${String(idx)}`}
                            className={`text-[10px] font-mono mt-0.5 ${
                              isLowConf(idx, 'lineTotalUgx')
                                ? 'rounded bg-amber-50 px-0.5 text-amber-800'
                                : 'text-slate-400'
                            }`}
                          >
                            = {formatUgx(ugx(line.lineTotalUgx))}
                          </div>
                        </td>
                        <td
                          className="py-2 px-1.5 whitespace-nowrap"
                          data-cell="sell"
                          data-label="Suggested sell"
                        >
                          <div className="font-mono text-slate-700">
                            {formatUgx(ugx(offer.price))}
                          </div>
                          <label className="mt-1 flex items-center gap-1 text-[10px] text-slate-600">
                            <input
                              type="checkbox"
                              disabled={!offer.signature}
                              checked={offer.approved !== null}
                              onChange={(e) =>
                                setAcceptedSellPrices((prev) => ({
                                  ...prev,
                                  [offer.key]: e.target.checked ? offer.signature : null,
                                }))
                              }
                            />
                            Update sell price
                          </label>
                        </td>
                        <td className="py-2 px-1" data-cell="remove">
                          <button
                            type="button"
                            onClick={() => removeLine(idx)}
                            className="text-slate-400 hover:text-red-600"
                            title="Remove line"
                          >
                            ✕
                          </button>
                        </td>
                      </tr>
                      {photoRow === rowKey && (
                        <tr>
                          <td colSpan={9} className="px-2 pb-3">
                            <PackPhotoPanel
                              photo={photo}
                              testId={`grn-photo-${String(idx)}`}
                              onUseBatch={(v) => {
                                clearPackFlag(idx, 'batch');
                                updateLine(idx, { batchNo: v });
                              }}
                              onUseExpiry={(label) => {
                                clearPackFlag(idx, 'expiry');
                                updateLine(idx, {
                                  expiryDate: normalizeExpiry(label) ?? label,
                                  noExpiry: false,
                                });
                              }}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Automatic Validation Panel */}
      {unitProblem && (
        <p role="alert" className="text-sm text-red-800">
          {unitProblem}
        </p>
      )}
      {(validation.errors.length > 0 || validation.warnings.length > 0) && (
        <div data-testid="grn-validation-panel" className="space-y-1.5 text-xs">
          {validation.errors.map((err, i) => (
            <div
              key={`err-${String(i)}`}
              className="rounded-md border border-red-200 bg-red-50 px-3 py-1.5 text-red-800"
            >
              <strong>BLOCKED:</strong> {err.message}
            </div>
          ))}
          {validation.warnings.map((w, i) => (
            <div
              key={`warn-${String(i)}`}
              className="rounded-md border border-amber-200 bg-amber-50 px-3 py-1.5 text-amber-900"
            >
              <strong>CHECK:</strong> {w.message}
            </div>
          ))}
        </div>
      )}

      {/* Action Footer + Consented Data Capture Kit */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-200 pt-4">
        <details className="text-xs text-slate-600" data-testid="capture-kit">
          <summary className="cursor-pointer font-medium text-fg-3">
            Advanced: share an anonymised invoice
          </summary>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                data-testid="capture-kit-consent"
                checked={captureConsent}
                onChange={(e) => setCaptureConsent(e.target.checked)}
              />
              <span>
                Consent to export redacted invoice + verified JSON (Data Capture Kit &rarr;{' '}
                <code>data/fixtures-private/</code>)
              </span>
            </label>
            <select
              aria-label="Capture source kind"
              data-testid="capture-kit-source-kind"
              value={captureSourceKind}
              onChange={(e) =>
                setCaptureSourceKind(e.target.value === 'pack_photo' ? 'pack_photo' : 'invoice')
              }
              className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs"
            >
              <option value="invoice">Invoice</option>
              <option value="pack_photo">Pack Photo</option>
            </select>
            <button
              type="button"
              data-testid="capture-kit-export-btn"
              disabled={!captureConsent || draft.lines.length === 0}
              onClick={() => void handleExportCaptureBundle()}
              className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 disabled:opacity-40 hover:bg-slate-50"
            >
              Export Bundle
            </button>
          </div>
        </details>

        <button
          type="button"
          data-testid="grn-post-btn"
          disabled={
            posting ||
            !!unitProblem ||
            !validation.canPost ||
            !selectedSupplierId ||
            !draft.invoiceNo.trim()
          }
          onClick={() => void handlePostGrn()}
          className="rounded-lg bg-[var(--brand-primary-700)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-40 hover:opacity-95"
        >
          {posting ? 'Posting…' : 'Post GRN & Receive Stock'}
        </button>
      </div>

      {/* Recently Posted GRNs */}
      {recentGrns.length > 0 && (
        <div className="border-t border-slate-200 pt-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2">
            Recent Posted GRNs
          </h3>
          <ul data-testid="recent-grns-list" className="divide-y divide-slate-100 text-xs">
            {recentGrns.map((g) => (
              <li key={g.id} className="py-1.5">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="font-mono font-semibold text-slate-900">{g.grnNo}</span>
                    <span className="ml-2 text-slate-600">{g.supplierName}</span>
                    <span className="ml-2 text-slate-400">Inv: {g.invoiceNo}</span>
                  </div>
                  <span className="font-mono font-medium text-slate-800">
                    {formatUgx(ugx(g.totalUgx))}
                  </span>
                </div>
                <GrnRecordPanel grnId={g.id} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
