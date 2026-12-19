import { defaultSaleUnit, formatUgx, ugx, type DefaultSaleUnit } from '@dawa/core';
import type { SearchHit } from '@dawa/search';
import { memo } from 'react';
import { priceUnitWording, stockWording } from './counter-wording.js';
import type { PosProductRecord } from './RetailPos.js';

export interface SearchResultsListProps {
  hits: readonly SearchHit[];
  selectedIdx: number;
  productsById: ReadonlyMap<string, PosProductRecord>;
  /** The unit a pick adds (ADR-032); its price is the one shown. Default the strip. */
  saleUnitChoice?: DefaultSaleUnit;
  /** A result was picked (clicked): add it to the cart. */
  onPick: (productId: string) => void;
  /** "Suggest alternative" on an out-of-stock result. */
  onSuggest: (productId: string) => void;
}

/**
 * The Sell screen's search results. Memoised: a keystroke in the search box re-renders it only when
 * the results themselves change (review R3-P2).
 */
export const SearchResultsList = memo(function SearchResultsList({
  hits,
  selectedIdx,
  productsById,
  saleUnitChoice = 'strip',
  onPick,
  onSuggest,
}: SearchResultsListProps) {
  return (
    <ul data-testid="pos-search-results" className="mt-3 space-y-1 empty:hidden">
      {hits.map((hit, idx) => {
        const prod = productsById.get(hit.productId);
        if (!prod) return null;
        const defaultUnit = defaultSaleUnit(prod.units, saleUnitChoice);
        const oos = prod.totalSellableBase <= 0;
        return (
          <li
            key={hit.productId}
            data-selected={idx === selectedIdx ? 'true' : 'false'}
            className={`ds-row text-sm ${oos ? 'opacity-70' : ''}`}
            onClick={() => onPick(prod.id)}
          >
            <div className="min-w-0">
              <div className="font-semibold text-fg-1">
                {prod.brandName}{' '}
                {prod.strengthValue && (
                  <span className="font-normal text-fg-2">
                    {prod.strengthValue}
                    {prod.strengthUnit}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 text-xs text-fg-3">
                <span
                  aria-hidden="true"
                  className="inline-block size-2 shrink-0 rounded-full"
                  style={{ background: oos ? 'var(--st-low)' : 'var(--st-ok)' }}
                />
                <span>
                  {[prod.genericName, prod.dosageForm].filter(Boolean).join(' · ')}
                  {' · '}
                  {stockWording(prod)}
                </span>
              </div>
            </div>
            <div className="shrink-0 text-right">
              <div className="ds-num text-base font-bold text-fg-1">
                {formatUgx(ugx(defaultUnit?.sellPriceUgx ?? 0))}
                <span className="text-xs font-semibold text-fg-3">
                  {' '}
                  / {priceUnitWording(defaultUnit?.name)}
                </span>
              </div>
              {oos && (
                <button
                  type="button"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onSuggest(prod.id);
                  }}
                  className="text-xs font-semibold text-accent-ink underline"
                >
                  Suggest alternative
                </button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
});
