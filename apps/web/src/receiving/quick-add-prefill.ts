import type { QuickAddProductInput } from '@dawa/core';
import type { DraftInvoiceLine } from '@dawa/ingest';
import type { QuickAddPrefill } from '../components/QuickAddProductModal.js';

// What Receive hands to Quick Add when a line has no catalogue product yet. Every field is a
// SUGGESTION taken from what the invoice already says; the user checks and edits it. Nothing
// clinical is inferred: no generic, strength, dosage form, regulatory class or price.

/** The part of a saved Quick Add the Receive line needs to be matched to the new product. */
export interface QuickAddSaved {
  productId: string;
  units: ReadonlyArray<{ level: string; baseQty: number }>;
}

export function buildQuickAddPrefill(
  line: Pick<DraftInvoiceLine, 'description' | 'packBaseQty' | 'gtin'>,
): QuickAddPrefill {
  const prefill: QuickAddPrefill = {};
  const name = line.description.replace(/\s+/g, ' ').trim();
  if (name) prefill.brandName = name;
  // A pack of 1 (or an unreadable pack) says nothing: leave the modal's own default.
  if (Number.isSafeInteger(line.packBaseQty) && line.packBaseQty > 1) {
    prefill.packBaseQty = line.packBaseQty;
  }
  const gtin = line.gtin?.trim();
  if (gtin) prefill.barcode = gtin;
  return prefill;
}

/**
 * The patch that matches a Receive line to the product it just created: the unit level whose size
 * equals the line's pack (same rule as choosing a product by hand), else the first unit level.
 */
export function matchPatchForNewProduct(
  line: Pick<DraftInvoiceLine, 'packBaseQty'>,
  saved: QuickAddSaved,
): {
  matchedProductId: string;
  matchedUnitLevel: string | null;
  matchSource: 'manual';
} {
  const unit = saved.units.find((u) => u.baseQty === line.packBaseQty) ?? saved.units[0];
  return {
    matchedProductId: saved.productId,
    matchedUnitLevel: unit?.level ?? null,
    matchSource: 'manual',
  };
}

export function savedFromQuickAdd(
  productId: string,
  input: Pick<QuickAddProductInput, 'units'>,
): QuickAddSaved {
  return {
    productId,
    units: input.units.map((u) => ({ level: u.level, baseQty: u.baseQty })),
  };
}
