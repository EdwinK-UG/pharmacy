import type { DraftInvoiceLine, MatchableProduct } from '@dawa/ingest';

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
  if (
    line.labelProductId &&
    Object.keys(patch).some((field) => field !== 'verified' && field !== 'rowId')
  )
    updated.verified = false;
  return updated;
}

/** One confirmed label belongs only to the same immutable draft revision.
 * A row may have moved while its camera was open, or another edit may have replaced it.
 * Reading the pack does not resolve a cost/quantity issue or authorize posting.
 */
export function applyDeliveryLabel(
  lines: readonly DraftInvoiceLine[],
  target: DraftInvoiceLine,
  pair: { batch: string; iso: string },
  rowId: string,
): DraftInvoiceLine[] {
  return lines.map((row) =>
    row === target
      ? applyLineEdit(row, {
          rowId: row.rowId ?? rowId,
          batchNo: pair.batch,
          expiryDate: pair.iso,
          noBatchOnInvoice: false,
          noExpiry: false,
          verified: false,
        })
      : row,
  );
}

export function productLabel(p: MatchableProduct) {
  return [p.brandName, p.strength, p.dosageForm].filter(Boolean).join(' ');
}

// A pack reading never supplies a price or a quantity. Explicit zero and
// clearing a field must remain distinct through invoice verification.
export function emptyLabelAmounts() {
  return {
    invoicedQty: 0,
    receivedQty: 0,
    freeQty: 0,
    unitCostUgx: 0,
    lineTotalUgx: 0,
    qtyIssue: { raw: '', reason: 'unreadable' as const, parsedAs: 0 },
    costIssue: { raw: '', parsedAs: 0 },
    verified: false,
  };
}
export function labelUnitProblem(
  lines: readonly DraftInvoiceLine[],
  products: readonly MatchableProduct[],
) {
  const byId = new Map(products.map((product) => [product.id, product]));
  const index = lines.findIndex((line) => {
    if (!line.labelProductId) return false;
    const unit = byId
      .get(line.labelProductId)
      ?.units.find((u) => u.level === line.matchedUnitLevel);
    return (
      line.matchedProductId !== line.labelProductId || !unit || unit.baseQty !== line.packBaseQty
    );
  });
  return index < 0
    ? null
    : 'Line ' +
        String(index + 1) +
        ' has a changed product or pack. Check the unit or read the pack again.';
}
