import { SpeakLine } from '../label-capture/SpeakLine.js';
import { readCount } from '../pos/voice-count.js';
import type { StockProduct, StockReading } from '../label-capture/stock-speech.js';
import { packProductsFromCatalogue } from '../stock/phone-count-pack.js';
import { getPosCatalogue } from '../pos/catalogue-app.js';
import { formatUgx, isValidEan13, SEED_GENERICS, ugx, type StockReview } from '@dawa/core';
import type { PrintJobStatus } from '@dawa/print';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPrintQueue, printScanBook } from '../print/queue.js';
import { loadPrintSettings } from '../print/print-settings.js';
import { phoneJobWords } from '../print/phone-printers.js';
import { isAndroidShell } from '../android-shell.js';
import { CameraScanButton } from '../ui/CameraScanner.js';
import { phoneHub } from '../phone-link/hub.js';
import { PhoneLinkButton } from '../phone-link/PhoneLinkButton.js';
import { EditProductModal } from '../components/EditProductModal.js';
import { AdjustStockModal } from './AdjustStockModal.js';
import { StockReviewPanel } from './StockReviewPanel.js';
import { Banner, Button, GlassPanel, Input, Pill } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { OverflowMenu, type MenuEntry } from '../ui/Popover.js';
import { useMedia } from '../ui/use-media.js';
import { useToast } from '../ui/toast-context.js';
import { useLicenceStatus } from '../licence/store.js';
import { useTenantIdentity } from '../tenant.js';
import { makeWatermark } from '@dawa/licensing';
import { testStamp } from '../test-build.js';
import {
  barcodeSummary,
  makeBarcodeFor,
  makeBarcodesForAll,
  printableBarcodes,
  stickerSize,
  toScanBook,
  toStickers,
  type BarcodeSummary,
} from './barcodes.js';
import { searchProducts, type ProductListItem } from './catalogue-query.js';
import { barcodeFromScan } from './scan-code.js';
import { InfoTip } from '../ui/InfoTip.js';

const NO_PRODUCTS: readonly StockProduct[] = [];

function todayDdMmYyyy(): string {
  const d = new Date(Date.now() + 3 * 3_600_000); // Africa/Kampala
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCFullYear())}`;
}

/**
 * Products: the catalogue and what is on hand, with one job: find a product (type a name, scan a
 * pack, or use the camera) or add a new one. Secondary jobs sit behind the "…" menu: counting the
 * opening stock, in-store barcodes for products that have none, and printing them.
 */
export function ProductsView({
  catalogVersion,
  storeVersion = catalogVersion,
  stockVersion = 0,
  onAdd,
  onCountOpeningStock,
  onCatalogChanged,
  canEdit = false,
  canRemove = false,
  canChangeClass = false,
  canAdjust = false,
  onStockAdjusted,
  footer,
}: {
  catalogVersion: number;
  storeVersion?: number;
  stockVersion?: number;
  onAdd: () => void;
  /** Opens the opening stock count. Omitted for users who may not count stock. */
  onCountOpeningStock?: () => void;
  /** A barcode was added: the till's catalogue must read it. */
  onCatalogChanged?: () => void;
  /** May edit a product (its kind). */
  canEdit?: boolean;
  /** May remove, discontinue and reactivate a product (owner, pharmacist). */
  canRemove?: boolean;
  /** May change a medicine's class once it is set (owner, pharmacist). */
  canChangeClass?: boolean;
  canAdjust?: boolean;
  onStockAdjusted?: () => void;
  /** Test builds: the sample-data panel. */
  footer?: ReactNode;
}) {
  const toast = useToast();
  const phone = useMedia('(max-width: 639px)');
  const tenant = useTenantIdentity();
  const licence = useLicenceStatus();
  const [query, setQuery] = useState('');
  // Phone link (ADR-023): a barcode scanned on the phone fills the search, like the camera does.
  useEffect(
    () =>
      phoneHub.register({
        barcode: (text) => {
          setQuery(barcodeFromScan(text));
        },
      }),
    [],
  );
  const [items, setItems] = useState<ProductListItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [version, setVersion] = useState(0);
  const [summary, setSummary] = useState<BarcodeSummary | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [showDiscontinued, setShowDiscontinued] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  // The Sell catalogue is read again only when a count is spoken: opening Products must not reload it.
  const spokenProducts = useCallback(async () => {
    const store = getPosCatalogue();
    store.applyRemoteEdit();
    const { productsById } = await store.ensureCurrent(storeVersion);
    return packProductsFromCatalogue(productsById.values());
  }, [storeVersion]);
  const [spoken, setSpoken] = useState<StockReading | null>(null);
  const [adjusting, setAdjusting] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<StockReview | null>(null);
  const [justMade, setJustMade] = useState<string[]>([]);
  const [job, setJob] = useState<PrintJobStatus | null>(null);
  const queueRef = useRef<ReturnType<typeof createPrintQueue> | null>(null);
  const queue = useCallback(() => (queueRef.current ??= createPrintQueue()), []);

  useEffect(() => {
    let alive = true;
    const id = window.setTimeout(
      () => {
        searchProducts(query, 50, { includeDiscontinued: showDiscontinued })
          .then((rows) => {
            if (!alive) return;
            setItems(rows);
            setError(null);
            setLoaded(true);
          })
          .catch((err: unknown) => {
            if (alive) setError(err instanceof Error ? err.message : String(err));
          });
      },
      query ? 150 : 0,
    );
    return () => {
      alive = false;
      window.clearTimeout(id);
    };
  }, [query, catalogVersion, stockVersion, version, showDiscontinued]);

  useEffect(() => {
    let alive = true;
    void barcodeSummary().then(
      (s) => {
        if (alive) setSummary(s);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [catalogVersion, version]);

  useEffect(() => {
    const q = queue();
    return q.subscribe(() => {
      const latest = q.getRecentJobs().find((j) => j.kind === 'stickers');
      setJob(latest ? { ...latest } : null);
    });
  }, [queue]);

  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));

  async function printStickersFor(rows: Awaited<ReturnType<typeof printableBarcodes>>) {
    if (rows.length === 0) {
      toast('No in-store barcodes to print yet.', 'stock');
      return;
    }
    const size = stickerSize(loadPrintSettings().labelSize);
    queue().enqueueStickers(
      toStickers(rows),
      size,
      `${String(rows.length)} barcode sticker${rows.length === 1 ? '' : 's'}`,
    );
    toast(
      `Sending ${String(rows.length)} sticker${rows.length === 1 ? '' : 's'} to the label printer`,
      'stock',
    );
  }

  async function printBook(all: boolean) {
    try {
      const rows = await printableBarcodes({ all });
      if (rows.length === 0) {
        toast(
          all ? 'No products with a barcode yet.' : 'No in-store barcodes yet: make some first.',
          'stock',
        );
        return;
      }
      const stamp = testStamp();
      await printScanBook(toScanBook(rows), {
        title: all ? 'Scan book: all products' : 'Scan book: in-store barcodes',
        pharmacyName: tenant.tradingName,
        printedOn: todayDdMmYyyy(),
        ...(stamp ? { stamp } : {}),
        watermark: licence?.licenceId
          ? makeWatermark(licence.licenceId, 'scanbook', todayDdMmYyyy(), Date.now())
          : null,
      });
    } catch (err) {
      fail(err);
    }
  }

  async function giveAll() {
    setConfirmAll(false);
    setError(null);
    setProgress({ done: 0, total: summary?.withoutBarcode ?? 0 });
    try {
      const ids = await makeBarcodesForAll((done, total) => setProgress({ done, total }));
      setJustMade(ids);
      setVersion((v) => v + 1);
      onCatalogChanged?.();
    } catch (err) {
      fail(err);
    } finally {
      setProgress(null);
    }
  }

  async function giveOne(item: ProductListItem) {
    setError(null);
    try {
      const code = await makeBarcodeFor(item.id);
      toast(`In-store barcode ${code} made for ${item.brandName}`, 'stock');
      setVersion((v) => v + 1);
      onCatalogChanged?.();
    } catch (err) {
      fail(err);
    }
  }

  async function printOne(item: ProductListItem) {
    try {
      const rows = await printableBarcodes({ all: true, onlyProducts: [item.id] });
      await printStickersFor(rows);
    } catch (err) {
      fail(err);
    }
  }

  const pageMenu: MenuEntry[] = useMemo(() => {
    const n = summary?.withoutBarcode ?? 0;
    const inStore = summary?.inStore ?? 0;
    return [
      {
        label: 'Give every product without a barcode one',
        hint: String(n),
        testId: 'menu-assign-all',
        disabled: n === 0,
        onSelect: () => setConfirmAll(true),
      },
      {
        label: 'Print stickers for in-store barcodes',
        hint: String(inStore),
        testId: 'menu-print-stickers',
        disabled: inStore === 0,
        onSelect: () => void printableBarcodes({}).then(printStickersFor, fail),
      },
      {
        label: 'Print the scan book (A4), in-store barcodes',
        testId: 'menu-print-scanbook',
        disabled: inStore === 0,
        onSelect: () => void printBook(false),
      },
      {
        label: 'Print the scan book (A4), every product',
        testId: 'menu-print-scanbook-all',
        onSelect: () => void printBook(true),
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary]);

  return (
    <div className="space-y-5" data-area="stock">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-1">
            <h2 className="text-2xl font-bold">Products</h2>
            <InfoTip>{SEED_GENERICS.length} generics known &middot; prices in whole UGX</InfoTip>
          </div>
          <p className="text-xs text-fg-3" data-testid="products-price-hint">
            Prices in whole UGX
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canAdjust && (
            <SpeakLine
              products={NO_PRODUCTS}
              engine={readCount}
              load={spokenProducts}
              revision={String(catalogVersion) + '-' + String(stockVersion)}
              disabled={!!(adjusting || reviewing || editing)}
              action="Continue to stock"
              next="Next, this product’s stock screen opens with these details. Nothing changes until you save there."
              onUse={(reading) => {
                setSpoken(reading);
                setAdjusting(reading.product.id);
              }}
            />
          )}
          {onCountOpeningStock && (
            <Button data-testid="count-opening-stock-btn" onClick={onCountOpeningStock}>
              <Icon name="box" size={16} />
              <span className="ds-hide-xs">Count opening stock</span>
              <span className="ds-phone-only">Count stock</span>
            </Button>
          )}
          <Button variant="primary" data-testid="quick-add-product-btn" onClick={onAdd}>
            <Icon name="plus" size={16} />
            Add product<span className="ds-hide-xs"> (Alt+N)</span>
          </Button>
          <OverflowMenu entries={pageMenu} label="Barcodes and printing" testId="products-more" />
        </div>
      </div>

      <StockReviewPanel
        version={catalogVersion + stockVersion + version}
        {...(canAdjust ? { onReview: setReviewing } : {})}
      />

      {confirmAll && (
        <Banner
          tone="brand"
          data-testid="assign-all-confirm"
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <span>
            {String(summary?.withoutBarcode ?? 0)} products have no barcode. Give each an in-store
            barcode? These are numbers starting with 2, which are reserved for a shop&rsquo;s own
            use, so they never clash with a manufacturer&rsquo;s code. Searching by name works as
            before.
          </span>
          <span className="flex gap-2">
            <Button
              variant="primary"
              size="sm"
              data-testid="assign-all-go"
              onClick={() => void giveAll()}
            >
              Give barcodes
            </Button>
            <Button size="sm" onClick={() => setConfirmAll(false)}>
              Cancel
            </Button>
          </span>
        </Banner>
      )}
      {progress && (
        <Banner tone="brand" role="status" data-testid="assign-all-progress">
          Making barcodes: {String(progress.done)} of {String(progress.total)}
        </Banner>
      )}
      {justMade.length > 0 && !progress && (
        <Banner
          tone="ok"
          data-testid="assign-all-done"
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <span>
            {String(justMade.length)} product{justMade.length === 1 ? '' : 's'} now{' '}
            {justMade.length === 1 ? 'has' : 'have'} an in-store barcode.
          </span>
          <span className="flex gap-2">
            <Button
              size="sm"
              variant="primary"
              data-testid="print-new-stickers"
              onClick={() =>
                void printableBarcodes({ onlyProducts: justMade }).then(printStickersFor, fail)
              }
            >
              Print {String(justMade.length)} stickers
            </Button>
            <Button
              size="sm"
              data-testid="print-new-scanbook"
              onClick={() => void printBook(false)}
            >
              Print the scan book
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setJustMade([])}>
              Dismiss
            </Button>
          </span>
        </Banner>
      )}
      {job && (
        <Banner
          tone={job.status === 'failed' ? 'expired' : 'brand'}
          role="status"
          data-testid="sticker-job"
        >
          Stickers ({job.receiptNumber}): {isAndroidShell() ? phoneJobWords(job) : job.status}
          {job.error ? `: ${job.error}` : ''}
          {job.status === 'failed' && (
            <Button size="sm" className="ml-2" onClick={() => queue().retry(job.id)}>
              Try again
            </Button>
          )}
        </Banner>
      )}

      <GlassPanel area="stock" className="space-y-3 p-4">
        <div className="ds-scanrow flex items-stretch gap-2">
          <div className="min-w-0 flex-1">
            <Input
              icon="scan"
              type="search"
              data-testid="products-search"
              aria-label="Find a product"
              placeholder={phone ? 'Scan or type a name' : 'USB scanner or product name'}
              title="Click here to scan with a USB or Bluetooth barcode scanner in keyboard mode."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoComplete="off"
            />
          </div>
          <CameraScanButton
            iconOnlyOnPhone
            shortLabel="This camera"
            onDetected={(text) => setQuery(barcodeFromScan(text))}
          />
          <PhoneLinkButton testId="products-phone-link" shortLabel="Other phone" />
        </div>

        <label className="flex items-center gap-2 text-sm text-fg-2">
          <input
            type="checkbox"
            data-testid="show-discontinued"
            checked={showDiscontinued}
            onChange={(e) => setShowDiscontinued(e.target.checked)}
          />
          Show discontinued products
        </label>

        {error && (
          <div role="alert" className="ds-banner" data-tone="expired">
            {error}
          </div>
        )}

        {loaded && items.length === 0 && !error && (
          <div className="py-8 text-center" data-testid="products-empty">
            <p className="text-fg-2">
              {query ? `Nothing matches “${query}”.` : 'No products yet.'}
            </p>
            <Button variant="primary" className="mt-3" onClick={onAdd}>
              No match? Add product
            </Button>
          </div>
        )}

        {items.length > 0 && (
          <ul data-testid="catalogue-list" className="divide-y divide-hairline text-sm">
            {items.map((item) => (
              <li
                key={item.id}
                data-testid="catalogue-item"
                className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
              >
                <div className="min-w-0">
                  <span className="font-semibold text-fg-1">{item.brandName}</span>
                  {item.lifecycle === 'discontinued' && (
                    <span
                      className="ml-2 rounded bg-glass-1 px-1 text-xs text-fg-3"
                      data-testid="item-discontinued"
                    >
                      Discontinued
                    </span>
                  )}
                  {item.strengthLabel && (
                    <span className="ml-2 text-fg-2">{item.strengthLabel}</span>
                  )}
                  <div className="text-xs text-fg-3">
                    {item.dosageForm}
                    {item.genericName ? ` · ${item.genericName}` : ''}
                    {item.regClass !== 'Unclassified' ? ` · ${item.regClass}` : ''}
                    {item.barcode ? (
                      <>
                        {' · '}
                        <span data-testid="item-barcode">{item.barcode}</span>
                        {item.inStoreBarcode && (
                          <span
                            className="ml-1 rounded bg-glass-1 px-1"
                            title="A barcode made by this shop (it starts with 2). Print it as a sticker for the pack or shelf."
                          >
                            in-store
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="ml-1" data-testid="item-no-barcode">
                        {' · '}no barcode
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2 sm:gap-3">
                  <Pill tone={item.onHandBase > 0 ? 'brand' : 'low'} dot>
                    {item.onHandBase > 0 ? `${String(item.onHandBase)} on hand` : 'Out of stock'}
                  </Pill>
                  <span className="ds-num whitespace-nowrap font-bold text-fg-1">
                    {formatUgx(ugx(item.packPriceUgx))}
                  </span>
                  {canAdjust && item.lifecycle === 'active' && (
                    <Button
                      variant="tonal"
                      size="sm"
                      data-testid="item-count-stock"
                      title="Count this product by batch and expiry"
                      onClick={() => setAdjusting(item.id)}
                    >
                      <Icon name="scan" size={16} />
                      Count
                    </Button>
                  )}
                  {/* Keep the right-aligned menu on screen when the actions wrap. */}
                  <div className="ml-auto">
                    <ItemMenu
                      item={item}
                      onMake={() => void giveOne(item)}
                      onPrint={() => void printOne(item)}
                      onEdit={() => setEditing(item.id)}
                      onRemove={() => setEditing(item.id)}
                      canEdit={canEdit}
                      canRemove={canRemove}
                      {...(canAdjust && item.lifecycle === 'active'
                        ? { onAdjust: () => setAdjusting(item.id) }
                        : {})}
                    />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </GlassPanel>
      {editing && (
        <EditProductModal
          productId={editing}
          canEdit={canEdit}
          canRemove={canRemove}
          canChangeClass={canChangeClass}
          onClose={() => setEditing(null)}
          {...(canAdjust
            ? {
                onAdjust: () => {
                  setEditing(null);
                  setAdjusting(editing);
                },
              }
            : {})}
          onChanged={() => {
            setVersion((v) => v + 1);
            onCatalogChanged?.();
          }}
        />
      )}
      {(reviewing || adjusting) && canAdjust && (
        <AdjustStockModal
          key={reviewing?.batchId ?? adjusting}
          productId={reviewing?.productId ?? adjusting ?? ''}
          {...(spoken && !reviewing && adjusting === spoken.product.id ? { spoken } : {})}
          {...(reviewing ? { review: reviewing } : {})}
          onClose={() => {
            setSpoken(null);
            setAdjusting(null);
            setReviewing(null);
          }}
          onChanged={() => {
            setVersion((v) => v + 1);
            onCatalogChanged?.();
            onStockAdjusted?.();
          }}
        />
      )}
      {footer}
    </div>
  );
}

/** The "…" menu of one product row; it shows nothing when it has nothing to offer. */
function ItemMenu({
  item,
  onMake,
  onPrint,
  onEdit,
  onRemove,
  onAdjust,
  canEdit,
  canRemove,
}: {
  item: ProductListItem;
  onMake: () => void;
  onPrint: () => void;
  onEdit: () => void;
  onRemove: () => void;
  onAdjust?: () => void;
  canEdit: boolean;
  canRemove: boolean;
}) {
  const entries: MenuEntry[] = [];
  if (canEdit) {
    entries.push({ label: 'Edit product…', testId: 'item-edit', onSelect: onEdit });
  }
  if (onAdjust)
    entries.push({ label: 'Adjust stock', testId: 'item-adjust-stock', onSelect: onAdjust });
  if (canRemove) {
    entries.push({
      label: item.lifecycle === 'discontinued' ? 'Reactivate product…' : 'Remove or discontinue…',
      testId: 'item-remove',
      onSelect: onRemove,
    });
  }
  if (item.lifecycle === 'discontinued') {
    // Nothing else to offer for a product that is off the shelf list.
  } else if (item.barcode === null) {
    entries.push({
      label: 'Make an in-store barcode',
      testId: 'item-make-barcode',
      onSelect: onMake,
    });
  } else if (isValidEan13(item.barcode)) {
    entries.push({
      label: 'Print barcode sticker',
      testId: 'item-print-sticker',
      onSelect: onPrint,
    });
  }
  if (entries.length === 0) return null;
  return <OverflowMenu label={`More for ${item.brandName}`} testId="item-more" entries={entries} />;
}
