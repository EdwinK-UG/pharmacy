// Pure helpers for `pnpm pack:eval`: reading the private truth files, scoring one product, and an
// aggregate-only report. Nothing here prints a file name, a batch number or a product name.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Truth: one JSON file per product, or one file holding an array. Files are read in name order. */
export function loadTruth(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.toLowerCase().endsWith('.json')) {
        const j = JSON.parse(readFileSync(p, 'utf8'));
        for (const e of Array.isArray(j) ? j : [j]) {
          if (e && typeof e === 'object' && Array.isArray(e.images)) out.push(e);
        }
      }
    }
  };
  walk(dir);
  return out;
}

const norm = (s) =>
  String(s ?? '')
    .trim()
    .toUpperCase();
const alnum = (s) => norm(s).replace(/[^A-Z0-9]/g, '');

export function batchExact(truth, suggestion) {
  return !!truth && !!suggestion && norm(truth) === norm(suggestion);
}
/** Same characters ignoring spaces, dashes and slashes. */
export function batchLenient(truth, suggestion) {
  return !!truth && !!suggestion && alnum(truth) === alnum(suggestion);
}
export function expiryMonthMatch(truthYm, suggestionYm) {
  return (
    !!truthYm && !!suggestionYm && String(truthYm).slice(0, 7) === String(suggestionYm).slice(0, 7)
  );
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/** "MM/YYYY", "MM/YY", "MMM YYYY", "DD/MM/YYYY" -> "YYYY-MM", or null. For the MFG-as-expiry check. */
export function monthOfRaw(raw) {
  if (!raw) return null;
  const s = String(raw).toUpperCase();
  let m = /(20\d{2})\s*[/.-]\s*(\d{1,2})(?!\d)/.exec(s);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
  m = /(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{4})/.exec(s);
  if (m) {
    // day first (Uganda); month first only when the middle part cannot be a month (06/30/2027)
    const monthFirst = Number(m[2]) > 12 && Number(m[1]) <= 12;
    return `${m[3]}-${(monthFirst ? m[1] : m[2]).padStart(2, '0')}`;
  }
  m = /(\d{1,2})[\s\-./]*([A-Z]{3})[A-Z]*[\s\-./']*(\d{4})/.exec(s);
  if (m && MONTHS.includes(m[2]))
    return `${m[3]}-${String(MONTHS.indexOf(m[2]) + 1).padStart(2, '0')}`;
  m = /(\d{1,2})\s*[/.-]\s*(\d{4}|\d{2})(?!\d)/.exec(s);
  if (m) return `${m[2].length === 2 ? `20${m[2]}` : m[2]}-${m[1].padStart(2, '0')}`;
  m = /([A-Z]{3})[A-Z]*[\s\-./']*(\d{4}|\d{2})(?!\d)/.exec(s);
  if (m && MONTHS.includes(m[1])) {
    return `${m[2].length === 2 ? `20${m[2]}` : m[2]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0')}`;
  }
  return null;
}

const words = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length >= 3);

/**
 * Does a suggested product (brand + strength) name the truth product? The brand's words must all be in
 * the truth name, or the truth name's first word must be the brand's first word. Strength digits, when
 * both have them, must agree.
 */
export function productMatches(truthProduct, brand, strengthText) {
  const t = words(truthProduct);
  const b = words(brand);
  if (t.length === 0 || b.length === 0) return false;
  const brandIn = b.every((w) => t.includes(w)) || t[0] === b[0];
  if (!brandIn) return false;
  const digits = (x) => (String(x ?? '').match(/\d+(?:\.\d+)?/g) ?? []).join(',');
  const ts = digits(truthProduct);
  const ss = digits(strengthText);
  return !ts || !ss || ts.split(',').some((d) => ss.split(',').includes(d));
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

const rate = (num, den) => (den === 0 ? null : num / den);
const MIN_GROUP = 3;

/** results: one per product {batchTruth, batchExact, batchLenient, expiryTruth, expiryMonth, ...} */
export function aggregate(results, photoMs, extras = {}) {
  const sum = (arr, f) => arr.reduce((n, r) => n + (f(r) ? 1 : 0), 0);
  const withBatch = results.filter((r) => r.hasBatchTruth);
  const withExpiry = results.filter((r) => r.hasExpiryTruth);
  const withProduct = results.filter((r) => r.hasProductTruth);
  const ms = [...photoMs].sort((a, b) => a - b);
  const group = (key) => {
    const g = new Map();
    for (const r of results) {
      const k = r[key] || 'unknown';
      g.set(k, [...(g.get(k) ?? []), r]);
    }
    const out = {};
    let other = [];
    for (const [k, rs] of [...g.entries()].sort()) {
      if (rs.length >= MIN_GROUP) out[k] = groupStats(rs);
      else other = other.concat(rs);
    }
    if (other.length > 0) out[`other (groups under ${String(MIN_GROUP)})`] = groupStats(other);
    return out;
  };
  const groupStats = (rs) => ({
    products: rs.length,
    batchExact: rate(
      sum(
        rs.filter((r) => r.hasBatchTruth),
        (r) => r.batchExact,
      ),
      rs.filter((r) => r.hasBatchTruth).length,
    ),
    expiryMonth: rate(
      sum(
        rs.filter((r) => r.hasExpiryTruth),
        (r) => r.expiryMonth,
      ),
      rs.filter((r) => r.hasExpiryTruth).length,
    ),
  });
  return {
    products: results.length,
    photos: photoMs.length,
    unreadablePhotos: extras.unreadable ?? 0,
    externalRequests: extras.externalRequests ?? 0,
    batch: {
      withTruth: withBatch.length,
      exactMatchRate: rate(
        sum(withBatch, (r) => r.batchExact),
        withBatch.length,
      ),
      lenientMatchRate: rate(
        sum(withBatch, (r) => r.batchLenient),
        withBatch.length,
      ),
      suggestedAny: rate(
        sum(withBatch, (r) => r.batchSuggested),
        withBatch.length,
      ),
      wrongWhenSuggested: rate(
        sum(withBatch, (r) => r.batchSuggested && !r.batchLenient),
        sum(withBatch, (r) => r.batchSuggested),
      ),
    },
    expiry: {
      withTruth: withExpiry.length,
      monthMatchRate: rate(
        sum(withExpiry, (r) => r.expiryMonth),
        withExpiry.length,
      ),
      suggestedAny: rate(
        sum(withExpiry, (r) => r.expirySuggested),
        withExpiry.length,
      ),
      wrongWhenSuggested: rate(
        sum(withExpiry, (r) => r.expirySuggested && !r.expiryMonth),
        sum(withExpiry, (r) => r.expirySuggested),
      ),
      mfgTakenAsExpiry: sum(results, (r) => r.mfgAsExpiry),
    },
    product: {
      withTruth: withProduct.length,
      top1: rate(
        sum(withProduct, (r) => r.productTop1),
        withProduct.length,
      ),
      top3: rate(
        sum(withProduct, (r) => r.productTop3),
        withProduct.length,
      ),
    },
    timePerPhotoMs: {
      mean: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null,
      median: percentile(ms, 50),
      p95: percentile(ms, 95),
      max: ms.length ? ms[ms.length - 1] : null,
    },
    byPrintMethod: group('printMethod'),
    byLegibility: group('legibility'),
  };
}

const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);

export function formatReport(a) {
  const L = [];
  L.push('PACK READER EVALUATION (aggregate only)');
  L.push(
    `products: ${a.products}   photos read: ${a.photos}   unreadable: ${a.unreadablePhotos}   external requests: ${a.externalRequests}`,
  );
  L.push('');
  L.push(
    `batch   exact match ${pct(a.batch.exactMatchRate)}  (lenient ${pct(a.batch.lenientMatchRate)})  of ${a.batch.withTruth}`,
  );
  L.push(
    `        suggested something ${pct(a.batch.suggestedAny)}   wrong when suggested ${pct(a.batch.wrongWhenSuggested)}`,
  );
  L.push(`expiry  month match ${pct(a.expiry.monthMatchRate)}  of ${a.expiry.withTruth}`);
  L.push(
    `        suggested something ${pct(a.expiry.suggestedAny)}   wrong when suggested ${pct(a.expiry.wrongWhenSuggested)}   MFG taken as expiry: ${a.expiry.mfgTakenAsExpiry}`,
  );
  L.push(
    `product top-1 ${pct(a.product.top1)}   top-3 ${pct(a.product.top3)}  of ${a.product.withTruth}`,
  );
  const t = a.timePerPhotoMs;
  L.push(
    `time per photo: mean ${t.mean ?? 'n/a'} ms, median ${t.median ?? 'n/a'}, p95 ${t.p95 ?? 'n/a'}, max ${t.max ?? 'n/a'}`,
  );
  for (const [title, g] of [
    ['print method', a.byPrintMethod],
    ['legibility', a.byLegibility],
  ]) {
    L.push('');
    L.push(`by ${title} (groups of ${MIN_GROUP}+ only):`);
    for (const [k, s] of Object.entries(g)) {
      L.push(
        `  ${k.padEnd(28)} n=${String(s.products).padEnd(3)} batch ${pct(s.batchExact).padStart(6)}  expiry ${pct(s.expiryMonth).padStart(6)}`,
      );
    }
  }
  return L.join('\n');
}
