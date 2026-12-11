import type { DraftInvoiceLine } from '@dawa/ingest';

/**
 * One edit to a receiving line. The line total follows qty x price. A value the clerk types in a
 * cell the reader could not read is the clerk's answer, so that cell's hold is cleared, even when
 * the typed value is the same 0 the reader put there (PR #170 review: a Free "-" that was 0 must
 * be clearable by typing 0).
 */
export function applyLineEdit(
  line: DraftInvoiceLine,
  patch: Partial<DraftInvoiceLine>,
): DraftInvoiceLine {
  const updated = { ...line, ...patch };
  if (patch.invoicedQty !== undefined || patch.unitCostUgx !== undefined) {
    updated.lineTotalUgx = updated.invoicedQty * updated.unitCostUgx;
  }
  if (patch.invoicedQty !== undefined && patch.qtyIssue === undefined) updated.qtyIssue = null;
  if (patch.freeQty !== undefined && patch.freeQtyIssue === undefined) updated.freeQtyIssue = null;
  if (patch.unitCostUgx !== undefined && patch.costIssue === undefined) updated.costIssue = null;
  return updated;
}
