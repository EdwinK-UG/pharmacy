import { expiryText, NO_EXPIRY_DATE, type ProductCountState } from '@dawa/core';
import type { NdaEntry, NonDrugItem } from '@dawa/core/reference';
import { normalizeExpiry } from '@dawa/ingest';

/** Pure rules of the opening-count screen (tested without a browser). */

/** Letters and digits only, lower case: "Amoxyl 500mg" and "AMOXYL-500 MG" compare equal. */
export function nameKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export interface CatalogueMatch {
  productId: string;
  brandName: string;
  strengthLabel: string;
}

export type Suggestion =
  | { kind: 'product'; productId: string; brandName: string; strengthLabel: string }
  | { kind: 'nda'; entry: NdaEntry }
  | { kind: 'non_drug'; item: NonDrugItem };

/**
 * Suggestions under the search box: what the shop already sells first, then register entries that
 * are NOT yet in the catalogue (matched by NDA number, else by brand and strength), so the same
 * medicine is never offered twice.
 */
export function mergeSuggestions(
  catalogue: readonly CatalogueMatch[],
  nda: readonly NdaEntry[],
  known: { ndaNumbers: ReadonlySet<string> },
  limit = 8,
  nonDrug: readonly NonDrugItem[] = [],
): Suggestion[] {
  const keys = new Set(catalogue.map((c) => nameKey(`${c.brandName}${c.strengthLabel}`)));
  const brandKeys = new Set(catalogue.map((c) => nameKey(c.brandName)));
  const out: Suggestion[] = catalogue.map((c) => ({
    kind: 'product' as const,
    productId: c.productId,
    brandName: c.brandName,
    strengthLabel: c.strengthLabel,
  }));
  for (const e of nda) {
    if (known.ndaNumbers.has(e.nda)) continue;
    const k = nameKey(`${e.brand}${e.strengthText}`);
    if (keys.has(k) || (e.strengthText === '' && brandKeys.has(nameKey(e.brand)))) continue;
    out.push({ kind: 'nda', entry: e });
  }
  for (const item of nonDrug) {
    // Already in the shop's catalogue under that name: offer the product, not a second copy.
    if (brandKeys.has(nameKey(item.name))) continue;
    out.push({ kind: 'non_drug', item });
  }
  return out.slice(0, limit);
}

/** A whole number above zero, or null. */
export function parseQty(raw: string): number | null {
  const t = raw.trim();
  if (!/^\d{1,9}$/.test(t)) return null;
  const n = Number(t);
  return n > 0 ? n : null;
}

/** A whole UGX amount, or null when blank (cost is optional); NaN-safe. */
export function parseOptionalUgx(raw: string): number | null | 'bad' {
  const t = raw.replace(/[,\s]/g, '');
  if (t === '') return null;
  if (!/^\d{1,12}$/.test(t)) return 'bad';
  return Number(t);
}

export interface ExpiryReading {
  /** `YYYY-MM-DD` (month end when only a month was typed), or null. */
  iso: string | null;
  /** What to tell the person; null when the date is fine. */
  problem: string | null;
  /** A real date that has already passed: it is counted but cannot be sold. */
  expired: boolean;
}

/** Reads "06/2028", "6/28", "2028-06" or a full date. Expiry is REQUIRED (FEFO and the expiry blocks need it). */
export function readExpiry(raw: string, todayIso: string, noExpiry = false): ExpiryReading {
  // Only a non-medicine may have none: the screen offers "No expiry" for those, the core insists.
  if (noExpiry) return { iso: NO_EXPIRY_DATE, problem: null, expired: false };
  const t = raw.trim();
  if (!t)
    return { iso: null, problem: 'Expiry is required: read it from the pack.', expired: false };
  const iso = normalizeExpiry(t);
  if (!iso)
    return {
      iso: null,
      problem: 'Type the expiry as MM/YYYY, for example 06/2028.',
      expired: false,
    };
  return { iso, problem: null, expired: iso < todayIso };
}

/** What to say before a product is counted when the system already holds some of it. */
export function doubleCountWarning(
  state: ProductCountState,
  editingEntryId: string | null,
): string | null {
  const others = state.counted.filter((c) => c.entryId !== editingEntryId);
  if (others.length > 0) {
    const where = others
      .map(
        (c) =>
          `${String(c.unitQty)} ${c.unitLevel}${c.sectionLabel ? ` in ${c.sectionLabel}` : ''}`,
      )
      .join(', ');
    return `Already counted: ${where}. Add this only if it is a different shelf, batch or expiry.`;
  }
  if (state.onHandBase > 0) {
    return `The system already holds ${String(state.onHandBase)} of this (a delivery or an earlier count). Counting adds to it.`;
  }
  return null;
}

/** Show the day whenever dropping it could change the saved expiry. */
export function expiryLabel(iso: string): string {
  if (iso !== NO_EXPIRY_DATE && /^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const next = new Date(iso + 'T00:00:00Z');
    next.setUTCDate(next.getUTCDate() + 1);
    if (next.getUTCDate() !== 1) return editableExpiry(iso);
  }
  return expiryText(iso);
}

// Storage holds ISO dates without a precision bit. An edit must retain every day.
export function editableExpiry(iso: string) {
  return iso.split('-').reverse().join('/');
}

/** One confirmed reading supersedes all previous barcode and photo suggestions. */
export function confirmedCountFields({ batch, expiry }: { batch: string; expiry: string }) {
  return {
    batch,
    expiry,
    noExpiry: false,
    batchFromPack: false,
    expiryFromPack: false,
    batchFromPhoto: false,
    expiryFromPhoto: false,
    packGuessed: false,
  };
}
