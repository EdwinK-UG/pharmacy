import type { BackgroundPrintQueue, PrintJobStatus } from '@dawa/print';

/** The last sale's print jobs, with the sale they belong to. */
export interface PrintStatusBarJobs {
  saleId: string;
  receipt: PrintJobStatus;
  labels: PrintJobStatus | null;
  /** Phone app: shows the receipt on screen, to share it as a PDF after a printer took it. */
  show?: () => void;
}

/**
 * Reprint: writes it down first, then puts the receipt (and labels) back in the queue. Returns the
 * line to show when it could not be written down, in which case nothing is printed.
 */
export async function reprintLastSale(
  jobs: PrintStatusBarJobs,
  queue: Pick<BackgroundPrintQueue, 'retry'>,
  record: (jobs: PrintStatusBarJobs) => Promise<void>,
): Promise<string | null> {
  try {
    await record(jobs);
  } catch (err) {
    return `Not reprinted: ${err instanceof Error ? err.message : String(err)}`;
  }
  queue.retry(jobs.receipt.id);
  if (jobs.labels) queue.retry(jobs.labels.id);
  return null;
}
