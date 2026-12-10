import type { BackgroundPrintQueue, PrintJobStatus } from '@dawa/print';
import { memo, useEffect, useState } from 'react';
import { Button } from '../ui/components.js';

export interface PrintStatusBarProps {
  /** The last sale's print jobs (the queue updates these objects as they print). */
  jobs: { receipt: PrintJobStatus; labels: PrintJobStatus | null };
  queue: BackgroundPrintQueue;
}

/**
 * The last sale's receipt and label status, with Reprint. It follows the print queue itself, so a
 * status change (3 or more per receipt, while the next customer is scanned) re-renders this line
 * only, not the whole Sell screen (review R3-P9).
 */
export const PrintStatusBar = memo(function PrintStatusBar({ jobs, queue }: PrintStatusBarProps) {
  const [, setTick] = useState(0);
  useEffect(() => queue.subscribe(() => setTick((n) => n + 1)), [queue]);
  return (
    <span className="flex flex-wrap items-center gap-2 text-xs">
      <span data-testid="print-status" className="font-semibold text-accent-ink">
        Receipt {jobs.receipt.receiptNumber}: {jobs.receipt.status}
      </span>
      {jobs.labels && (
        <span data-testid="print-status-labels" className="font-semibold text-accent-ink">
          Labels: {jobs.labels.status}
        </span>
      )}
      {[jobs.receipt, jobs.labels].some((j) => j?.status === 'failed') && (
        <span data-testid="print-error" className="font-medium text-st-expired-ink">
          {[jobs.receipt, jobs.labels].map((j) => j?.error).find((e) => e) ?? 'Printer problem'}
        </span>
      )}
      <Button
        size="sm"
        variant="ghost"
        data-testid="print-reprint"
        onClick={() => {
          queue.retry(jobs.receipt.id);
          if (jobs.labels) queue.retry(jobs.labels.id);
        }}
      >
        Reprint
      </Button>
    </span>
  );
});
