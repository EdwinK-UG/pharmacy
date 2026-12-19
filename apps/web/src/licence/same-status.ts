import type { LicenceStatus } from '@dawa/licensing';

/** Structural equality for plain data (what a licence status holds: strings, numbers, arrays, objects). */
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameData(v, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  const rb = b as Record<string, unknown>;
  const ra = a as Record<string, unknown>;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(rb, k) && sameData(ra[k], rb[k]));
}

/**
 * The licence status to keep after a refresh: the previous object when nothing in it changed, so
 * the once-a-minute check does not re-render every screen that reads the licence (review R3-P9).
 */
export function keepLicenceStatus(
  prev: LicenceStatus | null,
  next: LicenceStatus | null,
): LicenceStatus | null {
  return prev !== null && next !== null && sameData(prev, next) ? prev : next;
}
