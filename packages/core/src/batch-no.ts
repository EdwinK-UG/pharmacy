/**
 * Batch / lot number rules, shared by the invoice reader (@dawa/ingest re-exports them) and the
 * receiving guard (a goods received note that adds to an existing batch, ADR-022).
 */

/**
 * Matches an invoice label prefix in front of a batch number. A prefix is stripped only when it
 * is unambiguous, so a real batch that merely starts with the letters (`BN2301`, `LOT42`,
 * `BATCH7`) is never mangled:
 *  - an explicit "No" form (`Batch No`, `Lot No.`, `B.No`, `B No`, `B/N`), or
 *  - a bare `BN` / `Batch` / `Lot` followed by at least one separator (space, `.`, `:`, `#`, `-`).
 */
const BATCH_PREFIX_RE =
  /^(?:(?:BATCH|LOT)\s*NO(?![A-Z])|B[.\s]\s*NO(?![A-Z])|B\/N)\.?[\s:#-]*|^(?:BATCH|LOT|BN)[\s.:#-]+/i;

/**
 * Normalises batch / lot numbers: strips an unambiguous invoice label (`B.No`, `Batch No.`, `Lot `,
 * `BN:`, `Batch #`), removes whitespace and upper-cases. A bare leading `BN` / `LOT` / `BATCH`
 * that is part of the real number (`BN2301`) is kept.
 */
export function normalizeBatchNo(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(BATCH_PREFIX_RE, '');
  // A label with nothing after it ("BN:") is not a batch number; fall back to the literal text.
  const base = stripped.trim() === '' ? trimmed : stripped;
  return base.replace(/\s+/g, '').toUpperCase();
}

/**
 * Comparison key for batch numbers: `normalizeBatchNo` plus removal of every non-alphanumeric
 * character, so case, spacing and dash/dot/slash differences (`ab-12`, `AB 12`, `AB12`) compare
 * equal. Use this on BOTH sides of every batch comparison (scanned vs. typed vs. stored).
 */
export function batchNoKey(raw: string | null | undefined): string {
  if (raw == null) return '';
  return normalizeBatchNo(raw).replace(/[^A-Z0-9]/g, '');
}

/** True when both batch numbers are non-empty and equal under `batchNoKey`. */
export function batchNosEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = batchNoKey(a);
  return ka !== '' && ka === batchNoKey(b);
}
