import { formatUgx, SEED_GENERICS, ugx } from '@dawa/core';
import { useEffect, useState, type ReactNode } from 'react';
import { CameraScanButton } from '../ui/CameraScanner.js';
import { Button, GlassPanel, Input, Pill } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { searchProducts, type ProductListItem } from './catalogue-query.js';
import { barcodeFromScan } from './scan-code.js';

/**
 * Products: the catalogue and what is on hand, with one job: find a product (type a name, scan a
 * pack, or use the camera) or add a new one. It used to sit under every screen.
 */
export function ProductsView({
  catalogVersion,
  onAdd,
  footer,
}: {
  catalogVersion: number;
  onAdd: () => void;
  /** Test builds: the sample-data panel. */
  footer?: ReactNode;
}) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<ProductListItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let alive = true;
    const id = window.setTimeout(
      () => {
        searchProducts(query)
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
  }, [query, catalogVersion]);

  return (
    <div className="space-y-5" data-area="stock">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold">Products</h2>
          <p className="text-sm text-fg-3">
            {SEED_GENERICS.length} generics known &middot; prices in whole UGX
          </p>
        </div>
        <Button variant="primary" data-testid="quick-add-product-btn" onClick={onAdd}>
          <Icon name="plus" size={16} />
          Add product (Alt+N)
        </Button>
      </div>

      <GlassPanel area="stock" className="space-y-3 p-4">
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-[14rem] flex-1">
            <Input
              large
              icon="scan"
              type="search"
              data-testid="products-search"
              aria-label="Find a product"
              placeholder="Scan a barcode or type a name"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoComplete="off"
            />
          </div>
          <CameraScanButton size="lg" onDetected={(text) => setQuery(barcodeFromScan(text))} />
        </div>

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
                className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
              >
                <div className="min-w-0">
                  <span className="font-semibold text-fg-1">{item.brandName}</span>
                  {item.strengthLabel && (
                    <span className="ml-2 text-fg-2">{item.strengthLabel}</span>
                  )}
                  <div className="text-xs text-fg-3">
                    {item.dosageForm}
                    {item.genericName ? ` · ${item.genericName}` : ''} · {item.regClass}
                    {item.barcode ? ` · ${item.barcode}` : ''}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <Pill tone={item.onHandBase > 0 ? 'brand' : 'low'} dot>
                    {item.onHandBase > 0 ? `${String(item.onHandBase)} on hand` : 'Out of stock'}
                  </Pill>
                  <span className="ds-num whitespace-nowrap font-bold text-fg-1">
                    {formatUgx(ugx(item.packPriceUgx))}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </GlassPanel>
      {footer}
    </div>
  );
}
