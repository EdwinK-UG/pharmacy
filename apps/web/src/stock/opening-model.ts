import type { ProductCountState } from '@dawa/core';
import type { NdaEntry } from '@dawa/core/nda-dictionary';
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
  | { kind: 'nda'; entry: NdaEntry };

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
export function readExpiry(raw: string, todayIso: string): ExpiryReading {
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

/** Display of an expiry: `MM/YYYY`. */
export function expiryLabel(iso: string): string {
  return `${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}
