import { listStockReviews, parseHlc, type StockReview } from '@dawa/core';
import { useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { Button, GlassPanel } from '../ui/components.js';

const dateTime = new Intl.DateTimeFormat('en-UG', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Africa/Kampala',
});

const activityLabels: Readonly<Record<string, string>> = {
  'sale.completed': 'Sale',
  'sale.refunded': 'Refund',
  'sale.voided': 'Voided sale',
  'batch.received': 'Stock received',
  'opening_stock.counted': 'Opening stock',
  'opening_stock.voided': 'Opening stock correction',
  'grn.posted': 'Goods received',
  'wholesale.invoice_issued': 'Wholesale sale',
  'wholesale.return_posted': 'Wholesale return',
};

export function StockReviewPanel({
  version,
  onReview,
}: {
  version: number;
  onReview?: (row: StockReview) => void;
}) {
  const [reviews, setReviews] = useState<StockReview[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    void getAppLedger()
      .then(async ({ bus, db }) => {
        // Wait for deferred sync replay so a row and its balance reflect the same ledger.
        if (await bus.replayDue()) return;
        // No transaction: the read checks itself, and the till is not held up behind it.
        const rows = await listStockReviews(db);
        if (active) {
          setReviews(rows);
          setError(false);
        }
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [version]);

  if (reviews.length === 0 && !error) return null;
  return (
    <GlassPanel area="stock" className="space-y-3 p-4">
      <h3 className="font-bold">Stock Review</h3>
      {error && <p className="text-sm text-fg-2">Stock Review could not be refreshed.</p>}
      <ul className="divide-y divide-hairline">
        {reviews.map((row) => (
          <li key={row.batchId} className="space-y-2 py-3" data-testid="stock-review-row">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <strong>
                  {row.productName} · Batch {row.batchNo}
                </strong>
                <p className="text-sm text-fg-2">
                  Observed count {row.observedQtyBase} · Ledger balance {row.ledgerQtyBase}
                </p>
              </div>
              {onReview && (
                <Button size="sm" onClick={() => onReview(row)}>
                  Review batch {row.batchNo}
                </Button>
              )}
            </div>
            <ul className="space-y-1 text-sm text-fg-2" aria-label="Activity to reconcile">
              {row.activity.map((event) => (
                <li key={event.opId}>
                  {event.countedQtyBase === null
                    ? (activityLabels[event.type] ?? 'Stock movement')
                    : `Shelf count ${String(event.countedQtyBase)}`}
                  {' · '}
                  {event.qtyBase > 0 ? '+' : ''}
                  {event.qtyBase} units
                  {' · '}
                  {dateTime.format(parseHlc(event.hlc).wallMs)} · Till {event.deviceId}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </GlassPanel>
  );
}
