import { CountWifi } from './CountWifi.js';
import {
  importPhoneCount,
  isPhoneCountImported,
  listExistingCountLines,
  loadSettings,
  parseCountFile,
  REVIEW_FLAG_TEXT,
  reviewCountFile,
  toKampalaIsoDate,
  type CountFile,
  type ExistingCountLine,
  type ReviewFlag,
  type ReviewProduct,
  type ReviewRow,
} from '@dawa/core';
import type { NdaEntry } from '@dawa/core/reference';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { QuickAddPrefill } from '../components/QuickAddProductModal.js';
import { actorId } from '../auth/session.js';
import { getAppLedger } from '../db/client.js';
import { getPosCatalogue } from '../pos/catalogue-app.js';
import { searchNda } from '../reference/nda-client.js';
import type { QuickAddSaved } from '../receiving/quick-add-prefill.js';
import { Banner, Button, GlassPanel, Pill } from '../ui/components.js';
import { expiryLabel } from './opening-model.js';

/**
 * "Import a phone count" (P1d): shows every line of a phone's count file for the owner to review.
 * Nothing is written until the owner presses Import. Accepted lines become ordinary opening stock
 * counts (with the phone's counting time and the counter's name); a file can be imported once.
 */

const WARN: ReadonlyArray<ReviewFlag> = ['expired', 'also_counted', 'future_time', 'past_time'];

export function PhoneCountImport({
  catalogVersion,
  storeVersion,
  onNewProduct,
  onCatalogMutated,
  onClose,
}: {
  /** Moves with every catalogue change, here or on another device. */
  catalogVersion: number;
  /** The version the shared Sell catalogue store is asked for (local edits only, as Sell's). */
  storeVersion: number;
  onNewProduct: (prefill?: QuickAddPrefill, onSaved?: (saved: QuickAddSaved) => void) => void;
  onCatalogMutated: () => void;
  onClose: () => void;
}) {
  const catalogue = getPosCatalogue();
  const { productsById, barcodeToProductId } = useSyncExternalStore(
    catalogue.subscribe,
    catalogue.snapshot,
  );
  const [file, setFile] = useState<CountFile | null>(null);
  const [existing, setExisting] = useState<ExistingCountLine[]>([]);
  const [autoBatchAllowed, setAutoBatchAllowed] = useState(true);
  /** Products a line points at that the till no longer lists (switched off or removed). */
  const [offProducts, setOffProducts] = useState<ReadonlyMap<string, ReviewProduct>>(new Map());
  const [forced, setForced] = useState<ReadonlyMap<string, string>>(new Map());
  const [unitFor, setUnitFor] = useState<ReadonlyMap<number, string>>(new Map());
  const [accepted, setAccepted] = useState<ReadonlySet<number>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{
    imported: number;
    alreadyThere: number;
    failed: Array<{ index: number; message: string }>;
    finished: boolean;
    nothingNew?: boolean;
  } | null>(null);
  const inited = useRef<Set<string>>(new Set());

  useEffect(() => {
    // No cart is open on this screen: a full load owed for another device's catalogue edit is made
    // as soon as one arrives (`catalogVersion` moves with every remote change), so a product added
    // or changed elsewhere is found here while the screen stays open (review of #185).
    catalogue.applyRemoteEdit();
    void catalogue.ensureCurrent(storeVersion).catch(() => undefined);
  }, [catalogue, catalogVersion, storeVersion]);

  const reviewProducts = useMemo(() => {
    const m = new Map<string, ReviewProduct>();
    for (const [id, p] of offProducts) m.set(id, p);
    for (const [id, p] of productsById) {
      m.set(id, { id, name: p.brandName, active: true, units: p.units });
    }
    return m;
  }, [productsById, offProducts]);

  const rows: ReviewRow[] = useMemo(
    () =>
      file
        ? reviewCountFile(file, {
            products: reviewProducts,
            barcodeToProductId,
            existing,
            nowMs: Date.now(),
            todayIso: toKampalaIsoDate(Date.now()),
            forcedProductByLine: forced,
            autoBatchAllowed,
          })
        : [],
    [file, reviewProducts, barcodeToProductId, existing, forced, autoBatchAllowed],
  );

  // Rows start ticked when the review says they are ready; a row changed by hand is re-decided once.
  useEffect(() => {
    if (!file) return;
    setAccepted((prev) => {
      const next = new Set(prev);
      for (const r of rows) {
        const key = `${r.line.lineId}|${r.productId ?? ''}`;
        if (inited.current.has(key)) continue;
        inited.current.add(key);
        if (r.defaultAccept) next.add(r.index);
        else next.delete(r.index);
      }
      return next;
    });
  }, [rows, file]);

  const revision = useRef(0);
  async function openFile(f: File | null, visible = () => true) {
    if (!f) return;
    const token = ++revision.current;
    const active = () => visible() && token === revision.current;
    setError(null);
    setResult(null);
    setFile(null);
    try {
      const parsed = await parseCountFile(await f.text());
      if (!active()) return;
      if (!parsed.ok) return setError(parsed.error);
      const { db } = await getAppLedger();
      if (await isPhoneCountImported(db, parsed.value.contentHash)) {
        if (!active()) return;
        return setError(
          'This phone count was already imported. A file can be imported only once. If the phone counted more since, ask it to send the count again: lines already imported are recognised and skipped.',
        );
      }
      const currentLines = await listExistingCountLines(db);
      const auto = (await loadSettings(db)).receiving.autoBatchId;
      // A line may point at a product that has since been switched off: the till does not list it,
      // so look it up, to say "switched off" and not "new item".
      const ids = [
        ...new Set(parsed.value.lines.flatMap((l) => (l.productId ? [l.productId] : []))),
      ].filter((id) => !productsById.has(id));
      const off = new Map<string, ReviewProduct>();
      if (ids.length > 0) {
        const prods = await db
          .selectFrom('products')
          .select(['id', 'brand_name'])
          .where('id', 'in', ids)
          .execute();
        for (const p of prods) {
          const units = await db
            .selectFrom('product_units')
            .select(['level', 'name', 'base_qty'])
            .where('product_id', '=', p.id)
            .execute();
          off.set(p.id, {
            id: p.id,
            name: p.brand_name,
            active: false,
            units: units.map((u) => ({ level: u.level, name: u.name, baseQty: u.base_qty })),
          });
        }
      }
      if (!active()) return;
      setExisting(currentLines);
      setAutoBatchAllowed(auto);
      setOffProducts(off);
      inited.current = new Set();
      setForced(new Map());
      setUnitFor(new Map());
      setAccepted(new Set());
      setFile(parsed.value);
      return true;
    } catch (e) {
      if (!active()) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const createProduct = useCallback(
    async (row: ReviewRow) => {
      const item = row.line.newItem;
      const prefill: QuickAddPrefill = { brandName: item?.name ?? '' };
      if (row.line.barcode) prefill.barcode = row.line.barcode;
      if (item?.ndaNo) {
        const hits: NdaEntry[] = await searchNda(item.name, 8).catch(() => []);
        const hit = hits.find((h) => h.nda === item.ndaNo);
        if (hit) prefill.nda = hit;
      }
      onNewProduct(prefill, (saved) => {
        void catalogue.ensureCurrent(storeVersion + 1).finally(() => {
          setForced((m) => new Map(m).set(row.line.lineId, saved.productId));
          onCatalogMutated();
        });
      });
    },
    [onNewProduct, catalogue, storeVersion, onCatalogMutated],
  );

  const unitOf = (r: ReviewRow) => unitFor.get(r.index) ?? r.unitLevel;
  const chosen = rows.flatMap((r) => {
    const unitLevel = unitOf(r);
    return accepted.has(r.index) && r.productId && unitLevel
      ? [{ index: r.index, productId: r.productId, unitLevel }]
      : [];
  });
  const blocked = rows.filter((r) => accepted.has(r.index) && (!r.productId || !unitOf(r)));

  async function doImport() {
    if (!file || busy || chosen.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const { bus, db, deviceId } = await getAppLedger();
      const res = await importPhoneCount(bus, db, file, chosen, {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: actorId(),
      });
      setResult(res);
      await catalogue.refreshProducts(chosen.map((r) => r.productId)).catch(() => undefined);
      onCatalogMutated();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const counts = {
    ready: rows.filter((r) => r.defaultAccept).length,
    fresh: rows.filter((r) => r.flags.includes('new_item')).length,
    flagged: rows.filter((r) => r.flags.some((f) => f !== 'new_item' && !WARN.includes(f))).length,
  };

  return (
    <GlassPanel area="stock" className="space-y-4 p-4" data-testid="pc-import">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold">Import a phone count</h3>
          <p className="text-sm text-fg-3">
            Open the file a phone sent with “Send count”. You see every line first; nothing changes
            until you press Import.
          </p>
        </div>
        <Button variant="ghost" onClick={onClose} data-testid="pc-import-close">
          Close
        </Button>
      </div>
      {error && (
        <Banner tone="expired" role="alert" data-testid="pc-import-error">
          {error}
        </Banner>
      )}

      {!file && !result && (
        <CountWifi review={async (f, active) => (await openFile(f, active)) === true} />
      )}
      {!file && !result && (
        <label className="ds-btn cursor-pointer" data-variant="primary" data-size="md">
          Open a phone count file
          <input
            type="file"
            className="hidden"
            data-testid="pc-import-file"
            onChange={(e) => {
              void openFile(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
        </label>
      )}

      {file && !result && (
        <>
          <div className="text-sm" data-testid="pc-import-summary">
            <strong>{file.counter}</strong>
            {file.section ? ` · ${file.section}` : ''} · counted from{' '}
            {new Date(file.startedAt).toLocaleString()} · {String(file.lines.length)} line
            {file.lines.length === 1 ? '' : 's'}: {String(counts.ready)} ready,{' '}
            {String(counts.fresh)} new item{counts.fresh === 1 ? '' : 's'}, {String(counts.flagged)}{' '}
            to check.
          </div>
          <ul className="divide-y divide-hairline text-sm" data-testid="pc-import-rows">
            {rows.map((r) => {
              const product = r.productId ? reviewProducts.get(r.productId) : undefined;
              const name = product?.name ?? r.line.newItem?.name ?? 'Item';
              return (
                <li key={r.line.lineId} className="space-y-1 py-3" data-testid="pc-import-row">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="checkbox"
                      aria-label={`Accept ${name}`}
                      data-testid="pc-import-accept"
                      checked={accepted.has(r.index)}
                      onChange={(e) =>
                        setAccepted((prev) => {
                          const n = new Set(prev);
                          if (e.target.checked) n.add(r.index);
                          else n.delete(r.index);
                          return n;
                        })
                      }
                    />
                    <span className="font-semibold text-fg-1">{name}</span>
                    {r.line.newItem && !r.productId && <Pill tone="neutral">New item</Pill>}
                    <span className="flex-1" />
                    <span>
                      {String(r.line.unitQty)}{' '}
                      {product ? (
                        <select
                          className="ds-input inline-block w-auto"
                          aria-label="Counted in"
                          data-testid="pc-import-unit"
                          value={unitOf(r) ?? ''}
                          onChange={(e) =>
                            setUnitFor((m) => new Map(m).set(r.index, e.target.value))
                          }
                        >
                          {!unitOf(r) && <option value="">Pick a unit</option>}
                          {product.units.map((u) => (
                            <option key={u.level} value={u.level}>
                              {u.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        r.line.unitLevel
                      )}
                    </span>
                  </div>
                  <div className="text-xs text-fg-3">
                    counted {new Date(r.line.countedAt).toLocaleString()} · exp{' '}
                    {expiryLabel(r.line.expiry)}
                    {r.line.batchNo ? ` · batch ${r.line.batchNo}` : ' · no batch'}
                    {r.line.barcode ? ` · ${r.line.barcode}` : ''}
                    {r.matchedBy === 'barcode' ? ' · matched by barcode' : ''}
                  </div>
                  {r.flags.map((f) => (
                    <div
                      key={f}
                      data-testid={`pc-flag-${f}`}
                      className={
                        WARN.includes(f)
                          ? 'text-xs text-amber-800'
                          : 'text-xs text-[color:var(--ds-expired,#b91c1c)]'
                      }
                    >
                      {REVIEW_FLAG_TEXT[f]}
                      {f === 'also_counted' ||
                      f === 'exact_duplicate' ||
                      f === 'changed_after_import'
                        ? `: ${r.alsoCounted.join(', ')}`
                        : ''}
                    </div>
                  ))}
                  {r.flags.includes('new_item') && (
                    <Button
                      size="sm"
                      data-testid="pc-import-create"
                      onClick={() => void createProduct(r)}
                    >
                      Create this product…
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          {blocked.length > 0 && (
            <Banner tone="low" data-testid="pc-import-blocked">
              {String(blocked.length)} ticked line{blocked.length === 1 ? ' needs' : 's need'} a
              product or a unit first. They will be left out.
            </Banner>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              variant="primary"
              data-testid="pc-import-go"
              disabled={busy || chosen.length === 0}
              onClick={() => void doImport()}
            >
              Import {String(chosen.length)} line{chosen.length === 1 ? '' : 's'}
            </Button>
          </div>
          <p className="text-xs text-fg-3">
            Lines you leave unticked are not imported, and this file cannot be imported again. To
            add them later, ask the phone to send its count again.
          </p>
        </>
      )}

      {result && (
        <div className="space-y-2" data-testid="pc-import-result">
          <Banner tone={result.finished ? 'ok' : 'low'}>
            {result.nothingNew
              ? 'Nothing new in this file: every ticked line was already imported from an earlier file. Nothing was changed.'
              : result.finished
                ? `Imported ${String(result.imported)} line${result.imported === 1 ? '' : 's'}${result.alreadyThere ? ` (${String(result.alreadyThere)} were already in)` : ''}. The stock is on the system.`
                : `Imported ${String(result.imported)} line${result.imported === 1 ? '' : 's'}, but ${String(result.failed.length)} could not be added. The file is not closed: fix the problem or untick those lines, and open the same file again.`}
          </Banner>
          {result.failed.length > 0 && (
            <ul className="list-disc pl-5 text-sm text-[color:var(--ds-expired,#b91c1c)]">
              {result.failed.map((f) => (
                <li key={f.index}>
                  {file?.lines[f.index]?.newItem?.name ?? `Line ${String(f.index + 1)}`}:{' '}
                  {f.message}
                </li>
              ))}
            </ul>
          )}
          <Button
            onClick={() => {
              setResult(null);
              if (result.finished) setFile(null);
            }}
          >
            {result.finished ? 'Import another file' : 'Back to the review'}
          </Button>
        </div>
      )}
    </GlassPanel>
  );
}
