import { bannerSummary, BANNER_TIERS_BY_URGENCY, type ExpiryBannerTier } from '@dawa/core';
import { useRef, useState } from 'react';
import { Icon } from '../ui/Icon.js';
import type { ExpiryBannerHandle } from './useExpiryBanner.js';
import { TIER_LOOK } from './tier-style.js';

/**
 * The expiry warning (EX1): on every screen, coloured by the most urgent tier that still needs an
 * answer, until someone with the right role has answered it (see `ExpiryReview`). It sits in the
 * page flow between the header and the screen, so it never covers the sale controls and never
 * blocks selling. On the Sell screen it is one slim line that opens to show the batches.
 */
export function ExpiryBanner({
  expiry,
  compact,
  onReview,
}: {
  expiry: ExpiryBannerHandle;
  /** One slim line (the Sell screen). */
  compact: boolean;
  /** Open the review, optionally on one tier. */
  onReview: (tier: ExpiryBannerTier | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const s = expiry.state;
  const top = s?.topPending ?? null;
  // On Sell the till must never move under the cashier's hands. A fixed slot is kept while the
  // first read is under way and, once the banner has shown, for the rest of the session, so it
  // appearing or clearing (a sale empties the last expiring batch) changes nothing around it.
  const everShown = useRef(false);
  if (top) everShown.current = true;
  if (!s || !top) {
    const reserve = compact && ((!s && expiry.error === null) || everShown.current);
    return reserve ? (
      <div
        aria-hidden="true"
        data-testid="expiry-banner-slot"
        className="ds-expiry-slot mx-3 mt-3 md:mx-4 xl:mx-5"
      />
    ) : null;
  }
  const look = TIER_LOOK[top];
  const pendingBatches = s.batches.filter((b) => b.needsResponse);
  const shown = pendingBatches.slice(0, 6);
  return (
    <div className="ds-expiry-wrap mx-3 mt-3 md:mx-4 xl:mx-5" data-testid="expiry-banner-wrap">
      <div
        data-testid="expiry-banner"
        data-tier={top}
        data-compact={compact ? 'true' : undefined}
        className="ds-expiry"
      >
        <Icon name={look.icon} size={compact ? 16 : 18} className="ds-expiry-icon" />
        <p className="ds-expiry-text" role="status" aria-live="polite">
          <strong data-testid="expiry-banner-headline">{look.headline}.</strong>{' '}
          <span data-testid="expiry-banner-counts">{bannerSummary(s.pending)}</span>
        </p>
        <button
          type="button"
          className="ds-expiry-btn"
          data-testid="expiry-banner-review"
          onClick={() => onReview(null)}
        >
          Review
        </button>
        {compact && (
          <button
            type="button"
            className="ds-expiry-btn ds-expiry-btn-quiet"
            data-testid="expiry-banner-toggle"
            aria-expanded={open}
            aria-controls="expiry-banner-detail"
            onClick={() => setOpen((o) => !o)}
          >
            {open ? 'Less' : 'Details'}
          </button>
        )}
      </div>
      {(!compact || open) && (
        <ul
          id="expiry-banner-detail"
          data-testid="expiry-banner-detail"
          className="ds-expiry-detail"
          data-tier={top}
        >
          {BANNER_TIERS_BY_URGENCY.filter((t) => s.pending[t] > 0).map((t) => (
            <li key={t} data-tier={t}>
              <button
                type="button"
                data-testid={`expiry-banner-tier-${t}`}
                onClick={() => onReview(t)}
              >
                <Icon name={TIER_LOOK[t].icon} size={14} />
                <span className="ds-num">{s.pending[t]}</span> {TIER_LOOK[t].word}
              </button>
            </li>
          ))}
          {shown.map((b) => (
            <li key={b.batchId} data-tier={b.tier} className="ds-expiry-batch">
              {b.product} · batch {b.batchNo} ·{' '}
              {b.daysLeft < 0
                ? `expired ${String(-b.daysLeft)} day${b.daysLeft === -1 ? '' : 's'} ago`
                : b.daysLeft === 0
                  ? 'expires today'
                  : `${String(b.daysLeft)} day${b.daysLeft === 1 ? '' : 's'} left`}
            </li>
          ))}
          {pendingBatches.length > shown.length && (
            <li className="ds-expiry-batch">
              and {pendingBatches.length - shown.length} more: press Review
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
