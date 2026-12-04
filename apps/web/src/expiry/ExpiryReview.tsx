import {
  allowedActions,
  BANNER_TIERS_BY_URGENCY,
  type BannerBatch,
  type ExpiryAckAction,
  type ExpiryBannerTier,
} from '@dawa/core';
import { useState } from 'react';
import { formatKampala } from '../alerts/format.js';
import { useAuth } from '../auth/context.js';
import { runWithApproval } from '../auth/with-approval.js';
import { Icon } from '../ui/Icon.js';
import { ACTION_LABEL, answerExpiry } from './actions.js';
import { TIER_LOOK } from './tier-style.js';
import type { ExpiryBannerHandle } from './useExpiryBanner.js';

function whenText(b: BannerBatch): string {
  if (b.daysLeft < 0)
    return `expired ${String(-b.daysLeft)} day${b.daysLeft === -1 ? '' : 's'} ago`;
  if (b.daysLeft === 0) return 'expires today';
  return `${String(b.daysLeft)} day${b.daysLeft === 1 ? '' : 's'} left`;
}

const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** Actions that move stock out are confirmed first (a mis-tap must not return a whole batch). */
const NEEDS_CONFIRM: ReadonlySet<ExpiryAckAction> = new Set([
  'return_to_supplier',
  'write_off',
  'quarantine',
]);

/**
 * The expiry list behind the banner: every batch in a tier, with the answer so far and, for people
 * who may act (`stock.adjust`), the four ways to respond. Expired stock cannot be left on the
 * shelf. The banner clears per batch and tier; the row shows who answered and when.
 */
export function ExpiryReview({
  expiry,
  tierFilter,
  onTierFilter,
  onChanged,
  onGoProducts,
}: {
  expiry: ExpiryBannerHandle;
  tierFilter: ExpiryBannerTier | null;
  onTierFilter: (t: ExpiryBannerTier | null) => void;
  /** Stock changed: refresh alerts, the POS catalogue and the banner. */
  onChanged: () => void;
  onGoProducts: () => void;
}) {
  const { can, requestApproval } = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const canAct = can('stock.adjust');
  const s = expiry.state;
  const rows = (s?.batches ?? []).filter((b) => !tierFilter || b.tier === tierFilter);

  const act = async (b: BannerBatch, action: ExpiryAckAction) => {
    setError(null);
    setNote(null);
    setConfirming(null);
    setBusy(`${b.batchId}:${action}`);
    try {
      const done = await runWithApproval(
        requestApproval,
        (approver) => answerExpiry(b, action, approver).then(() => true),
        null,
        `${ACTION_LABEL[action]}: ${b.product}, batch ${b.batchNo}`,
      );
      if (done) {
        if (action === 'discount') {
          setNote(`Noted. Set the clearance price for ${b.product} in Products.`);
          onGoProducts();
        }
        onChanged();
      }
      await expiry.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await expiry.refresh();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3" data-testid="expiry-review">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-semibold text-fg-1">Show</span>
        {[null, ...BANNER_TIERS_BY_URGENCY].map((t) => (
          <button
            key={t ?? 'all'}
            type="button"
            data-testid={`expiry-filter-${t ?? 'all'}`}
            aria-pressed={tierFilter === t}
            onClick={() => onTierFilter(t)}
            className="ds-expiry-filter"
            data-tier={t ?? 'all'}
          >
            {t ? `${TIER_LOOK[t].word} (${String(s?.counts[t] ?? 0)})` : 'All'}
          </button>
        ))}
      </div>
      {!canAct && (
        <p className="text-sm text-fg-2" data-testid="expiry-review-readonly">
          Only an owner, pharmacist or stock clerk can answer these. Tell one of them.
        </p>
      )}
      {error && (
        <p
          role="alert"
          data-testid="expiry-review-error"
          className="text-sm text-[var(--st-expired-ink)]"
        >
          {error}
        </p>
      )}
      {note && (
        <p role="status" data-testid="expiry-review-note" className="text-sm text-fg-2">
          {note}
        </p>
      )}
      {rows.length === 0 && (
        <p className="text-sm text-fg-2" data-testid="expiry-review-empty">
          {s ? 'No stock in this expiry window.' : 'Loading…'}
        </p>
      )}
      <ul className="space-y-2">
        {rows.map((b) => {
          const look = TIER_LOOK[b.tier];
          return (
            <li
              key={b.batchId}
              data-testid={`expiry-row-${b.batchId}`}
              data-tier={b.tier}
              data-answered={b.needsResponse ? undefined : 'true'}
              className="ds-expiry-row"
            >
              <div className="ds-expiry-row-head">
                <span className="ds-expiry-chip" data-tier={b.tier}>
                  <Icon name={look.icon} size={14} /> {look.word}
                </span>
                <strong className="text-fg-1">{b.product}</strong>
                <span className="text-fg-2">
                  batch {b.batchNo} · {b.qtyLabel} · expires {dmy(b.expiryDate)} ({whenText(b)})
                </span>
              </div>
              {b.ack && (
                <p className="text-xs text-fg-3" data-testid={`expiry-ack-${b.batchId}`}>
                  {b.needsResponse ? 'Last answer' : 'Answered'}: {ACTION_LABEL[b.ack.action]} ·{' '}
                  {formatKampala(b.ack.at)}
                  {` · by ${b.ack.byName ?? b.ack.by}`}
                </p>
              )}
              {canAct && (b.needsResponse || b.tier === 'expired') && (
                <div className="ds-expiry-actions" role="group" aria-label="Respond">
                  {allowedActions(b.tier).map((a) => {
                    const key = `${b.batchId}:${a}`;
                    const sure = confirming === key;
                    return (
                      <button
                        key={a}
                        type="button"
                        data-testid={`expiry-act-${a}-${b.batchId}`}
                        disabled={busy !== null}
                        onClick={() =>
                          NEEDS_CONFIRM.has(a) && !sure ? setConfirming(key) : void act(b, a)
                        }
                        className="ds-expiry-act"
                        data-confirm={sure ? 'true' : undefined}
                      >
                        {sure ? `Confirm: ${ACTION_LABEL[a]}` : ACTION_LABEL[a]}
                      </button>
                    );
                  })}
                </div>
              )}
              {b.tier === 'expired' && (
                <p className="text-xs text-fg-3">
                  Expired stock stays on this list until it is quarantined, returned or written off.
                  It cannot be sold.
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
