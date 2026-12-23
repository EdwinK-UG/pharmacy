import type { BackgroundPrintQueue, PrintJobStatus } from '@dawa/print';
import { memo, useEffect, useState } from 'react';
import { isAndroidShell } from '../android-shell.js';
import { Button } from '../ui/components.js';
import { phoneJobWords, stillPrinting } from '../print/phone-printers.js';
import { reprintLastSale, type PrintStatusBarJobs } from './reprint.js';

export type { PrintStatusBarJobs };

export interface PrintStatusBarProps {
  /** The last sale's print jobs (the queue updates these objects as they print). */
  jobs: PrintStatusBarJobs;
  queue: BackgroundPrintQueue;
  /**
   * Writes down the reprint (ADR-034) before it prints. When it throws, nothing is printed and the
   * reason shows on this line.
   */
  onReprint: (jobs: PrintStatusBarJobs) => Promise<void>;
}

/**
 * The last sale's receipt and label status, with Reprint. It follows the print queue itself, so a
 * status change (3 or more per receipt, while the next customer is scanned) re-renders this line
 * only, not the whole Sell screen (review R3-P9). A reprint never opens the cash drawer.
 */
export const PrintStatusBar = memo(function PrintStatusBar({
  jobs,
  queue,
  onReprint,
}: PrintStatusBarProps) {
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [reprintError, setReprintError] = useState<string | null>(null);
  useEffect(() => queue.subscribe(() => setTick((n) => n + 1)), [queue]);
  const statusLabel = (job: PrintJobStatus) => (isAndroidShell() ? phoneJobWords(job) : job.status);
  // On a phone a job can take a while. A reprint now would be written down and not printed.
  const printing = () =>
    isAndroidShell() && (stillPrinting(jobs.receipt) || stillPrinting(jobs.labels));
  const printError = [jobs.receipt, jobs.labels].some((j) => j?.status === 'failed')
    ? ([jobs.receipt, jobs.labels].map((j) => j?.error).find((e) => e) ?? 'Printer problem')
    : null;
  return (
    <span className="flex flex-wrap items-center gap-2 text-xs">
      <span data-testid="print-status" className="font-semibold text-accent-ink">
        Receipt {jobs.receipt.receiptNumber}: {statusLabel(jobs.receipt)}
      </span>
      {jobs.labels && (
        <span data-testid="print-status-labels" className="font-semibold text-accent-ink">
          Labels: {statusLabel(jobs.labels)}
        </span>
      )}
      {(reprintError ?? printError) && (
        <span data-testid="print-error" className="font-medium text-st-expired-ink">
          {reprintError ?? printError}
        </span>
      )}
      {jobs.show && (
        <Button size="sm" variant="ghost" data-testid="print-show" onClick={jobs.show}>
          Show receipt
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        data-testid="print-reprint"
        disabled={busy || printing()}
        onClick={() => {
          if (printing()) return;
          setBusy(true);
          setReprintError(null);
          void reprintLastSale(jobs, queue, onReprint).then((error) => {
            setReprintError(error);
            setBusy(false);
          });
        }}
      >
        Reprint
      </Button>
    </span>
  );
});
