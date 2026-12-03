import {
  finishOpeningSection,
  generateUlid,
  listOpeningEntries,
  listOpeningSections,
  loadSettings,
  productCountState,
  hasExpiry,
  isNonMedicine,
  PRODUCT_KIND_LABELS,
  recordOpeningCount,
  replaceOpeningCount,
  toKampalaIsoDate,
  voidOpeningCount,
  type OpeningEntryRow,
  type OpeningSectionSummary,
  type ProductCountState,
} from '@dawa/core';
import {
  looksLikeConsumable,
  NDA_SOURCE_LABELS,
  ndaEntryDetail,
  ndaEntryLabel,
  searchNonDrug,
  type NdaEntry,
  type NonDrugItem,
} from '@dawa/core/reference';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { QuickAddPrefill } from '../components/QuickAddProductModal.js';
import { actorId } from '../auth/session.js';
import { getAppLedger } from '../db/client.js';
import { getPosCatalogue } from '../pos/catalogue-app.js';
import type { PosProductRecord } from '../pos/RetailPos.js';
import { PackPhotoButton, PackPhotoPanel } from '../packscan/PackPhoto.js';
import { usePackPhoto } from '../packscan/use-pack-photo.js';
import type { ProductCandidate, ProductSearchDeps } from '../packscan/pack-product.js';
import {
  handleGs1Key,
  mapGroupSeparatorSubstitute,
  readGroupSeparatorSubstitute,
} from '../pos/hid-scanner.js';
import { barcodeFromScan, packFieldsFromScan, type PackFields } from '../products/scan-code.js';
import { searchNda } from '../reference/nda-client.js';
import type { QuickAddSaved } from '../receiving/quick-add-prefill.js';
import { CameraScanButton } from '../ui/CameraScanner.js';
import { Banner, Button, GlassPanel, Input, Pill } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { OverflowMenu } from '../ui/Popover.js';
import { useToast } from '../ui/toast-context.js';
import {
  doubleCountWarning,
  expiryLabel,
  mergeSuggestions,
  parseOptionalUgx,
  parseQty,
  readExpiry,
  type Suggestion,
} from './opening-model.js';

/**
 * Count opening stock (P1): the way to put a pharmacy with no stock records on the system, shelf by
 * shelf, while it keeps selling. Every line is a ledger op written the moment it is added, so a
 * power cut loses nothing and the screen resumes from the ledger. A line can be corrected or taken
 * back until its section is finished.
 */

const PENDING_KEY = 'dawa.openingCount.pendingSection';

interface PendingSection {
  id: string;
  label: string;
}

function readPending(): PendingSection | null {
  try {
    const raw = window.localStorage.getItem(PENDING_KEY);
    return raw ? (JSON.parse(raw) as PendingSection) : null;
  } catch {
    return null;
  }
}

function writePending(p: PendingSection | null): void {
  try {
    if (p) window.localStorage.setItem(PENDING_KEY, JSON.stringify(p));
    else window.localStorage.removeItem(PENDING_KEY);
  } catch {
    // A convenience only: the ledger is what resumes the count.
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface FormState {
  productId: string;
  unitLevel: string;
  qty: string;
  expiry: string;
  /** A non-medicine with no expiry date on it (a cannula, gloves). Medicines always need one. */
  noExpiry: boolean;
  batch: string;
  cost: string;
  /** The batch / expiry was filled from the GS1 code on the pack (until the person edits it). */
  batchFromPack?: boolean;
  expiryFromPack?: boolean;
  /** Typed in by tapping Use on a photo reading: still to be checked against the pack. */
  batchFromPhoto?: boolean;
  expiryFromPhoto?: boolean;
}

export function OpeningCountView({
  catalogVersion,
  onNewProduct,
  onCatalogMutated,
  onClose,
}: {
  catalogVersion: number;
  onNewProduct: (prefill?: QuickAddPrefill, onSaved?: (saved: QuickAddSaved) => void) => void;
  /** Stock changed: the till and the alerts read it again. */
  onCatalogMutated: () => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const catalogue = getPosCatalogue();
  const { productsById, barcodeToProductId } = useSyncExternalStore(
    catalogue.subscribe,
    catalogue.snapshot,
  );
  const [version, setVersion] = useState(0);
  const [sections, setSections] = useState<OpeningSectionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingSection | null>(() => readPending());
  const [labelInput, setLabelInput] = useState('');
  const [entries, setEntries] = useState<OpeningEntryRow[]>([]);
  const [autoBatchAllowed, setAutoBatchAllowed] = useState(true);
  const [ndaNumbers, setNdaNumbers] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [highlight, setHighlight] = useState(0);
  const [form, setForm] = useState<FormState | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [countedAt, setCountedAt] = useState<string>('');
  const [state, setState] = useState<ProductCountState | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const qtyRef = useRef<HTMLInputElement>(null);
  /** Batch / expiry read from the last GS1 scan, waiting for the product to be opened. */
  const packRef = useRef<PackFields | null>(null);
  /** A camera scan arrives as the product code only: keep its batch / expiry by that code. */
  const cameraPackRef = useRef<{ code: string; fields: PackFields } | null>(null);
  const today = toKampalaIsoDate(Date.now());
  // NDA entries a photo suggestion can open, by registration number.
  const photoNdaRef = useRef(new Map<string, NdaEntry>());
  const photoDeps = useMemo<ProductSearchDeps>(
    () => ({
      searchCatalogue: async (q, n) => {
        const hits = await catalogue.search(q, n).catch(() => []);
        const out: ProductCandidate[] = [];
        for (const h of hits) {
          const p = catalogue.snapshot().productsById.get(h.productId);
          if (p)
            out.push({
              kind: 'product',
              id: p.id,
              brand: p.brandName,
              generic: '',
              strengthText: p.strengthValue ? `${p.strengthValue} ${p.strengthUnit}`.trim() : '',
            });
        }
        return out;
      },
      searchNda: async (q, n) => {
        const entries = await searchNda(q, n).catch(() => [] as NdaEntry[]);
        return entries.map((e) => {
          photoNdaRef.current.set(e.nda, e);
          return {
            kind: 'nda' as const,
            id: e.nda,
            brand: e.brand,
            generic: e.generic,
            strengthText: e.strengthText,
          };
        });
      },
    }),
    [catalogue],
  );
  const photo = usePackPhoto(photoDeps);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  // The catalogue (search index and products) is shared with the till.
  useEffect(() => {
    void catalogue.ensureCurrent(catalogVersion).catch(() => undefined);
  }, [catalogue, catalogVersion]);

  // Sections and the settings come from the ledger: a restart finds the count where it was left.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const { db } = await getAppLedger();
        const [list, settings, known] = await Promise.all([
          listOpeningSections(db),
          loadSettings(db),
          db
            .selectFrom('products')
            .select('nda_reg_no')
            .where('nda_reg_no', 'is not', null)
            .execute(),
        ]);
        if (!alive) return;
        setSections(list);
        setAutoBatchAllowed(settings.receiving.autoBatchId);
        setNdaNumbers(
          new Set(known.map((k) => k.nda_reg_no).filter((n): n is string => n !== null)),
        );
        setActiveId((cur) => {
          if (cur && (list.some((s) => s.id === cur && !s.finishedAt) || pending?.id === cur))
            return cur;
          const open = list.filter((s) => !s.finishedAt);
          if (open.length === 1 && !pending) return open[0]?.id ?? null;
          if (pending && open.length === 0) return pending.id;
          return null;
        });
      } catch (err) {
        if (alive) setError(errText(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [version, catalogVersion, pending]);

  useEffect(() => {
    if (!activeId) {
      setEntries([]);
      return;
    }
    let alive = true;
    void getAppLedger().then(async ({ db }) => {
      const rows = await listOpeningEntries(db, activeId);
      if (alive) setEntries(rows);
    });
    return () => {
      alive = false;
    };
  }, [activeId, version]);

  const active = useMemo(() => {
    if (!activeId) return null;
    const known = sections.find((s) => s.id === activeId);
    if (known) return known;
    if (pending?.id === activeId) {
      return {
        id: pending.id,
        label: pending.label || null,
        startedAt: '',
        finishedAt: null,
        lines: 0,
        products: 0,
      };
    }
    return null;
  }, [activeId, sections, pending]);

  // ---- search ------------------------------------------------------------------------------
  useEffect(() => {
    let alive = true;
    const q = query.trim();
    if (q.length < 2) {
      setSuggestions([]);
      return;
    }
    const id = window.setTimeout(() => {
      void (async () => {
        const code = barcodeFromScan(q);
        const byCode = barcodeToProductId.get(code);
        const hits = await catalogue.search(q, 8).catch(() => []);
        const cat = hits
          .map((h) => productsById.get(h.productId))
          .filter((p): p is PosProductRecord => p !== undefined)
          .map((p) => ({
            productId: p.id,
            brandName: p.brandName,
            strengthLabel: p.strengthValue ? `${p.strengthValue} ${p.strengthUnit}`.trim() : '',
          }));
        if (byCode && !cat.some((c) => c.productId === byCode)) {
          const p = productsById.get(byCode);
          if (p)
            cat.unshift({
              productId: p.id,
              brandName: p.brandName,
              strengthLabel: p.strengthValue ? `${p.strengthValue} ${p.strengthUnit}`.trim() : '',
            });
        }
        // A line that is plainly a consumable is never offered a drug (the invoice reader's rule).
        const consumable = looksLikeConsumable(q);
        const nda = consumable ? [] : await searchNda(q, 8).catch(() => [] as NdaEntry[]);
        const common = searchNonDrug(q, 4).map((h) => h.item);
        if (alive) {
          setSuggestions(mergeSuggestions(cat, nda, { ndaNumbers }, 8, common));
          setHighlight(0);
        }
      })();
    }, 70);
    return () => {
      alive = false;
      window.clearTimeout(id);
    };
  }, [query, catalogue, productsById, barcodeToProductId, ndaNumbers]);

  const product = form ? productsById.get(form.productId) : undefined;

  const startForProduct = useCallback(
    async (productId: string) => {
      // The newest catalogue, not this render's copy: a product just created is only in the newer one.
      const p = catalogue.snapshot().productsById.get(productId);
      if (!p) return;
      const top = [...p.units].sort((a, b) => b.baseQty - a.baseQty)[0];
      const pack = packRef.current;
      packRef.current = null;
      setForm({
        productId,
        unitLevel: top?.level ?? p.units[0]?.level ?? '',
        qty: '',
        expiry: pack?.expiryField ?? '',
        noExpiry: false,
        batch: pack?.batchNo ?? '',
        cost: '',
        ...(pack?.expiryField ? { expiryFromPack: true } : {}),
        ...(pack?.batchNo ? { batchFromPack: true } : {}),
      });
      setEditingId(null);
      setCountedAt(new Date().toISOString());
      setQuery('');
      setSuggestions([]);
      setError(null);
      const { db } = await getAppLedger();
      setState(await productCountState(db, productId));
      window.setTimeout(() => qtyRef.current?.focus(), 0);
    },
    [catalogue],
  );

  const createFromNda = useCallback(
    (entry: NdaEntry | null, brand = '', barcode = '', item: NonDrugItem | null = null) => {
      const prefill: QuickAddPrefill = {};
      if (entry) prefill.nda = entry;
      else if (item) prefill.nonDrug = item;
      else if (brand) prefill.brandName = brand;
      if (barcode) prefill.barcode = barcode;
      onNewProduct(prefill, (saved) => {
        void catalogue
          .ensureCurrent(catalogVersion + 1)
          .finally(() => void startForProduct(saved.productId));
      });
    },
    [onNewProduct, catalogue, catalogVersion, startForProduct],
  );

  /** Remember the batch / expiry a GS1 scan in the box carries, for the product about to open. */
  function capturePack() {
    const q = query.trim();
    const fields = packFieldsFromScan(q);
    const cam = cameraPackRef.current;
    packRef.current = fields ?? (cam && cam.code === q ? cam.fields : null);
    cameraPackRef.current = null; // a camera scan counts once; a later plain scan must not reuse it
  }

  function pick(s: Suggestion | undefined) {
    if (!s) return;
    capturePack();
    if (s.kind === 'product') void startForProduct(s.productId);
    else if (s.kind === 'nda') createFromNda(s.entry);
    else createFromNda(null, '', '', s.item);
  }

  /** Enter in the search box: a scan or a typed code goes straight to its product. */
  function onSearchEnter() {
    const q = query.trim();
    if (!q) return;
    capturePack();
    const code = barcodeFromScan(q);
    const byCode = barcodeToProductId.get(code);
    if (byCode) {
      void startForProduct(byCode);
      return;
    }
    if (/^\d{8,14}$/.test(code)) {
      setError(`No product has the barcode ${code}. Create it, and the barcode is kept.`);
      createFromNda(null, '', code);
      return;
    }
    pick(suggestions[highlight]);
  }

  /** Tap on a product the photo suggests: open it (the shop's own) or start it from the register. */
  function pickFromPhoto(sug: { kind: 'product' | 'nda'; id: string }) {
    if (sug.kind === 'product') {
      void startForProduct(sug.id);
      return;
    }
    const entry = photoNdaRef.current.get(sug.id);
    if (entry) createFromNda(entry);
  }

  // The photo belongs to one item: it is let go when that item's form closes or another item's form
  // takes its place (Edit on a counted line). Opening the first form from the search box keeps it:
  // a photo taken before the item was picked is meant for that item.
  const formKey = form ? `${form.productId}|${editingId ?? ''}` : null;
  const prevFormKey = useRef<string | null>(null);
  useEffect(() => {
    if (prevFormKey.current !== null && formKey !== prevFormKey.current) photo.clear();
    prevFormKey.current = formKey;
  }, [formKey, photo]);

  // ---- sections ----------------------------------------------------------------------------
  function startSection() {
    const p = { id: `sec-${generateUlid()}`, label: labelInput.trim() };
    writePending(p);
    setPending(p);
    setActiveId(p.id);
    setLabelInput('');
    window.setTimeout(() => searchRef.current?.focus(), 0);
  }

  async function finishSection() {
    if (!active || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { bus, deviceId } = await getAppLedger();
      await finishOpeningSection(bus, active.id, {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorId(),
      });
      toast(
        `Finished ${active.label ?? 'section'}: ${String(active.lines)} line${active.lines === 1 ? '' : 's'}`,
        'stock',
      );
      if (pending?.id === active.id) {
        writePending(null);
        setPending(null);
      }
      setActiveId(null);
      setForm(null);
      refresh();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  // ---- saving a line -----------------------------------------------------------------------
  const unit = product?.units.find((u) => u.level === form?.unitLevel);
  const nonMedicine = isNonMedicine(product?.kind);
  const expiry = form ? readExpiry(form.expiry, today, nonMedicine && form.noExpiry) : null;

  async function save(addAnother = true) {
    if (!form || !active || !product || busy) return;
    const qty = parseQty(form.qty);
    if (qty === null) return setError('Quantity must be a whole number above zero.');
    if (!expiry || !expiry.iso) return setError(expiry?.problem ?? 'Expiry is required.');
    const cost = parseOptionalUgx(form.cost);
    if (cost === 'bad') return setError('Cost must be a whole UGX amount, or left empty.');
    if (!form.batch.trim() && !autoBatchAllowed) {
      return setError(
        'Type the batch number from the pack. Automatic batch ids are switched off (Settings, Receiving).',
      );
    }
    setBusy(true);
    setError(null);
    try {
      const { bus, db, deviceId } = await getAppLedger();
      const ctx = { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() };
      const input = {
        sectionId: active.id,
        sectionLabel: active.label,
        productId: form.productId,
        unitLevel: form.unitLevel,
        unitQty: qty,
        expiryDate: expiry.iso,
        batchNo: form.batch.trim() || null,
        costPerUnitUgx: cost,
        countedAtIso: countedAt || new Date().toISOString(),
      };
      const result = editingId
        ? await replaceOpeningCount(bus, db, editingId, input, ctx)
        : await recordOpeningCount(bus, db, input, ctx);
      if (pending?.id === active.id) {
        writePending(null);
        setPending(null);
        setActiveId(active.id);
      }
      await catalogue.refreshProducts([form.productId]).catch(() => undefined);
      onCatalogMutated();
      toast(
        `${product.brandName}: ${String(qty)} ${unit?.name ?? form.unitLevel}${result.batchAuto ? ` (automatic batch ${result.batchNo})` : ''}`,
        'stock',
      );
      setForm(null);
      setEditingId(null);
      setState(null);
      refresh();
      if (addAnother) window.setTimeout(() => searchRef.current?.focus(), 0);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeLine(entry: OpeningEntryRow) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { bus, deviceId } = await getAppLedger();
      await voidOpeningCount(bus, entry.id, 'Deleted from the count', {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorId(),
      });
      await catalogue.refreshProducts([entry.productId]).catch(() => undefined);
      onCatalogMutated();
      refresh();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  async function editLine(entry: OpeningEntryRow) {
    await startForProduct(entry.productId);
    setEditingId(entry.id);
    setCountedAt(new Date().toISOString());
    setForm({
      productId: entry.productId,
      unitLevel: entry.unitLevel,
      qty: String(entry.unitQty),
      expiry: hasExpiry(entry.expiryDate) ? expiryLabel(entry.expiryDate) : '',
      noExpiry: !hasExpiry(entry.expiryDate),
      batch: entry.batchAuto ? '' : entry.batchNo,
      cost:
        entry.costPerBaseUnitUgx > 0
          ? String(
              entry.costPerBaseUnitUgx *
                (productsById.get(entry.productId)?.units.find((u) => u.level === entry.unitLevel)
                  ?.baseQty ?? 1),
            )
          : '',
    });
  }

  const openSections = sections.filter((s) => !s.finishedAt);
  const doneSections = sections.filter((s) => s.finishedAt);
  const warning = state && form ? doubleCountWarning(state, editingId) : null;
  const totalLines = sections.reduce((n, s) => n + s.lines, 0);

  return (
    <div className="space-y-5" data-area="stock" data-testid="opening-count">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold">Count opening stock</h2>
          <p className="text-sm text-fg-3">
            Shelf by shelf, while you keep selling. {String(totalLines)} line
            {totalLines === 1 ? '' : 's'} counted so far.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {active && (
            <Button
              variant="primary"
              data-testid="oc-finish-section"
              disabled={busy || entries.length === 0}
              onClick={() => void finishSection()}
            >
              <Icon name="check" size={16} />
              Finish section
            </Button>
          )}
          <Button variant="ghost" data-testid="oc-close" onClick={onClose}>
            Back to products
          </Button>
        </div>
      </div>

      {error && (
        <Banner tone="expired" role="alert" data-testid="oc-error">
          {error}
        </Banner>
      )}

      {!active && (
        <GlassPanel area="stock" className="space-y-4 p-4" data-testid="oc-sections">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[14rem] flex-1">
              <label htmlFor="oc-label" className="ds-field-label">
                Shelf or section (optional)
              </label>
              <Input
                id="oc-label"
                data-testid="oc-label"
                value={labelInput}
                placeholder="e.g. Shelf A, Fridge, Back store"
                onChange={(e) => setLabelInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') startSection();
                }}
              />
            </div>
            <Button variant="primary" data-testid="oc-start" onClick={startSection}>
              <Icon name="plus" size={16} />
              Start counting
            </Button>
          </div>
          {openSections.length > 0 && (
            <div>
              <p className="ds-field-label">Not finished yet</p>
              <ul className="divide-y divide-hairline text-sm">
                {openSections.map((s) => (
                  <li key={s.id} className="flex items-center justify-between py-2">
                    <span>
                      {s.label ?? 'Unnamed section'}{' '}
                      <span className="text-fg-3">· {String(s.lines)} lines</span>
                    </span>
                    <Button
                      size="sm"
                      data-testid={`oc-resume-${s.id}`}
                      onClick={() => setActiveId(s.id)}
                    >
                      Resume
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {doneSections.length > 0 && (
            <details>
              <summary className="cursor-pointer text-sm text-fg-2">
                Finished sections ({String(doneSections.length)})
              </summary>
              <ul className="mt-2 divide-y divide-hairline text-sm" data-testid="oc-finished-list">
                {doneSections.map((s) => (
                  <li key={s.id} className="flex items-center justify-between py-2">
                    <span>{s.label ?? 'Unnamed section'}</span>
                    <span className="text-fg-3">
                      {String(s.lines)} lines · {String(s.products)} products
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </GlassPanel>
      )}

      {active && (
        <>
          <GlassPanel area="stock" className="space-y-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone="stock" dot data-testid="oc-active-section">
                {active.label ?? 'Unnamed section'}
              </Pill>
              <span className="text-sm text-fg-3">
                {String(entries.length)} line{entries.length === 1 ? '' : 's'}
              </span>
              <span className="flex-1" />
              <OverflowMenu
                testId="oc-more"
                entries={[
                  {
                    label: 'Switch to another section',
                    testId: 'oc-switch-section',
                    onSelect: () => {
                      setActiveId(null);
                      setForm(null);
                    },
                  },
                ]}
              />
            </div>

            {!form && (
              <div className="relative">
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-[14rem] flex-1">
                    <Input
                      large
                      icon="scan"
                      ref={searchRef}
                      type="search"
                      autoFocus
                      autoComplete="off"
                      data-testid="oc-search"
                      aria-label="Find the item"
                      placeholder="Scan a barcode, or type a brand or generic name"
                      value={query}
                      onChange={(e) => {
                        if (cameraPackRef.current && e.target.value !== cameraPackRef.current.code)
                          cameraPackRef.current = null;
                        setQuery(
                          mapGroupSeparatorSubstitute(
                            e.target.value,
                            readGroupSeparatorSubstitute(),
                          ),
                        );
                      }}
                      onKeyDown={(e) => {
                        // FNC1 from a USB scanner (Ctrl+]) is not typed by the browser: add it.
                        if (handleGs1Key(e, (c) => setQuery((v) => v + c))) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          onSearchEnter();
                        } else if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          setHighlight((h) => Math.min(suggestions.length - 1, h + 1));
                        } else if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          setHighlight((h) => Math.max(0, h - 1));
                        }
                      }}
                    />
                  </div>
                  <PackPhotoButton
                    testId="oc-photo"
                    busy={photo.busy}
                    label="Photo of the pack"
                    onFile={(f) => void photo.read(f)}
                  />
                  <CameraScanButton
                    size="lg"
                    onDetected={(text) => {
                      const code = barcodeFromScan(text);
                      const fields = packFieldsFromScan(text);
                      cameraPackRef.current = fields ? { code, fields } : null;
                      setQuery(code);
                    }}
                  />
                </div>
                {suggestions.length > 0 && (
                  <ul
                    role="listbox"
                    data-testid="oc-suggestions"
                    className="mt-2 divide-y divide-hairline rounded-lg border border-hairline text-sm"
                  >
                    {suggestions.map((s, i) => (
                      <li
                        key={
                          s.kind === 'product'
                            ? s.productId
                            : s.kind === 'nda'
                              ? s.entry.nda
                              : s.item.id
                        }
                        role="option"
                        aria-selected={i === highlight}
                        data-testid={
                          s.kind === 'product'
                            ? 'oc-suggestion-product'
                            : s.kind === 'nda'
                              ? 'oc-suggestion-nda'
                              : 'oc-suggestion-nondrug'
                        }
                        onMouseEnter={() => setHighlight(i)}
                        onMouseDown={(ev) => {
                          ev.preventDefault();
                          pick(s);
                        }}
                        className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-2 ${i === highlight ? 'bg-glass-1' : ''}`}
                      >
                        {s.kind === 'product' ? (
                          <>
                            <span>
                              <span className="font-semibold text-fg-1">{s.brandName}</span>
                              {s.strengthLabel && (
                                <span className="ml-2 text-fg-2">{s.strengthLabel}</span>
                              )}
                            </span>
                            <Pill tone="brand">In catalogue</Pill>
                          </>
                        ) : s.kind === 'nda' ? (
                          <>
                            <span>
                              <span className="font-semibold text-fg-1">
                                {ndaEntryLabel(s.entry)}
                              </span>
                              <span className="block text-xs text-fg-3">
                                {ndaEntryDetail(s.entry)} · {s.entry.nda}
                              </span>
                              {!s.entry.inCurrentRegister && (
                                <span
                                  data-testid="nda-not-current"
                                  className="block text-xs text-amber-800"
                                >
                                  Not in the current NDA register. You may still hold stock of it.
                                </span>
                              )}
                            </span>
                            <Pill tone="neutral">New · {NDA_SOURCE_LABELS[s.entry.source]}</Pill>
                          </>
                        ) : (
                          <>
                            <span>
                              <span className="font-semibold text-fg-1">{s.item.name}</span>
                              <span className="block text-xs text-fg-3">
                                {PRODUCT_KIND_LABELS[s.item.kind]}
                              </span>
                            </span>
                            <Pill tone="neutral">New · common non-drug item</Pill>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {query.trim().length >= 2 && suggestions.length === 0 && (
                  <div className="mt-2 text-sm text-fg-3">
                    Nothing matches “{query.trim()}”.{' '}
                    <Button
                      size="sm"
                      data-testid="oc-create-typed"
                      onClick={() => createFromNda(null, query.trim())}
                    >
                      Create “{query.trim()}”
                    </Button>
                  </div>
                )}
                <PackPhotoPanel photo={photo} testId="oc-photo" onPickProduct={pickFromPhoto} />
              </div>
            )}

            {form && product && (
              <form
                data-testid="oc-form"
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void save(true);
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-lg font-bold text-fg-1">{product.brandName}</span>
                    {product.strengthValue && (
                      <span className="ml-2 text-fg-2">
                        {`${product.strengthValue} ${product.strengthUnit}`.trim()}
                      </span>
                    )}
                    <span className="ml-2 text-xs text-fg-3">{product.dosageForm}</span>
                    {editingId && (
                      <Pill tone="low" className="ml-2">
                        Editing a line
                      </Pill>
                    )}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setForm(null);
                      setEditingId(null);
                      window.setTimeout(() => searchRef.current?.focus(), 0);
                    }}
                  >
                    Pick another item
                  </Button>
                </div>
                {warning && (
                  <Banner tone="low" data-testid="oc-double-warning">
                    {warning}
                  </Banner>
                )}
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div>
                    <label htmlFor="oc-qty" className="ds-field-label">
                      Quantity *
                    </label>
                    <Input
                      id="oc-qty"
                      ref={qtyRef}
                      data-testid="oc-qty"
                      inputMode="numeric"
                      value={form.qty}
                      onChange={(e) => setForm({ ...form, qty: e.target.value })}
                    />
                  </div>
                  <div>
                    <label htmlFor="oc-unit" className="ds-field-label">
                      Counted in
                    </label>
                    <select
                      id="oc-unit"
                      data-testid="oc-unit"
                      value={form.unitLevel}
                      onChange={(e) => setForm({ ...form, unitLevel: e.target.value })}
                      className="ds-input"
                    >
                      {product.units.map((u) => (
                        <option key={u.level} value={u.level}>
                          {u.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="oc-expiry" className="ds-field-label">
                      Expiry (MM/YYYY) {nonMedicine ? '' : '*'}
                    </label>
                    <Input
                      id="oc-expiry"
                      data-testid="oc-expiry"
                      placeholder={form.noExpiry ? 'No expiry' : '06/2028'}
                      disabled={form.noExpiry}
                      value={form.noExpiry ? '' : form.expiry}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          expiry: e.target.value,
                          expiryFromPack: false,
                          expiryFromPhoto: false,
                        })
                      }
                    />
                    {form.expiryFromPack && (
                      <div
                        data-testid="oc-expiry-from-pack"
                        className="mt-1 text-[11px] text-fg-3"
                        title="Read from the 2D code on the pack. Check it against the printing; you can change it."
                      >
                        from the pack code
                      </div>
                    )}
                    {form.expiryFromPhoto && (
                      <div
                        data-testid="oc-expiry-from-photo"
                        className="mt-1 text-[11px] text-amber-800"
                        title="Read from a photo of the pack. Check it against the printing; you can change it."
                      >
                        from the photo: check it
                      </div>
                    )}
                    {nonMedicine && (
                      <label className="mt-1 flex items-center gap-1 text-xs text-fg-3">
                        <input
                          type="checkbox"
                          data-testid="oc-no-expiry"
                          checked={form.noExpiry}
                          onChange={(e) => setForm({ ...form, noExpiry: e.target.checked })}
                        />
                        No expiry on it
                      </label>
                    )}
                  </div>
                  <div>
                    <label htmlFor="oc-batch" className="ds-field-label">
                      Batch (optional)
                    </label>
                    <Input
                      id="oc-batch"
                      data-testid="oc-batch"
                      placeholder={autoBatchAllowed ? 'None on pack: automatic' : 'From the pack'}
                      value={form.batch}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          batch: e.target.value,
                          batchFromPack: false,
                          batchFromPhoto: false,
                        })
                      }
                    />
                    {form.batchFromPack && (
                      <div
                        data-testid="oc-batch-from-pack"
                        className="mt-1 text-[11px] text-fg-3"
                        title="Read from the 2D code on the pack. Check it against the printing; you can change it."
                      >
                        from the pack code
                      </div>
                    )}
                    {form.batchFromPhoto && (
                      <div
                        data-testid="oc-batch-from-photo"
                        className="mt-1 text-[11px] text-amber-800"
                        title="Read from a photo of the pack. Check it against the printing; you can change it."
                      >
                        from the photo: check it
                      </div>
                    )}
                  </div>
                </div>
                <div>
                  <PackPhotoButton
                    testId="oc-photo"
                    busy={photo.busy}
                    onFile={(f) => void photo.read(f)}
                  />
                  <PackPhotoPanel
                    photo={photo}
                    testId="oc-photo"
                    onUseBatch={(v) =>
                      setForm((f) =>
                        f ? { ...f, batch: v, batchFromPack: false, batchFromPhoto: true } : f,
                      )
                    }
                    onUseExpiry={(label) =>
                      setForm((f) =>
                        f
                          ? {
                              ...f,
                              expiry: label,
                              noExpiry: false,
                              expiryFromPack: false,
                              expiryFromPhoto: true,
                            }
                          : f,
                      )
                    }
                  />
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div>
                    <label htmlFor="oc-cost" className="ds-field-label">
                      Cost per {unit?.name ?? 'unit'} (UGX, optional)
                    </label>
                    <Input
                      id="oc-cost"
                      data-testid="oc-cost"
                      inputMode="numeric"
                      value={form.cost}
                      onChange={(e) => setForm({ ...form, cost: e.target.value })}
                    />
                  </div>
                  <div className="col-span-2 flex items-end gap-2 text-xs text-fg-3 sm:col-span-3">
                    {expiry?.expired && (
                      <span
                        data-testid="oc-expired-note"
                        className="text-[color:var(--ds-expired,#b91c1c)]"
                      >
                        This date has passed: the stock is counted but blocked from sale. Write it
                        off from Stock adjust.
                      </span>
                    )}
                    {!form.batch.trim() && autoBatchAllowed && !expiry?.expired && (
                      <span>
                        No batch typed: the app makes an automatic batch id and flags it. A recall
                        cannot find it by number.
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <Button type="submit" variant="primary" data-testid="oc-save" disabled={busy}>
                    {editingId ? 'Save correction' : 'Add to section'} (Enter)
                  </Button>
                </div>
              </form>
            )}
          </GlassPanel>

          <GlassPanel area="stock" className="p-4">
            <h3 className="mb-2 text-sm font-semibold text-fg-2">This section</h3>
            {entries.length === 0 ? (
              <p className="text-sm text-fg-3" data-testid="oc-empty">
                Nothing counted here yet. Scan or search for the first item.
              </p>
            ) : (
              <ul className="divide-y divide-hairline text-sm" data-testid="oc-lines">
                {entries.map((e) => (
                  <li
                    key={e.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                    data-testid="oc-line"
                  >
                    <div className="min-w-0">
                      <span className="font-semibold text-fg-1">{e.brandName}</span>
                      {e.strength && <span className="ml-2 text-fg-2">{e.strength}</span>}
                      <div className="text-xs text-fg-3">
                        {String(e.unitQty)} {e.unitLevel} · exp {expiryLabel(e.expiryDate)} · batch{' '}
                        {e.batchNo}
                        {e.batchAuto && (
                          <span
                            title="Made up by the app because there was no batch number. A recall cannot find it by number."
                            className="ml-1 rounded bg-amber-100 px-1 text-amber-900"
                            data-testid="oc-auto-badge"
                          >
                            auto
                          </span>
                        )}
                        {e.absorbedBase > 0 &&
                          ` · ${String(e.absorbedBase)} already sold before the count`}
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        data-testid="oc-edit"
                        disabled={busy}
                        onClick={() => void editLine(e)}
                      >
                        Edit
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        data-testid="oc-delete"
                        disabled={busy}
                        onClick={() => void removeLine(e)}
                      >
                        Delete
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </GlassPanel>
        </>
      )}
    </div>
  );
}
