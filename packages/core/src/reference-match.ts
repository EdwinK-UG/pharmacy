import {
  looksLikeConsumable,
  searchNonDrug,
  words,
  type NonDrugItem,
} from './non-drug-dictionary.js';
import { mapDosageForm, type NdaEntry } from './nda-dictionary.js';

/**
 * Candidate matching for a line read from an invoice or a pack (P1b, used by the reader in
 * `packages/ingest`). Given the description as read (possibly misspelled or cut short)
 * plus strength, form and pack hints, it returns RANKED candidates with a score.
 *
 * Rules the caller must keep (REVIEW_GUIDE, product owner):
 *  - the catalogue and the supplier's learned aliases are tried FIRST; this is only for what they
 *    did not match;
 *  - candidates are SUGGESTIONS the person confirms: nothing here may match a line by itself;
 *  - it is about the NAME only: it never reads or sets a quantity, a batch or a price;
 *  - a line that looks like a consumable (cannula, syringe, gloves ...) gets consumable candidates,
 *    never an NDA drug.
 *
 * Wired into `matchInvoiceLine` (`packages/ingest`, P2a): catalogue products and learned supplier
 * aliases are tried first; only a line they leave unsettled gets these as suggestions.
 */

export interface LineHints {
  /** As read, e.g. "500mg" or "125 mg/5 ml". */
  strength?: string | null;
  /** As read, e.g. "TABS", "syr", "tablet". */
  form?: string | null;
  /** Base units in the pack, when the line says it (10x10 = 100). */
  packBaseQty?: number | null;
}

export type Candidate =
  | { source: 'nda'; score: number; entry: NdaEntry }
  | { source: 'non_drug'; score: number; item: NonDrugItem };

const FORM_WORDS = new Map<string, string>([
  ['tab', 'tablet'],
  ['tabs', 'tablet'],
  ['tablet', 'tablet'],
  ['tablets', 'tablet'],
  ['cap', 'capsule'],
  ['caps', 'capsule'],
  ['capsule', 'capsule'],
  ['capsules', 'capsule'],
  ['syr', 'syrup'],
  ['syrup', 'syrup'],
  ['susp', 'suspension'],
  ['suspension', 'suspension'],
  ['inj', 'injection'],
  ['injection', 'injection'],
  ['amp', 'injection'],
  ['vial', 'injection'],
  ['cream', 'cream'],
  ['oint', 'ointment'],
  ['ointment', 'ointment'],
  ['gel', 'gel'],
  ['drops', 'drops'],
  ['inhaler', 'inhaler'],
  ['supp', 'suppository'],
  ['suppository', 'suppository'],
]);

const STOP = new Set([
  'for',
  'and',
  'the',
  'of',
  'with',
  'in',
  'ip',
  'bp',
  'usp',
  'mg',
  'mcg',
  'ml',
  'g',
  'iu',
  'x',
]);

function isNumeric(w: string): boolean {
  return /^\d/.test(w);
}

/** `500mg`, `125mg/5ml` -> the numbers and units in order, joined: "500mg", "125mg5ml". */
export function strengthKey(text: string | null | undefined): string {
  if (!text) return '';
  return (
    text
      .toLowerCase()
      .match(/\d+(?:\.\d+)?\s*(?:mg|mcg|µg|ug|g|ml|iu|%)?/g)
      ?.map((m) => m.replace(/\s+/g, ''))
      .join('') ?? ''
  );
}

function editDistanceWithin(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const v = Math.min(
        (prev[j] ?? 0) + 1,
        (cur[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length] ?? max + 1;
}

/** How well one typed word matches one register word: 1 exact, less for a cut-short or misspelt word. */
function tokenScore(t: string, w: string): number {
  if (t === w) return 1;
  if (t.length >= 3 && w.startsWith(t)) return 0.8; // cut short ("coarte")
  if (t.length >= 4 && editDistanceWithin(t, w, 1) <= 1) return 0.85; // one slip ("pandol")
  if (t.length >= 7 && editDistanceWithin(t, w, 2) <= 2) return 0.7;
  return 0;
}

interface Prepared {
  entry: NdaEntry;
  nameWords: string[];
  strength: string;
}

const cache = new WeakMap<readonly NdaEntry[], Prepared[]>();

function prepare(entries: readonly NdaEntry[]): Prepared[] {
  let p = cache.get(entries);
  if (!p) {
    p = entries.map((entry) => ({
      entry,
      nameWords: [
        ...new Set(
          [...words(entry.brand), ...words(entry.generic)].filter(
            (w) => !isNumeric(w) && !STOP.has(w),
          ),
        ),
      ],
      strength:
        strengthKey(entry.strengthText) ||
        strengthKey(`${entry.strengthValue ?? ''}${entry.strengthUnit ?? ''}`),
    }));
    cache.set(entries, p);
  }
  return p;
}

/** The form named in the hint or the description ("TABS" -> tablet), or null. */
export function formFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  for (const w of words(text)) {
    const f = FORM_WORDS.get(w);
    if (f) return f;
  }
  return mapDosageForm(text);
}

export interface RankOptions {
  limit?: number;
  /** Candidates scoring below this are dropped (default 0.45). */
  minScore?: number;
}

/**
 * Ranked candidates for one line. A consumable-looking line gets items from the non-drug list
 * (`source: 'non_drug'`) and NO NDA drug; any other line gets NDA entries (`source: 'nda'`).
 */
export function rankCandidates(
  description: string,
  entries: readonly NdaEntry[],
  hints: LineHints = {},
  options: RankOptions = {},
): Candidate[] {
  const limit = options.limit ?? 5;
  const minScore = options.minScore ?? 0.45;
  if (looksLikeConsumable(description)) {
    return searchNonDrug(description, limit, { partial: true }).map((h) => ({
      source: 'non_drug' as const,
      score: h.score,
      item: h.item,
    }));
  }
  const all = words(description);
  const nameTokens = all.filter(
    (w) => w.length >= 3 && !isNumeric(w) && !STOP.has(w) && !FORM_WORDS.has(w),
  );
  if (nameTokens.length === 0) return [];
  const wantStrength = strengthKey(hints.strength) || strengthKey(description);
  const wantForm = formFromText(hints.form) ?? formFromText(description);
  const out: Candidate[] = [];
  for (const p of prepare(entries)) {
    let covered = 0;
    for (const t of nameTokens) {
      let best = 0;
      for (const w of p.nameWords) {
        const s = tokenScore(t, w);
        if (s > best) best = s;
        if (best === 1) break;
      }
      covered += best;
    }
    if (covered === 0) continue;
    const queryCoverage = covered / nameTokens.length;
    const brandWords = words(p.entry.brand).filter((w) => !isNumeric(w) && !STOP.has(w));
    const brandHit = brandWords.filter((w) => nameTokens.some((t) => tokenScore(t, w) > 0)).length;
    const brandCoverage = brandWords.length === 0 ? 0 : brandHit / brandWords.length;
    // A perfect name alone scores 0.85; the hints (strength, form, pack) can add the rest.
    let score = 0.65 * queryCoverage + 0.2 * brandCoverage;
    if (wantStrength && p.strength)
      score += wantStrength === p.strength || p.strength.includes(wantStrength) ? 0.15 : -0.15;
    if (wantForm && p.entry.form) score += wantForm === p.entry.form ? 0.1 : -0.1;
    if (
      hints.packBaseQty &&
      p.entry.packs.some(
        (k) =>
          k.totalBase === hints.packBaseQty ||
          k.levels.some((l) => l.baseQty === hints.packBaseQty),
      )
    ) {
      score += 0.05;
    }
    score = Math.max(0, Math.min(1, score));
    if (score >= minScore)
      out.push({ source: 'nda', score: Math.round(score * 1000) / 1000, entry: p.entry });
  }
  return out
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.source === 'nda' && b.source === 'nda' ? a.entry.nda.localeCompare(b.entry.nda) : 0),
    )
    .slice(0, limit);
}
