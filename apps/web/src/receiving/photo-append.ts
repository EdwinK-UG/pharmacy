import type { CellConfidence, DraftInvoice, DraftInvoiceLine } from '@dawa/ingest';

/**
 * Adds the lines of a newly read photo page to the invoice on screen. Pure, and always applied to
 * the CURRENT draft (a functional state update): OCR of a page takes seconds, and the clerk may
 * have corrected, ticked or removed lines meanwhile; those edits must survive.
 */
export function appendPhotoPageLines(
  current: DraftInvoice,
  added: readonly DraftInvoiceLine[],
  declaredTotalUgx: number | null,
): DraftInvoice {
  const base = current.lines.length;
  const lines = [...current.lines, ...added.map((l, i) => ({ ...l, lineIndex: base + i }))];
  const subtotalUgx = lines.reduce((sum, l) => sum + l.lineTotalUgx, 0);
  return {
    ...current,
    lines,
    subtotalUgx,
    totalUgx: declaredTotalUgx ?? subtotalUgx - current.discountUgx + current.taxUgx,
  };
}

/** Confidences of the lines a page added (`lineIndex >= firstNew`), renumbered to start at `base`. */
export function newPageConfidences(
  all: readonly CellConfidence[],
  firstNew: number,
  base: number,
): CellConfidence[] {
  return all
    .filter((c) => c.lineIndex >= firstNew)
    .map((c) => ({ ...c, lineIndex: c.lineIndex - firstNew + base }));
}

/** Confidences after line `index` was removed: its own are dropped, the lines below move up one. */
export function dropLineConfidences(
  all: readonly CellConfidence[],
  index: number,
): CellConfidence[] {
  return all
    .filter((c) => c.lineIndex !== index)
    .map((c) => (c.lineIndex > index ? { ...c, lineIndex: c.lineIndex - 1 } : c));
}
