import { isAndroidShell } from '../android-shell.js';
import {
  loadMoveInExistingContext,
  planMoveIn,
  runMoveIn,
  type MoveInDecisions,
  type MoveInPlan,
  type MoveInProgress,
  type MoveInRunResult,
  type ProductKind,
} from '@dawa/core';
import {
  cleanDisplayText,
  cleanMoveInBundle,
  generateMoveInTemplateXlsx,
  MAX_UNIT_PRICE_UGX,
  type CategoryOverride,
  type CleanedLot,
  type CleanedMoveIn,
  type CleanedProduct,
  type MoveInBundle,
  type MoveInColumnMap,
  type ParsedSpreadsheetPreview,
} from '@dawa/ingest/legacy';
import { TEST_LICENCE_ID } from '@dawa/licensing';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../auth/context.js';
import {
  backupToFile,
  hasBackupKeys,
  readLastBackups,
  type LastBackups,
} from '../backup/actions.js';
import { formatWhen } from '../backup/format.js';
import { KeySetup } from '../backup/KeySetup.js';
import { checkMoveInInMemory, getAppLedger } from '../db/client.js';
import { describeSaved, saveFile } from '../files/save-file.js';
import { useLicence } from '../licence/context.js';
import { reportExportMetadata } from '../reports/export/watermark.js';
import { formatStamp } from '../reports/format.js';
import { useTenantIdentity } from '../tenant.js';
import { Button, Input, Modal } from '../ui/components.js';
import {
  applyGuardRefusals,
  backupGateView,
  buildMoveInPlanInput,
  canProceedPastBackupGate,
  clearMoveInProgressNote,
  computeMoveInWrittenSummary,
  createInitialReviewState,
  describeLotIssue,
  describeLotSoftNote,
  describeProductIssue,
  describeProductSoftNote,
  effectiveLotExpiry,
  effectiveLotProductId,
  effectiveLotQuantity,
  effectiveProductBarcode,
  effectiveProductBrandName,
  effectiveProductSellPrice,
  evaluateReview,
  isLiveRunComplete,
  isoToKampalaDateTimeInput,
  loadMoveInProgressNote,
  loadSavedColumnMapping,
  kampalaDateTimeInputToIso,
  mergeReviewStateAfterReclean,
  readLastBackupsOrNone,
  noStockRowsText,
  readProblemsText,
  saveColumnMapping,
  saveMoveInProgressNote,
  setIncludeInactiveProducts,
  unclassifiedMovedInMedicines,
  untickNeedsAttentionGroup,
  type MoveInReviewState,
} from './model.js';
import type { ParseWorkerRequest, ParseWorkerResponse } from './parse.worker.js';
import { buildMoveInReportXlsx, moveInReportFileName } from './report.js';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type WizardStep =
  | 'before'
  | 'choose'
  | 'reading'
  | 'mapping'
  | 'as_of'
  | 'review'
  | 'checking'
  | 'importing'
  | 'done';

type ReviewTab = 'attention' | 'products' | 'stock' | 'suppliers';

interface ExistingPriceList {
  id: string;
  name: string;
}

const COLUMN_MAP_FIELDS: Array<{
  key: keyof MoveInColumnMap;
  label: string;
  required?: boolean;
}> = [
  { key: 'productName', label: 'Product name', required: true },
  { key: 'sellPrice', label: 'Sell price (UGX)', required: true },
  { key: 'genericName', label: 'Generic name' },
  { key: 'strength', label: 'Strength' },
  { key: 'formOrType', label: 'Form / type' },
  { key: 'kind', label: 'Kind' },
  { key: 'sellingUnit', label: 'Selling unit' },
  { key: 'wholesalePrice', label: 'Wholesale price' },
  { key: 'barcode', label: 'Barcode' },
  { key: 'shelf', label: 'Shelf' },
  { key: 'batchNo', label: 'Batch number' },
  { key: 'expiryDate', label: 'Expiry date' },
  { key: 'quantity', label: 'Quantity' },
  { key: 'costPrice', label: 'Cost price' },
  { key: 'supplier', label: 'Supplier' },
];

const PRODUCT_KIND_OPTIONS: Array<{ value: ProductKind; label: string }> = [
  { value: 'medicine', label: 'Medicine' },
  { value: 'medical_device_consumable', label: 'Medical device / consumable' },
  { value: 'cosmetic_personal_care', label: 'Cosmetic / personal care' },
  { value: 'supplement', label: 'Supplement' },
  { value: 'other', label: 'Other' },
];

/** Simple fixed-row virtualised list so thousands of rows scroll smoothly on phones. */
function VirtualList<T>({
  items,
  rowHeight,
  maxHeight = 420,
  emptyText,
  renderRow,
  rowKey,
}: {
  items: readonly T[];
  rowHeight: number;
  maxHeight?: number;
  emptyText: string;
  renderRow: (item: T, index: number) => React.ReactNode;
  /** A stable key per row, so a row's input keeps its focus when rows around it change. */
  rowKey?: (item: T, index: number) => string;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const totalHeight = items.length * rowHeight;
  const overscan = 6;
  const startIndex = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const visibleCount = Math.ceil(maxHeight / rowHeight) + overscan * 2;
  const endIndex = Math.min(items.length, startIndex + visibleCount);

  if (items.length === 0) {
    return <p className="py-6 text-center text-sm text-fg-2">{emptyText}</p>;
  }

  return (
    <div
      className="overflow-y-auto rounded-lg border border-hairline"
      style={{ maxHeight }}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div style={{ height: totalHeight, position: 'relative' }}>
        <div
          style={{
            position: 'absolute',
            top: startIndex * rowHeight,
            left: 0,
            right: 0,
          }}
        >
          {items.slice(startIndex, endIndex).map((item, i) => (
            <div
              key={rowKey ? rowKey(item, startIndex + i) : startIndex + i}
              style={{ minHeight: rowHeight }}
              className="border-b border-hairline px-3 py-2 last:border-b-0"
            >
              {renderRow(item, startIndex + i)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * Owner-only section rendered under Backups → Data (next to Start over).
 */
export function MoveInSection({
  onChanged,
  onOpenProducts,
}: {
  onChanged: () => void;
  onOpenProducts: () => void;
}) {
  const auth = useAuth();
  const [open, setOpen] = useState(false);
  const allowed = auth.user?.role === 'owner' && auth.can('settings.manage');
  const pendingNote = useMemo(() => (open ? null : loadMoveInProgressNote()), [open]);

  if (!allowed) return null;

  return (
    <section className="ds-card space-y-3 p-4" data-testid="move-in-section">
      <h3 className="font-semibold">Move in from another system</h3>
      <p className="text-sm text-fg-2">
        Bring your products, stock batches and suppliers from your old pharmacy software or a
        spreadsheet. Your file stays on this device and is never uploaded.
      </p>
      {pendingNote && (
        <p className="rounded bg-amber-50 px-3 py-2 text-xs text-amber-900">
          An earlier import (file <code>{pendingNote.fileSha256.slice(0, 8)}</code>) stopped at{' '}
          {String(pendingNote.completedCommands)} of {String(pendingNote.totalCommands)} records.
          Choose the same file to continue where it stopped.
        </p>
      )}
      <Button data-testid="move-in-open" onClick={() => setOpen(true)}>
        Move in from another system…
      </Button>
      {open && (
        <MoveInWizard
          onClose={() => setOpen(false)}
          onChanged={onChanged}
          onOpenProducts={() => {
            setOpen(false);
            onOpenProducts();
          }}
        />
      )}
    </section>
  );
}

/** Exported for tests; the app opens it from `MoveInSection`. */
export function MoveInWizard({
  onClose,
  onChanged,
  onOpenProducts,
}: {
  onClose: () => void;
  onChanged: () => void;
  onOpenProducts: () => void;
}) {
  const auth = useAuth();
  const { status } = useLicence();
  const tenant = useTenantIdentity();
  const isTestBuild = __DAWA_TEST_MODE__ && status?.licenceId === TEST_LICENCE_ID;

  const [step, setStep] = useState<WizardStep>('before');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Step 1: backup gate
  const [lastBackups, setLastBackups] = useState<LastBackups | null>(null);
  const [keysReady, setKeysReady] = useState(hasBackupKeys);
  const [backedUpNow, setBackedUpNow] = useState(false);
  const [backupNote, setBackupNote] = useState<string | null>(null);

  // Step 2–3: file & Web Worker parsing
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [readProgress, setReadProgress] = useState<{
    bytesRead: number;
    totalBytes: number | null;
    label: string;
  }>({ bytesRead: 0, totalBytes: null, label: 'Reading file…' });
  const [templateSavedNote, setTemplateSavedNote] = useState<string | null>(null);
  const [preview, setPreview] = useState<ParsedSpreadsheetPreview | null>(null);
  const [columnMap, setColumnMap] = useState<MoveInColumnMap | null>(null);

  // Step 4: as-of & already-imported check
  const [bundle, setBundle] = useState<MoveInBundle | null>(null);
  const [asOfLocal, setAsOfLocal] = useState('');
  const [importStatus, setImportStatus] = useState<{
    imported: boolean;
    finishedAt: string | null;
    recordedEntryCount: number;
  } | null>(null);

  // Step 5: review
  const [existingCtx, setExistingCtx] = useState<Awaited<
    ReturnType<typeof loadMoveInExistingContext>
  > | null>(null);
  const [existingWholesaleLists, setExistingWholesaleLists] = useState<ExistingPriceList[]>([]);
  const [cleaned, setCleaned] = useState<CleanedMoveIn | null>(null);
  const [reviewState, setReviewState] = useState<MoveInReviewState | null>(null);
  const [tab, setTab] = useState<ReviewTab>('attention');
  const [search, setSearch] = useState('');
  const [productFilter, setProductFilter] = useState<'all' | 'selected' | 'left_out' | 'existing'>(
    'all',
  );
  const [pin, setPin] = useState('');

  // Step 6–8: check run, import & done
  const [importProgress, setImportProgress] = useState<MoveInProgress | null>(null);
  const [finalPlan, setFinalPlan] = useState<MoveInPlan | null>(null);
  const [finalResult, setFinalResult] = useState<MoveInRunResult | null>(null);
  const [paused, setPaused] = useState(false);
  const [reportNote, setReportNote] = useState<string | null>(null);

  const workerRef = useRef<Worker | null>(null);
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    // Could not read it: no recent backup (the user can still back up now).
    void readLastBackupsOrNone(readLastBackups).then((b) => {
      if (active) setLastBackups(b);
    });
    return () => {
      active = false;
      workerRef.current?.terminate();
      workerRef.current = null;
      abortRef.current?.abort();
    };
  }, []);

  const gateView = backupGateView({
    lastBackupsRead: lastBackups !== null,
    lastFileBackupAt: lastBackups?.file?.at,
    backedUpNow,
    keysReady,
  });
  const canProceedBefore = canProceedPastBackupGate({
    isOwner: auth.user?.role === 'owner',
    canManageSettings: auth.can('settings.manage'),
    isTestBuild,
    lastFileBackupAt: lastBackups?.file?.at,
    backedUpNow,
  });

  const handleParsedBundle = useCallback(async (parsed: MoveInBundle, file: File) => {
    setBundle(parsed);
    const initialIso =
      parsed.source.asOf ?? parsed.source.asOfHint ?? new Date(file.lastModified).toISOString();
    setAsOfLocal(isoToKampalaDateTimeInput(initialIso));

    const { db } = await getAppLedger();
    const { getMoveInImportStatus } = await import('@dawa/core');
    const st = await getMoveInImportStatus(db, parsed.source.fileSha256);
    setImportStatus({
      imported: st.imported,
      finishedAt: st.finishedAt,
      recordedEntryCount: st.recordedEntryCount,
    });
    setStep('as_of');
  }, []);

  const runWorkerParse = useCallback(
    (
      req:
        | { kind: 'parse-file'; file: File; asOfOverride?: string | null }
        | {
            kind: 'apply-mapping';
            file: File;
            columnMap: MoveInColumnMap;
            asOfOverride?: string | null;
          },
      file: File,
    ) => {
      setError(null);
      setStep('reading');
      setReadProgress({ bytesRead: 0, totalBytes: file.size, label: 'Reading file…' });

      workerRef.current?.terminate();
      const worker = new Worker(new URL('./parse.worker.ts', import.meta.url), {
        type: 'module',
      });
      workerRef.current = worker;
      const id = ++reqIdRef.current;

      worker.onmessage = (event: MessageEvent<ParseWorkerResponse>) => {
        const msg = event.data;
        if (msg.id !== id) return;
        if (msg.type === 'progress') {
          setReadProgress({
            bytesRead: msg.bytesRead,
            totalBytes: msg.totalBytes,
            label: msg.label,
          });
          return;
        }
        worker.terminate();
        if (workerRef.current === worker) workerRef.current = null;

        if (msg.type === 'error') {
          setError(msg.message);
          setStep(req.kind === 'apply-mapping' ? 'mapping' : 'choose');
          return;
        }
        if (msg.type === 'needs-mapping') {
          setPreview(msg.preview);
          const saved = loadSavedColumnMapping(msg.preview.headers);
          setColumnMap(saved ?? msg.preview.inferredMapping);
          setStep('mapping');
          return;
        }
        if (msg.type === 'bundle') {
          void handleParsedBundle(msg.bundle, file).catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
            setStep('choose');
          });
        }
      };

      worker.onerror = (ev) => {
        worker.terminate();
        if (workerRef.current === worker) workerRef.current = null;
        setError(ev.message || 'Could not read that file.');
        setStep('choose');
      };

      worker.postMessage({ ...req, id } as ParseWorkerRequest);
    },
    [handleParsedBundle],
  );

  const onFileSelected = (file: File | undefined) => {
    if (!file) return;
    setSelectedFile(file);
    runWorkerParse({ kind: 'parse-file', file }, file);
  };

  const onDownloadTemplate = async () => {
    setError(null);
    try {
      const bytes = generateMoveInTemplateXlsx();
      const saved = await saveFile('Move-in template.xlsx', bytes, XLSX_MIME);
      setTemplateSavedNote(`Saved ${describeSaved(saved)}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onApplyMapping = () => {
    if (!selectedFile || !preview || !columnMap) return;
    if (columnMap.productName === null || columnMap.sellPrice === null) {
      setError('Pick the columns for Product name and Sell price.');
      return;
    }
    saveColumnMapping(preview.headers, columnMap);
    runWorkerParse(
      {
        kind: 'apply-mapping',
        file: selectedFile,
        columnMap,
      },
      selectedFile,
    );
  };

  const onProceedToReview = async () => {
    if (!bundle) return;
    const asOfIso = kampalaDateTimeInputToIso(asOfLocal);
    if (!asOfIso) {
      setError('Enter the date and time when this file was taken from the old system.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { db } = await getAppLedger();
      const existing = await loadMoveInExistingContext(db);
      const wholesaleRows = await db
        .selectFrom('price_lists')
        .select(['id', 'name'])
        .where('kind', '=', 'wholesale')
        .where('active', '=', 1)
        .execute();

      setExistingCtx(existing);
      setExistingWholesaleLists(wholesaleRows);

      const cleanedBundle = await cleanMoveInBundle(bundle, { existing });
      setCleaned(cleanedBundle);
      const initState = createInitialReviewState(cleanedBundle, wholesaleRows[0]?.id ?? null);
      setReviewState(initState);
      const ev = evaluateReview(cleanedBundle, initState);
      setTab(ev.groups.length > 0 ? 'attention' : 'products');
      setStep('review');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const updateCategoryOverride = useCallback(
    async (rawCategory: string, override: CategoryOverride) => {
      if (!bundle || !reviewState || !existingCtx) return;
      const key = cleanDisplayText(rawCategory).toLowerCase();
      const nextOverrides = { ...reviewState.categoryOverrides, [key]: override };
      const recleaned = await cleanMoveInBundle(bundle, {
        existing: existingCtx,
        categoryOverrides: nextOverrides,
      });
      setCleaned(recleaned);
      setReviewState((prev) =>
        prev
          ? {
              ...mergeReviewStateAfterReclean(prev, recleaned),
              categoryOverrides: nextOverrides,
            }
          : prev,
      );
    },
    [bundle, existingCtx, reviewState],
  );

  const evaluated = useMemo(
    () => (cleaned && reviewState ? evaluateReview(cleaned, reviewState) : null),
    [cleaned, reviewState],
  );

  const buildDecisions = useCallback((): MoveInDecisions => {
    const useExistingList =
      reviewState?.wholesalePriceListMode === 'existing' &&
      reviewState.selectedWholesalePriceListId;
    return {
      branchId: 'br-main',
      wholesalePriceListId: useExistingList ? reviewState.selectedWholesalePriceListId : null,
    };
  }, [reviewState]);

  const executeLiveImport = useCallback(async () => {
    if (!cleaned || !reviewState || !bundle) return;
    const asOfIso = kampalaDateTimeInputToIso(asOfLocal);
    if (!asOfIso) return;

    setStep('importing');
    setPaused(false);
    setError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    // Each batch is saved on its own, so a run that was cancelled, failed or cut short (leaving
    // Backups stops it) may already have saved products: Sell must then read its catalogue again.
    let started = false;
    let written = 0;
    let threw = false;

    try {
      const { db, bus } = await getAppLedger();
      const ctx = await auth.context();
      const planInput = buildMoveInPlanInput(cleaned, reviewState, asOfIso);
      const decisions = buildDecisions();
      const plan = await planMoveIn(planInput, decisions, db);
      setFinalPlan(plan);

      started = true;
      const res = await runMoveIn(plan, bus, ctx, {
        chunkSize: 200,
        signal: controller.signal,
        onProgress: (p) => {
          written = p.writtenOps;
          setImportProgress(p);
          saveMoveInProgressNote({
            fileSha256: bundle.source.fileSha256,
            completedCommands: p.completed,
            totalCommands: p.total,
            updatedAt: new Date().toISOString(),
          });
        },
      });
      written = res.writtenOps;
      setFinalResult(res);

      if (res.aborted) {
        setPaused(true);
        return;
      }

      if (isLiveRunComplete(res)) {
        clearMoveInProgressNote();
      } else {
        saveMoveInProgressNote({
          fileSha256: bundle.source.fileSha256,
          completedCommands: res.writtenOps,
          totalCommands: plan.counts.totalCommands,
          updatedAt: new Date().toISOString(),
        });
      }
      setStep('done');
    } catch (err) {
      threw = true;
      setError(err instanceof Error ? err.message : String(err));
      setStep('review');
    } finally {
      abortRef.current = null;
      // A failed run cannot say how much it saved, so it counts as having saved something.
      if (started && (written > 0 || threw)) onChanged();
    }
  }, [asOfLocal, auth, buildDecisions, bundle, cleaned, onChanged, reviewState]);

  const onCheckAndImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cleaned || !reviewState || !evaluated || evaluated.isBlocked || !auth.user) return;
    const asOfIso = kampalaDateTimeInputToIso(asOfLocal);
    if (!asOfIso) {
      setError('Missing "as of" date and time.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      // Re-check the 1-hour backup gate in case a long review pushed the backup past 1 hour.
      const freshBackups = await readLastBackups();
      setLastBackups(freshBackups);
      const stillBackedUp = canProceedPastBackupGate({
        isOwner: auth.user.role === 'owner',
        canManageSettings: auth.can('settings.manage'),
        isTestBuild,
        lastFileBackupAt: freshBackups.file?.at,
        backedUpNow: false,
      });
      if (!stillBackedUp) {
        setBackedUpNow(false);
        setError(
          'Your last backup file is more than an hour old. Save a fresh backup before importing.',
        );
        setStep('before');
        return;
      }

      const pinResult = await auth.service.verifyPin(auth.user.id, pin);
      setPin('');
      if (!pinResult.ok) {
        setError(
          pinResult.reason === 'locked' ? 'Too many wrong PINs. Try again later.' : 'Wrong PIN.',
        );
        return;
      }

      // Step 6: Dry run in throwaway in-memory SQLite copy
      setStep('checking');
      const ctx = await auth.context();
      const planInput = buildMoveInPlanInput(cleaned, reviewState, asOfIso);
      const decisions = buildDecisions();
      const dryRun = await checkMoveInInMemory(planInput, decisions, ctx);

      if (!dryRun.ok) {
        setReviewState((prev) => (prev ? applyGuardRefusals(prev, dryRun.result.failed) : prev));
        setTab('attention');
        setError(
          `${String(dryRun.result.failed.length)} item(s) could not pass the safety check. Fix or untick them in Needs attention, then try again. Nothing has been saved yet.`,
        );
        setStep('review');
        return;
      }

      // Step 7: Live import
      await executeLiveImport();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStep('review');
    } finally {
      setBusy(false);
    }
  };

  const onSaveReport = async () => {
    if (!bundle || !cleaned || !reviewState || !finalPlan || !finalResult) return;
    const asOfIso = kampalaDateTimeInputToIso(asOfLocal) ?? new Date().toISOString();
    setError(null);
    try {
      const nowMs = Date.now();
      const meta = await reportExportMetadata(
        `move-in:${bundle.source.fileSha256.slice(0, 12)}`,
        nowMs,
      );
      const bytes = await buildMoveInReportXlsx(
        {
          bundle,
          cleaned,
          state: reviewState,
          asOfIso,
          plan: finalPlan,
          result: finalResult,
        },
        {
          tradingName: tenant.tradingName,
          legalName: tenant.legalName,
          address: tenant.address,
          tin: tenant.tin,
        },
        meta,
        formatStamp(nowMs),
      );
      const saved = await saveFile(moveInReportFileName(asOfIso), bytes, XLSX_MIME);
      setReportNote(`Saved ${describeSaved(saved)}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Filtered lists for review tabs
  const searchLower = search.trim().toLowerCase();
  const filteredProducts = useMemo(() => {
    if (!cleaned || !reviewState) return [];
    return cleaned.products.filter((p) => {
      const sel = Boolean(reviewState.selectedProducts[p.productId]);
      if (productFilter === 'selected' && !sel) return false;
      if (productFilter === 'left_out' && sel) return false;
      if (productFilter === 'existing' && !p.alreadyInDawaTill) return false;
      if (searchLower) {
        const hay =
          `${p.brandName} ${p.genericName ?? ''} ${p.barcode ?? ''} ${p.rawCategory}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    });
  }, [cleaned, productFilter, reviewState, searchLower]);

  const filteredLots = useMemo(() => {
    if (!cleaned) return [];
    if (!searchLower) return cleaned.lots;
    return cleaned.lots.filter((l) => {
      const hay =
        `${l.productName} ${l.batchNo ?? ''} ${l.expiryDate ?? ''} ${l.shelf ?? ''}`.toLowerCase();
      return hay.includes(searchLower);
    });
  }, [cleaned, searchLower]);

  const filteredSuppliers = useMemo(() => {
    if (!cleaned) return [];
    if (!searchLower) return cleaned.suppliers;
    return cleaned.suppliers.filter((s) =>
      `${s.name} ${s.phone ?? ''} ${s.address ?? ''}`.toLowerCase().includes(searchLower),
    );
  }, [cleaned, searchLower]);

  const productById = useMemo(() => {
    const m = new Map<string, CleanedProduct>();
    if (cleaned) for (const p of cleaned.products) m.set(p.productId, p);
    return m;
  }, [cleaned]);

  const lotByKey = useMemo(() => {
    const m = new Map<string, CleanedLot>();
    if (cleaned) for (const l of cleaned.lots) m.set(l.lotKey, l);
    return m;
  }, [cleaned]);

  const hasWholesalePrices = useMemo(
    () => Boolean(cleaned?.products.some((p) => (p.wholesalePriceUgx ?? 0) > 0)),
    [cleaned],
  );

  const canClose = step !== 'checking' && (step !== 'importing' || paused);

  return (
    <Modal label="Move in from another system" className="w-full max-w-4xl">
      <div className="max-h-[82vh] space-y-4 overflow-y-auto pr-1" data-testid="move-in-wizard">
        <div className="flex items-center justify-between gap-2 border-b border-hairline pb-2">
          <div>
            <h3 className="text-base font-semibold">Move in from another system</h3>
            <p className="text-xs text-fg-2">
              Your file stays on this device. It is never uploaded.
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            data-testid="move-in-close"
            onClick={onClose}
            disabled={!canClose}
          >
            Close
          </Button>
        </div>

        {error && (
          <p
            role="alert"
            data-testid="move-in-error"
            className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800"
          >
            {error}
          </p>
        )}

        {/* STEP 1: BEFORE YOU START */}
        {step === 'before' && (
          <div className="space-y-4 text-sm" data-testid="move-in-step-before">
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-2">
              <h4 className="font-semibold">1. Take a backup first</h4>
              <p className="text-fg-2">
                {isTestBuild
                  ? 'Before bringing in data, we advise saving a backup file. On this test licence you can also continue without one.'
                  : 'Before bringing in data, save a backup file (made within the last hour) so you can always go back.'}
              </p>
              {gateView === 'checking' ? (
                <p className="text-fg-2" data-testid="move-in-backup-checking">
                  Checking your last backup…
                </p>
              ) : gateView === 'recent_backup' ? (
                <p className="font-medium text-emerald-800" data-testid="move-in-backup-ok">
                  Recent backup ready
                  {lastBackups?.file?.at ? ` (${formatWhen(lastBackups.file.at)})` : ''}.
                </p>
              ) : gateView === 'back_up_now' ? (
                <Button
                  disabled={busy}
                  data-testid="move-in-backup-now"
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    void backupToFile()
                      .then(async (r) => {
                        setBackedUpNow(true);
                        setBackupNote(`Saved ${r.fileName}${r.savedTo ? ` to ${r.savedTo}` : ''}.`);
                        setLastBackups(await readLastBackups());
                      })
                      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                      .finally(() => setBusy(false));
                  }}
                >
                  {busy ? 'Backing up…' : 'Back up now to a file'}
                </Button>
              ) : (
                <KeySetup
                  onDone={() => {
                    setKeysReady(true);
                  }}
                />
              )}
              {backupNote && <p className="text-xs text-emerald-800">{backupNote}</p>}
            </div>

            <div className="flex justify-end">
              <Button
                data-testid="move-in-continue-before"
                disabled={!canProceedBefore || busy}
                onClick={() => {
                  setError(null);
                  setStep('choose');
                }}
              >
                Continue
              </Button>
            </div>
          </div>
        )}

        {/* STEP 2: CHOOSE FILE */}
        {step === 'choose' && (
          <div className="space-y-4 text-sm" data-testid="move-in-step-choose">
            <h4 className="font-semibold">2. Choose your file</h4>
            <p className="text-fg-2">
              Choose a database backup (<code>.sql</code>) or a stock spreadsheet (
              <code>.xlsx</code>, <code>.xls</code>, <code>.csv</code>).
            </p>
            {__DAWA_TEST_MODE__ && isAndroidShell() && (
              <div className="space-y-2">
                <p>
                  Try the stock template with two products, two batches and one supplier. Supplier
                  invoices belong in Receive.
                </p>
                <Button
                  variant="secondary"
                  data-testid="move-in-practice"
                  onClick={() =>
                    onFileSelected(
                      new File(
                        [new Uint8Array(generateMoveInTemplateXlsx())],
                        'Practice stock.xlsx',
                        { type: XLSX_MIME },
                      ),
                    )
                  }
                >
                  Try sample stock
                </Button>
              </div>
            )}
            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4 space-y-3">
              <input
                type="file"
                accept=".sql,.xlsx,.xls,.csv"
                data-testid="move-in-file-input"
                onChange={(e) => onFileSelected(e.currentTarget.files?.[0])}
                className="block w-full text-sm"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3">
              <Button
                variant="secondary"
                size="sm"
                data-testid="move-in-download-template"
                onClick={() => void onDownloadTemplate()}
              >
                Download the spreadsheet template
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setStep('before')}>
                Back
              </Button>
            </div>
            {templateSavedNote && (
              <p className="text-xs text-emerald-800" data-testid="move-in-template-saved">
                {templateSavedNote}
              </p>
            )}
          </div>
        )}

        {/* STEP 3: READING */}
        {step === 'reading' && (
          <div className="space-y-3 py-6 text-sm" data-testid="move-in-step-reading">
            <p className="font-medium">{readProgress.label}</p>
            <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
              <div
                className="h-full bg-teal-600 transition-all"
                style={{
                  width:
                    readProgress.totalBytes && readProgress.totalBytes > 0
                      ? `${String(Math.min(100, Math.round((readProgress.bytesRead / readProgress.totalBytes) * 100)))}%`
                      : '35%',
                }}
              />
            </div>
            <p className="text-xs text-fg-2">
              {readProgress.totalBytes
                ? `${(readProgress.bytesRead / 1024 / 1024).toFixed(1)} MB of ${(readProgress.totalBytes / 1024 / 1024).toFixed(1)} MB`
                : 'Reading on this device…'}
            </p>
          </div>
        )}

        {/* STEP 3B: COLUMN MAPPING (generic spreadsheet) */}
        {step === 'mapping' && preview && columnMap && (
          <div className="space-y-4 text-sm" data-testid="move-in-step-mapping">
            <div>
              <h4 className="font-semibold">Match your spreadsheet columns</h4>
              <p className="text-xs text-fg-2">
                Found {String(preview.totalDataRows)} rows. Required fields are marked with *. Your
                choices are remembered on this device for spreadsheets with the same headers.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {COLUMN_MAP_FIELDS.map((field) => (
                <label key={field.key} className="block space-y-1 text-xs">
                  <span className="font-medium">
                    {field.label}
                    {field.required ? ' *' : ''}
                  </span>
                  <select
                    data-testid={`move-in-map-${field.key}`}
                    value={columnMap[field.key] === null ? '' : String(columnMap[field.key])}
                    onChange={(e) => {
                      const val = e.target.value === '' ? null : Number(e.target.value);
                      setColumnMap((prev) => (prev ? { ...prev, [field.key]: val } : prev));
                    }}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm"
                  >
                    <option value="">— Not in file —</option>
                    {preview.headers.map((h, idx) => (
                      <option key={idx} value={String(idx)}>
                        {h || `Column ${String(idx + 1)}`}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>

            <div className="space-y-1">
              <p className="text-xs font-medium text-fg-2">First 5 rows preview</p>
              <div className="overflow-x-auto rounded-lg border border-hairline">
                <table className="min-w-full text-xs">
                  <thead className="bg-slate-50">
                    <tr>
                      {preview.headers.map((h, i) => (
                        <th key={i} className="border-b px-2 py-1 text-left font-medium">
                          {h || `Col ${String(i + 1)}`}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.previewRows.map((row, rIdx) => (
                      <tr key={rIdx} className="border-b last:border-b-0">
                        {preview.headers.map((_, cIdx) => (
                          <td key={cIdx} className="max-w-[160px] truncate px-2 py-1">
                            {row[cIdx] ?? ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="flex justify-between">
              <Button variant="ghost" size="sm" onClick={() => setStep('choose')}>
                Choose another file
              </Button>
              <Button data-testid="move-in-apply-mapping" onClick={onApplyMapping}>
                Continue
              </Button>
            </div>
          </div>
        )}

        {/* STEP 4: AS-OF TIME */}
        {step === 'as_of' && bundle && (
          <div className="space-y-4 text-sm" data-testid="move-in-step-as-of">
            <h4 className="font-semibold">When was this file taken from the old system?</h4>

            {importStatus?.imported ? (
              <div
                data-testid="move-in-already-imported"
                className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 space-y-2"
              >
                <p className="font-semibold text-emerald-900">
                  This file was already brought in
                  {importStatus.finishedAt ? ` on ${formatWhen(importStatus.finishedAt)}` : ''}.
                </p>
                <p className="text-xs text-emerald-800">
                  Nothing new will be written. If you exported a newer file from the old system,
                  choose that file instead.
                </p>
                <div className="pt-2">
                  <Button variant="secondary" size="sm" onClick={() => setStep('choose')}>
                    Choose another file
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {importStatus && importStatus.recordedEntryCount > 0 && (
                  <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    Found {String(importStatus.recordedEntryCount)} stock batches already saved from
                    an earlier attempt with this file — importing will continue where it stopped.
                  </p>
                )}
                <label className="block space-y-1">
                  <span className="font-medium">Export date and time (Kampala time)</span>
                  <input
                    type="datetime-local"
                    data-testid="move-in-as-of-input"
                    value={asOfLocal}
                    onChange={(e) => setAsOfLocal(e.target.value)}
                    className="block rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </label>
                <p className="text-xs text-fg-2">
                  Sales you make in DawaTill after this time are taken off the imported stock.
                </p>
                {(() => {
                  const iso = kampalaDateTimeInputToIso(asOfLocal);
                  return iso && Date.parse(iso) > Date.now() + 5 * 60_000 ? (
                    <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
                      This date and time is in the future compared to this computer&rsquo;s clock.
                      Adjust it or check the clock before continuing.
                    </p>
                  ) : null;
                })()}
                <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-fg-2">
                  File: <strong>{bundle.source.fileName}</strong> · {String(bundle.products.length)}{' '}
                  products · {String(bundle.lots.length)} positive stock rows ·{' '}
                  {String(bundle.suppliers.length)} suppliers
                  {bundle.warnings.length > 0
                    ? ` · ${String(bundle.warnings.length)} read warning(s)`
                    : ''}
                </div>
                <div className="flex justify-between">
                  <Button variant="ghost" size="sm" onClick={() => setStep('choose')}>
                    Back
                  </Button>
                  <Button
                    data-testid="move-in-to-review"
                    disabled={busy || !asOfLocal}
                    onClick={() => void onProceedToReview()}
                  >
                    {busy ? 'Preparing review…' : 'Review items'}
                  </Button>
                </div>
              </>
            )}
          </div>
        )}

        {/* STEP 5: REVIEW */}
        {step === 'review' && cleaned && reviewState && evaluated && (
          <div className="space-y-4 text-sm" data-testid="move-in-step-review">
            {/* Top totals */}
            <div
              data-testid="move-in-totals"
              className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-1 text-xs sm:text-sm"
            >
              <div>
                <strong>Products:</strong> {String(evaluated.productsToBring)} to bring ·{' '}
                {String(evaluated.productsLeftOut)} left out
                {evaluated.inactiveProductsLeftOut > 0
                  ? ` (${String(evaluated.inactiveProductsLeftOut)} inactive)`
                  : ''}{' '}
                ·{' '}
                <span
                  className={
                    evaluated.productsNeedingAttention > 0
                      ? 'font-semibold text-red-700'
                      : 'text-emerald-800'
                  }
                >
                  {String(evaluated.productsNeedingAttention)} need attention
                </span>
              </div>
              <div>
                <strong>Stock:</strong> {String(evaluated.lotsToBring)} batches · value UGX{' '}
                {evaluated.totalStockValueUgx.toLocaleString('en-US')} at cost
                {evaluated.lotsNeedingAttention > 0 && (
                  <span className="font-semibold text-red-700">
                    {' '}
                    · {String(evaluated.lotsNeedingAttention)} need attention
                  </span>
                )}
                {noStockRowsText(cleaned.summary) && (
                  <span className="text-fg-2" data-testid="move-in-no-stock-rows">
                    {' '}
                    · {noStockRowsText(cleaned.summary)}
                  </span>
                )}
              </div>
              {/* Only while rows still wait for a quantity (PR #170 review). */}
              {readProblemsText(cleaned.summary) &&
                (evaluated.groups.find((g) => g.key === 'unreadable_quantity')?.count ?? 0) > 0 && (
                  <div data-testid="move-in-unreadable-rows" className="font-semibold text-red-700">
                    {readProblemsText(cleaned.summary)}
                  </div>
                )}
              <div>
                <strong>Suppliers:</strong> {String(evaluated.suppliersToBring)}
                {cleaned.summary.negativeStockRows > 0 && (
                  <span className="text-fg-2">
                    {' '}
                    · {String(cleaned.summary.negativeStockRows)} negative stock rows left out (
                    {String(cleaned.summary.negativeStockProducts)} products)
                  </span>
                )}
              </div>
            </div>

            {/* Existing wholesale price list choice */}
            {hasWholesalePrices && existingWholesaleLists.length > 0 && (
              <div className="rounded-lg border border-slate-200 p-3 space-y-2 text-xs">
                <p className="font-medium">Wholesale prices</p>
                <div className="flex flex-wrap gap-3">
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="ws-list-mode"
                      checked={reviewState.wholesalePriceListMode === 'existing'}
                      onChange={() =>
                        setReviewState((p) =>
                          p ? { ...p, wholesalePriceListMode: 'existing' } : p,
                        )
                      }
                    />
                    Add to existing list:
                    <select
                      value={reviewState.selectedWholesalePriceListId ?? ''}
                      onChange={(e) =>
                        setReviewState((p) =>
                          p
                            ? {
                                ...p,
                                wholesalePriceListMode: 'existing',
                                selectedWholesalePriceListId: e.target.value,
                              }
                            : p,
                        )
                      }
                      className="rounded border border-slate-300 bg-white px-2 py-0.5"
                    >
                      {existingWholesaleLists.map((pl) => (
                        <option key={pl.id} value={pl.id}>
                          {pl.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="ws-list-mode"
                      checked={reviewState.wholesalePriceListMode === 'new'}
                      onChange={() =>
                        setReviewState((p) => (p ? { ...p, wholesalePriceListMode: 'new' } : p))
                      }
                    />
                    Create &ldquo;Wholesale (from old system)&rdquo;
                  </label>
                </div>
              </div>
            )}

            {/* Tabs */}
            <div className="flex flex-wrap gap-2 border-b border-hairline pb-2">
              {(
                [
                  {
                    id: 'attention',
                    label: `Needs attention (${String(evaluated.productsNeedingAttention + evaluated.lotsNeedingAttention)})`,
                  },
                  { id: 'products', label: `Products (${String(cleaned.products.length)})` },
                  { id: 'stock', label: `Stock (${String(cleaned.lots.length)})` },
                  { id: 'suppliers', label: `Suppliers (${String(cleaned.suppliers.length)})` },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  data-testid={`move-in-tab-${t.id}`}
                  onClick={() => setTab(t.id)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${
                    tab === t.id
                      ? 'bg-teal-700 text-white'
                      : 'border border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* NEEDS ATTENTION TAB */}
            {tab === 'attention' && (
              <div className="space-y-4" data-testid="move-in-attention-panel">
                {/* Also once every row is fixed: the fixed rows stay listed, ticked (PR #170 review). */}
                {evaluated.groups.every((g) => g.count === 0) && (
                  <p
                    data-testid="move-in-attention-ready"
                    className="rounded-lg bg-emerald-50 px-3 py-3 text-sm text-emerald-800"
                  >
                    Everything ticked is ready to check and import.
                  </p>
                )}
                {evaluated.groups.map((group) => (
                  <div
                    key={group.key}
                    data-testid={`move-in-group-${group.key}`}
                    className="rounded-xl border border-amber-200 bg-amber-50/40 p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h5 className="font-semibold text-amber-950">
                        {group.label} (
                        {group.count === 0 ? 'all done' : `${String(group.count)} left`})
                      </h5>
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid={`move-in-untick-${group.key}`}
                        onClick={() =>
                          setReviewState((prev) =>
                            prev ? untickNeedsAttentionGroup(cleaned, prev, group.key) : prev,
                          )
                        }
                      >
                        Untick all in this group
                      </Button>
                    </div>

                    {/* Category not chosen: quick big buttons per category */}
                    {group.key === 'category_not_chosen' && (
                      <div className="space-y-2">
                        {cleaned.categories
                          .filter((c) => c.needsChoice)
                          .map((cat) => (
                            <div
                              key={cat.key}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white p-2 text-xs border border-slate-200"
                            >
                              <span>
                                <strong>{cat.rawCategory || '(Blank)'}</strong> (
                                {String(cat.productCount)} products)
                              </span>
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  size="sm"
                                  data-testid={`move-in-cat-med-${cat.key}`}
                                  onClick={() =>
                                    void updateCategoryOverride(cat.rawCategory, {
                                      kind: 'medicine',
                                    })
                                  }
                                >
                                  Medicine
                                </Button>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  data-testid={`move-in-cat-other-${cat.key}`}
                                  onClick={() =>
                                    void updateCategoryOverride(cat.rawCategory, {
                                      kind: 'other',
                                    })
                                  }
                                >
                                  Other
                                </Button>
                              </div>
                            </div>
                          ))}
                      </div>
                    )}

                    {/* Product rows in this group */}
                    {group.key !== 'category_not_chosen' && group.productIds.length > 0 && (
                      <VirtualList
                        items={group.productIds}
                        rowHeight={72}
                        maxHeight={260}
                        emptyText=""
                        rowKey={(pid) => pid}
                        renderRow={(pid) => {
                          const p = productById.get(pid);
                          if (!p) return null;
                          const fixed = group.resolvedIds.includes(pid);
                          const edit = reviewState.productEdits[pid];
                          const price = effectiveProductSellPrice(p, reviewState);
                          const bc = effectiveProductBarcode(p, reviewState);
                          return (
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <label className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={Boolean(reviewState.selectedProducts[pid])}
                                  onChange={(e) =>
                                    setReviewState((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            selectedProducts: {
                                              ...prev.selectedProducts,
                                              [pid]: e.target.checked,
                                            },
                                          }
                                        : prev,
                                    )
                                  }
                                />
                                <span className="font-medium">
                                  {effectiveProductBrandName(p, reviewState)}
                                </span>
                              </label>

                              <div className="flex flex-wrap items-center gap-2">
                                {fixed && (
                                  <span
                                    data-testid={`move-in-fixed-${pid}`}
                                    className="font-semibold text-emerald-700"
                                  >
                                    ✓ Done
                                  </span>
                                )}
                                {group.key === 'no_selling_price' && (
                                  <input
                                    type="number"
                                    min={1}
                                    max={MAX_UNIT_PRICE_UGX}
                                    placeholder="Sell price UGX"
                                    data-testid={`move-in-fix-price-${pid}`}
                                    value={price ?? ''}
                                    onChange={(e) => {
                                      const v = e.target.value.trim();
                                      const n = v === '' ? null : Math.round(Number(v));
                                      setReviewState((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              productEdits: {
                                                ...prev.productEdits,
                                                [pid]: {
                                                  ...prev.productEdits[pid],
                                                  sellPriceUgx: Number.isFinite(n) ? n : null,
                                                },
                                              },
                                            }
                                          : prev,
                                      );
                                    }}
                                    className="w-32 rounded border border-slate-300 px-2 py-1 text-xs"
                                  />
                                )}

                                {(group.key === 'same_name_different_price' ||
                                  group.key === 'ambiguous_existing_match') && (
                                  <>
                                    <input
                                      type="text"
                                      value={edit?.brandName ?? p.suggestedName ?? p.brandName}
                                      onChange={(e) =>
                                        setReviewState((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                productEdits: {
                                                  ...prev.productEdits,
                                                  [pid]: {
                                                    ...prev.productEdits[pid],
                                                    brandName: e.target.value,
                                                    acknowledgedDuplicate: true,
                                                  },
                                                },
                                              }
                                            : prev,
                                        )
                                      }
                                      className="w-44 rounded border border-slate-300 px-2 py-1 text-xs"
                                    />
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      onClick={() =>
                                        setReviewState((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                productEdits: {
                                                  ...prev.productEdits,
                                                  [pid]: {
                                                    ...prev.productEdits[pid],
                                                    acknowledgedDuplicate: true,
                                                  },
                                                },
                                              }
                                            : prev,
                                        )
                                      }
                                    >
                                      Keep as {p.suggestedName ?? p.brandName}
                                    </Button>
                                  </>
                                )}

                                {group.key === 'barcode_conflict' && (
                                  <>
                                    <input
                                      type="text"
                                      value={bc ?? ''}
                                      placeholder="Barcode"
                                      onChange={(e) =>
                                        setReviewState((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                productEdits: {
                                                  ...prev.productEdits,
                                                  [pid]: {
                                                    ...prev.productEdits[pid],
                                                    barcode: e.target.value,
                                                  },
                                                },
                                              }
                                            : prev,
                                        )
                                      }
                                      className="w-36 rounded border border-slate-300 px-2 py-1 text-xs"
                                    />
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      onClick={() =>
                                        setReviewState((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                productEdits: {
                                                  ...prev.productEdits,
                                                  [pid]: {
                                                    ...prev.productEdits[pid],
                                                    barcode: null,
                                                  },
                                                },
                                              }
                                            : prev,
                                        )
                                      }
                                    >
                                      Clear barcode
                                    </Button>
                                  </>
                                )}

                                {group.key === 'guard_refused' && (
                                  <span className="text-red-700">
                                    {reviewState.guardRefusals[pid]}
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        }}
                      />
                    )}

                    {/* Lot rows in this group */}
                    {group.lotKeys.length > 0 && (
                      <VirtualList
                        items={group.lotKeys}
                        rowHeight={76}
                        maxHeight={260}
                        emptyText=""
                        rowKey={(lk) => lk}
                        renderRow={(lk) => {
                          const l = lotByKey.get(lk);
                          if (!l) return null;
                          const fixed = group.resolvedIds.includes(lk);
                          const exp = effectiveLotExpiry(l, reviewState);
                          const qty = effectiveLotQuantity(l, reviewState);
                          const linkedPid = effectiveLotProductId(l, reviewState);
                          return (
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <label className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={Boolean(reviewState.selectedLots[lk])}
                                  onChange={(e) =>
                                    setReviewState((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            selectedLots: {
                                              ...prev.selectedLots,
                                              [lk]: e.target.checked,
                                            },
                                          }
                                        : prev,
                                    )
                                  }
                                />
                                <span>
                                  <strong>{l.productName || '(Unlinked batch)'}</strong> · Batch{' '}
                                  {l.batchNo ?? 'Auto'} ·{' '}
                                  {l.unreadableQuantity
                                    ? `Qty in the file: "${l.quantityRaw ?? ''}"`
                                    : `Qty ${String(l.quantity)}`}
                                  {l.expiryRaw ? ` · Old expiry: ${l.expiryRaw}` : ''}
                                </span>
                              </label>

                              <div className="flex flex-wrap items-center gap-2">
                                {fixed && (
                                  <span
                                    data-testid={`move-in-fixed-${lk}`}
                                    className="font-semibold text-emerald-700"
                                  >
                                    ✓ Done
                                  </span>
                                )}
                                {group.key === 'no_expiry_medicine' && (
                                  <input
                                    type="date"
                                    data-testid={`move-in-fix-expiry-${lk}`}
                                    value={exp ?? ''}
                                    onChange={(e) =>
                                      setReviewState((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              lotEdits: {
                                                ...prev.lotEdits,
                                                [lk]: {
                                                  ...prev.lotEdits[lk],
                                                  expiryDate: e.target.value || null,
                                                },
                                              },
                                            }
                                          : prev,
                                      )
                                    }
                                    className="rounded border border-slate-300 px-2 py-1 text-xs"
                                  />
                                )}

                                {group.key === 'unlinked_stock' && (
                                  <select
                                    value={linkedPid ?? ''}
                                    onChange={(e) =>
                                      setReviewState((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              lotEdits: {
                                                ...prev.lotEdits,
                                                [lk]: {
                                                  ...prev.lotEdits[lk],
                                                  productId: e.target.value || null,
                                                },
                                              },
                                            }
                                          : prev,
                                      )
                                    }
                                    className="max-w-[220px] rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                                  >
                                    <option value="">— Pick product —</option>
                                    {cleaned.products.slice(0, 500).map((p) => (
                                      <option key={p.productId} value={p.productId}>
                                        {p.brandName}
                                      </option>
                                    ))}
                                  </select>
                                )}

                                {(group.key === 'fractional_quantity' ||
                                  group.key === 'unreadable_quantity') && (
                                  <input
                                    data-testid={`move-in-fix-qty-${lk}`}
                                    type="number"
                                    min={1}
                                    step={1}
                                    placeholder="Whole qty"
                                    value={qty ?? ''}
                                    onChange={(e) => {
                                      const v = e.target.value.trim();
                                      const n = v === '' ? null : Math.round(Number(v));
                                      setReviewState((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              lotEdits: {
                                                ...prev.lotEdits,
                                                [lk]: {
                                                  ...prev.lotEdits[lk],
                                                  quantity: Number.isFinite(n) ? n : null,
                                                },
                                              },
                                            }
                                          : prev,
                                      );
                                    }}
                                    className="w-24 rounded border border-slate-300 px-2 py-1 text-xs"
                                  />
                                )}

                                {group.key === 'guard_refused' && (
                                  <span className="text-red-700">
                                    {reviewState.guardRefusals[lk]}
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        }}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* PRODUCTS TAB */}
            {tab === 'products' && (
              <div className="space-y-3" data-testid="move-in-products-panel">
                {/* Editable category map */}
                {cleaned.categories.length > 0 && (
                  <details className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs">
                    <summary className="cursor-pointer font-semibold">
                      Category map ({String(cleaned.categories.length)} categories)
                    </summary>
                    <div className="mt-2 space-y-1.5">
                      {cleaned.categories.map((cat) => (
                        <div
                          key={cat.key}
                          className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-1.5"
                        >
                          <span>
                            <strong>{cat.rawCategory || '(Blank)'}</strong> (
                            {String(cat.productCount)})
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {cat.needsChoice && (
                              <>
                                <Button
                                  size="sm"
                                  onClick={() =>
                                    void updateCategoryOverride(cat.rawCategory, {
                                      kind: 'medicine',
                                    })
                                  }
                                >
                                  Medicine
                                </Button>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() =>
                                    void updateCategoryOverride(cat.rawCategory, { kind: 'other' })
                                  }
                                >
                                  Other
                                </Button>
                              </>
                            )}
                            <select
                              value={cat.kind ?? ''}
                              onChange={(e) => {
                                if (!e.target.value) return;
                                void updateCategoryOverride(cat.rawCategory, {
                                  kind: e.target.value as ProductKind,
                                  dosageForm: cat.dosageForm,
                                });
                              }}
                              className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                            >
                              <option value="">— Choose —</option>
                              {PRODUCT_KIND_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      ))}
                    </div>
                  </details>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Search products…"
                      className="w-48"
                    />
                    <select
                      value={productFilter}
                      onChange={(e) =>
                        setProductFilter(
                          e.target.value as 'all' | 'selected' | 'left_out' | 'existing',
                        )
                      }
                      className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs"
                    >
                      <option value="all">All</option>
                      <option value="selected">To bring</option>
                      <option value="left_out">Left out</option>
                      <option value="existing">Already in DawaTill</option>
                    </select>
                  </div>

                  {cleaned.summary.inactiveProducts > 0 && (
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        data-testid="move-in-include-inactive"
                        checked={reviewState.includeInactive}
                        onChange={(e) =>
                          setReviewState((prev) =>
                            prev
                              ? setIncludeInactiveProducts(cleaned, prev, e.target.checked)
                              : prev,
                          )
                        }
                      />
                      Bring inactive products too ({String(cleaned.summary.inactiveProducts)})
                    </label>
                  )}
                </div>

                <VirtualList
                  items={filteredProducts}
                  rowHeight={68}
                  emptyText="No products match this filter."
                  renderRow={(p) => {
                    const checked = Boolean(reviewState.selectedProducts[p.productId]);
                    const issues = evaluated.productIssues.get(p.productId) ?? [];
                    const price = effectiveProductSellPrice(p, reviewState);
                    const edit = reviewState.productEdits[p.productId];
                    return (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <label className="flex items-start gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              setReviewState((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      selectedProducts: {
                                        ...prev.selectedProducts,
                                        [p.productId]: e.target.checked,
                                      },
                                    }
                                  : prev,
                              )
                            }
                          />
                          <div>
                            <div className="font-medium">
                              {effectiveProductBrandName(p, reviewState)}
                              {p.genericName ? (
                                <span className="font-normal text-fg-2"> · {p.genericName}</span>
                              ) : null}
                            </div>
                            <div className="text-[11px] text-fg-2">
                              {p.rawCategory || 'Uncategorised'} · {p.sellingUnit} · Stock:{' '}
                              {String(p.totalStockQty)}
                              {p.shelf ? ` · Shelf ${p.shelf}` : ''}
                            </div>
                            {p.softNotes.length > 0 && (
                              <div className="text-[11px] text-slate-600">
                                {p.softNotes.map(describeProductSoftNote).join(' · ')}
                              </div>
                            )}
                            {issues.length > 0 && (
                              <div className="font-medium text-red-700">
                                {issues.map(describeProductIssue).join(' · ')}
                              </div>
                            )}
                          </div>
                        </label>

                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">
                            {price !== null ? `UGX ${price.toLocaleString('en-US')}` : 'No price'}
                          </span>
                          {p.alreadyInDawaTill && (
                            <label className="flex items-center gap-1 text-[11px]">
                              <input
                                type="checkbox"
                                checked={Boolean(edit?.updatePriceFromFile)}
                                onChange={(e) =>
                                  setReviewState((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          productEdits: {
                                            ...prev.productEdits,
                                            [p.productId]: {
                                              ...prev.productEdits[p.productId],
                                              updatePriceFromFile: e.target.checked,
                                            },
                                          },
                                        }
                                      : prev,
                                  )
                                }
                              />
                              Update price from file
                            </label>
                          )}
                        </div>
                      </div>
                    );
                  }}
                />
              </div>
            )}

            {/* STOCK TAB */}
            {tab === 'stock' && (
              <div className="space-y-3" data-testid="move-in-stock-panel">
                {cleaned.summary.negativeStockRows > 0 && (
                  <p className="rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-700">
                    Old system showed less than zero for{' '}
                    <strong>{String(cleaned.summary.negativeStockRows)}</strong> rows across{' '}
                    <strong>{String(cleaned.summary.negativeStockProducts)}</strong> products — not
                    brought in (listed in the Done report).
                  </p>
                )}
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search stock batches…"
                  className="w-56"
                />
                <VirtualList
                  items={filteredLots}
                  rowHeight={66}
                  emptyText="No positive stock batches in this file."
                  renderRow={(l) => {
                    const checked = Boolean(reviewState.selectedLots[l.lotKey]);
                    const issues = evaluated.lotIssues.get(l.lotKey) ?? [];
                    const exp = effectiveLotExpiry(l, reviewState);
                    return (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <label className="flex items-start gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              setReviewState((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      selectedLots: {
                                        ...prev.selectedLots,
                                        [l.lotKey]: e.target.checked,
                                      },
                                    }
                                  : prev,
                              )
                            }
                          />
                          <div>
                            <div className="font-medium">
                              {l.productName || '(Unlinked batch)'} · Batch {l.batchNo ?? 'Auto'}
                            </div>
                            <div className="text-[11px] text-fg-2">
                              Expiry: {exp ?? 'None'} · Qty: {String(l.quantity)} · Cost: UGX{' '}
                              {l.costPerBaseUnitUgx.toLocaleString('en-US')}
                              {l.shelf ? ` · Shelf ${l.shelf}` : ''}
                            </div>
                            {l.softNotes.length > 0 && (
                              <div className="text-[11px] text-slate-600">
                                {l.softNotes.map(describeLotSoftNote).join(' · ')}
                              </div>
                            )}
                            {issues.length > 0 && (
                              <div className="font-medium text-red-700">
                                {issues.map(describeLotIssue).join(' · ')}
                              </div>
                            )}
                          </div>
                        </label>
                      </div>
                    );
                  }}
                />
              </div>
            )}

            {/* SUPPLIERS TAB */}
            {tab === 'suppliers' && (
              <div className="space-y-3" data-testid="move-in-suppliers-panel">
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search suppliers…"
                  className="w-56"
                />
                <VirtualList
                  items={filteredSuppliers}
                  rowHeight={56}
                  emptyText="No suppliers in this file."
                  renderRow={(s) => (
                    <label className="flex items-center justify-between gap-2 text-xs">
                      <span className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={Boolean(reviewState.selectedSuppliers[s.supplierId])}
                          disabled={s.alreadyInDawaTill}
                          onChange={(e) =>
                            setReviewState((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    selectedSuppliers: {
                                      ...prev.selectedSuppliers,
                                      [s.supplierId]: e.target.checked,
                                    },
                                  }
                                : prev,
                            )
                          }
                        />
                        <span>
                          <strong>{s.name}</strong>
                          {s.phone ? ` · ${s.phone}` : ''}
                          {s.address ? ` · ${s.address}` : ''}
                        </span>
                      </span>
                      {s.alreadyInDawaTill && (
                        <span className="text-[11px] text-fg-2">Already in DawaTill</span>
                      )}
                    </label>
                  )}
                />
              </div>
            )}

            {/* Bottom PIN & Check/Import bar */}
            <form
              onSubmit={(e) => void onCheckAndImport(e)}
              className="flex flex-wrap items-end justify-between gap-3 border-t border-hairline pt-3"
            >
              <div className="space-y-1">
                {evaluated.isBlocked ? (
                  <p className="text-xs font-medium text-red-700" data-testid="move-in-blocked-msg">
                    Fix or untick the{' '}
                    {String(evaluated.productsNeedingAttention + evaluated.lotsNeedingAttention)}{' '}
                    items in Needs attention before importing.
                  </p>
                ) : (
                  <label className="block text-xs">
                    <span className="font-medium">Owner PIN to confirm</span>
                    <Input
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      data-testid="move-in-pin"
                      value={pin}
                      onChange={(e) => setPin(e.target.value)}
                      placeholder="Enter your PIN"
                      className="mt-1 w-40"
                    />
                  </label>
                )}
              </div>

              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => setStep('as_of')} disabled={busy}>
                  Back
                </Button>
                <Button
                  type="submit"
                  data-testid="move-in-start"
                  disabled={busy || evaluated.isBlocked || !pin.trim()}
                >
                  Check and import
                </Button>
              </div>
            </form>
          </div>
        )}

        {/* STEP 6: CHECK RUN */}
        {step === 'checking' && (
          <div className="space-y-2 py-8 text-center text-sm" data-testid="move-in-step-checking">
            <p className="font-semibold">Checking everything before saving…</p>
            <p className="text-xs text-fg-2">
              Testing the import against a throwaway copy of your data. Nothing is saved yet.
            </p>
          </div>
        )}

        {/* STEP 7: IMPORTING */}
        {step === 'importing' && (
          <div className="space-y-4 py-4 text-sm" data-testid="move-in-step-importing">
            <h4 className="font-semibold">
              {paused ? 'Import paused' : 'Bringing your data into DawaTill…'}
            </h4>
            <div className="h-3 w-full overflow-hidden rounded-full bg-slate-200">
              <div
                className="h-full bg-teal-600 transition-all"
                style={{
                  width:
                    importProgress && importProgress.total > 0
                      ? `${String(Math.min(100, Math.round((importProgress.completed / importProgress.total) * 100)))}%`
                      : '5%',
                }}
              />
            </div>
            <p className="text-xs text-fg-2">
              {importProgress
                ? `${String(importProgress.completed)} of ${String(importProgress.total)} records saved (${importProgress.currentStep.replace('_', ' ')})`
                : 'Starting…'}
            </p>

            {paused ? (
              <div className="space-y-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-900">
                <p>
                  Stopped cleanly after the current batch. Everything saved so far is valid. You can
                  continue now, or restore from your backup / use Start over if you want to undo.
                </p>
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => void executeLiveImport()}>
                    Continue
                  </Button>
                  <Button size="sm" variant="secondary" onClick={onClose}>
                    Close for now
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                data-testid="move-in-cancel"
                onClick={() => abortRef.current?.abort()}
              >
                Cancel
              </Button>
            )}
          </div>
        )}

        {/* STEP 8: DONE */}
        {step === 'done' && finalPlan && finalResult && (
          <MoveInDonePanel
            plan={finalPlan}
            result={finalResult}
            reportNote={reportNote}
            onSaveReport={() => void onSaveReport()}
            onTryAgain={() => void executeLiveImport()}
            onOpenProducts={onOpenProducts}
          />
        )}
      </div>
    </Modal>
  );
}

export function MoveInDonePanel({
  plan,
  result,
  reportNote,
  onSaveReport,
  onTryAgain,
  onOpenProducts,
}: {
  plan: MoveInPlan;
  result: MoveInRunResult;
  reportNote: string | null;
  onSaveReport: () => void;
  onTryAgain: () => void;
  onOpenProducts: () => void;
}) {
  const summary = computeMoveInWrittenSummary(plan, result);
  const unclassified = unclassifiedMovedInMedicines(plan, result);

  return (
    <div className="space-y-4 text-sm" data-testid="move-in-step-done">
      {summary.complete ? (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 space-y-1">
          <h4 className="font-semibold text-emerald-950">All done</h4>
          <p className="text-emerald-900">
            Brought in <strong>{String(summary.products)}</strong> products,{' '}
            <strong>{String(summary.openingCounts)}</strong> stock batches and{' '}
            <strong>{String(summary.suppliers)}</strong> suppliers ({String(summary.writtenOps)}{' '}
            records).
          </p>
          <p className="text-xs text-emerald-800">
            Other devices will receive this over the next few minutes.
          </p>
        </div>
      ) : (
        <div
          data-testid="move-in-partial-warning"
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2"
        >
          <h4 className="font-semibold text-amber-950">
            {summary.failedCount > 0
              ? `${String(summary.failedCount)} ${summary.failedCount === 1 ? 'item was' : 'items were'} not brought in`
              : 'Import did not finish'}
          </h4>
          <p className="text-amber-900">
            Saved <strong>{String(summary.products)}</strong> products,{' '}
            <strong>{String(summary.openingCounts)}</strong> stock batches and{' '}
            <strong>{String(summary.suppliers)}</strong> suppliers ({String(summary.writtenOps)}{' '}
            records).
          </p>
          {result.failed.length > 0 && (
            <ul
              data-testid="move-in-failed-list"
              className="max-h-48 list-disc space-y-1 overflow-y-auto pl-4 text-xs text-red-900"
            >
              {result.failed.map((f, idx) => (
                <li key={`${f.refKey}-${String(idx)}`}>
                  <strong>{f.label}</strong> ({f.step.replace('_', ' ')}): {f.message}
                </li>
              ))}
            </ul>
          )}
          <div className="pt-1">
            <Button data-testid="move-in-try-again" onClick={onTryAgain}>
              Try again
            </Button>
          </div>
        </div>
      )}

      {unclassified.length > 0 && (
        <div
          data-testid="move-in-unclassified"
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2"
        >
          <h4 className="font-semibold text-amber-950">
            {unclassified.length === 1
              ? '1 medicine has no medicine class yet'
              : `${String(unclassified.length)} medicines have no medicine class yet`}
          </h4>
          <p className="text-amber-900">
            The pharmacist-on-duty and buyer licence checks skip a medicine until it has a class.
            Set it in Products &amp; stock: open the product&rsquo;s menu, then Edit product.
          </p>
          <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto pl-4 text-xs text-amber-950">
            {unclassified.map((name, idx) => (
              <li key={`${name}-${String(idx)}`}>{name}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs space-y-1">
        <p className="font-semibold">Not imported in this version</p>
        <ul className="list-disc pl-4 space-y-0.5 text-fg-2">
          <li>Sales history, old receipts/invoices, purchases, expenses, bank and loans.</li>
          <li>Staff accounts and passwords (add staff in DawaTill with their own PINs).</li>
          <li>Old retail customer list (add patients in DawaTill with consent).</li>
          <li>
            Balances owed by wholesale customers or to suppliers (if your file had wholesale credit
            sales, the saved Excel report includes a &ldquo;Credit in the old system&rdquo; sheet
            for checking against your book).
          </li>
        </ul>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" data-testid="move-in-save-report" onClick={onSaveReport}>
          Save report (.xlsx)
        </Button>
        {reportNote && (
          <span className="text-xs text-emerald-800" data-testid="move-in-report-saved">
            {reportNote}
          </span>
        )}
      </div>

      <div className="rounded-xl border border-teal-200 bg-teal-50/50 p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-semibold">Next step</p>
          <p className="text-xs text-fg-2">
            Spot-check 20 of your fast movers on the shelf and fix any differences with a stock
            adjustment.
          </p>
        </div>
        <Button data-testid="move-in-spot-check" onClick={onOpenProducts}>
          Open Products &amp; stock
        </Button>
      </div>
    </div>
  );
}
