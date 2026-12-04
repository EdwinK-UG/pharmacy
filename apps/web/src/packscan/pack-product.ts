import type { OcrLine } from './pack-extract.js';

/**
 * Suggests the PRODUCT from the text on the front of a pack: the shop's own catalogue first, then
 * the NDA register, ranked by how much of the candidate's name (and its strength) is printed on the
 * pack. A suggestion only: the clerk picks, and nothing is created or changed here.
 */

export interface ProductCandidate {
  kind: 'product' | 'nda';
  /** Catalogue product id, or the NDA registration number. */
  id: string;
  brand: string;
  generic: string;
  /** "500 mg", "500mg/5ml"; empty when unknown. */
  strengthText: string;
}

export interface ProductSuggestion extends ProductCandidate {
  /** 0..1 */
  score: number;
}

export interface ProductSearchDeps {
  searchCatalogue(query: string, limit: number): Promise<ProductCandidate[]>;
  searchNda(query: string, limit: number): Promise<ProductCandidate[]>;
}

const STOP = new Set([
  'tablets',
  'tablet',
  'tabs',
  'capsules',
  'capsule',
  'caps',
  'syrup',
  'suspension',
  'injection',
  'cream',
  'each',
  'contains',
  'contain',
  'store',
  'keep',
  'below',
  'above',
  'dry',
  'place',
  'children',
  'reach',
  'out',
  'the',
  'and',
  'for',
  'use',
  'only',
  'batch',
  'exp',
  'mfg',
  'date',
  'dosage',
  'manufactured',
  'made',
  'ltd',
  'limited',
  'pharma',
  'pharmaceuticals',
  'laboratories',
  'uganda',
  'kenya',
  'india',
  'film',
  'coated',
  'tablets',
  'usp',
  'bp',
  'ip',
]);

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t));
}

/** "500 mg" and "500MG" both become "500mg"; "5 ml" "5ml". */
export function strengthsIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text
    .toLowerCase()
    .matchAll(/(\d+(?:[.,]\d+)?)\s?(mg|mcg|µg|g|ml|iu|%)(?![a-z])/g)) {
    out.add(`${(m[1] ?? '').replace(',', '.')}${m[2] === 'µg' ? 'mcg' : (m[2] ?? '')}`);
  }
  return out;
}

function close(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 5 || b.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  // one substitution, insertion or deletion
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** How much of the candidate is on the pack, 0..1. */
export function scoreCandidate(ocrText: string, c: ProductCandidate): number {
  const packWords = words(ocrText);
  const brandWords = [...new Set(words(c.brand))];
  const nameWords = [...new Set([...brandWords, ...words(c.generic)])];
  if (nameWords.length === 0) return 0;
  const exact = (w: string): boolean => packWords.includes(w);
  const fuzzy = (w: string): boolean =>
    packWords.some((p) => close(p, w) || (w.length >= 5 && p.startsWith(w)));
  const brandExactHits = brandWords.filter(exact).length;
  let hit = 0;
  let weight = 0;
  for (const w of nameWords) {
    const isBrand = brandWords.includes(w);
    // The brand is what the pack shouts. A variant name ("Panadol Advance") that has one exact brand
    // word on the pack is only lightly penalised for its extra word.
    const wt = isBrand ? (brandExactHits > 0 && !exact(w) ? 1 : 2) : 1;
    weight += wt;
    if (exact(w)) hit += wt;
    else if (fuzzy(w)) hit += wt * 0.5; // a one-letter slip: possible, but not the same name
  }
  let score = (hit / weight) * 0.8;
  const want = strengthsIn(c.strengthText);
  const have = strengthsIn(ocrText);
  if (want.size > 0 && have.size > 0) {
    const same = [...want].some((s) => have.has(s));
    score = same ? score + 0.2 : score * 0.5; // the wrong strength is a different product
  }
  // A product whose "brand" is only the generic name ("Diclofenac Tablets BP") is the weakest kind
  // of match: a named brand printed on the pack beats it.
  const genericWords = new Set(words(c.generic));
  if (brandWords.length > 0 && brandWords.every((w) => genericWords.has(w))) score *= 0.85;
  return Math.min(1, score);
}

/** Lines of the front of the pack worth searching with: not batch / expiry rows. */
export function productQueries(lines: readonly OcrLine[]): string[] {
  const texts = [...lines]
    .sort((a, b) => b.height - a.height) // the big print first: the brand
    .map((l) => l.text.trim())
    .filter(
      (t) =>
        /[A-Za-z]{4,}/.test(t) &&
        !/\b(?:B\.?\s?NO|BATCH|LOT|EXP|MFG|MFD|MANUFACTUR)/i.test(t) &&
        !/^\W*(?:store|keep|each|contains)/i.test(t),
    );
  const out: string[] = [];
  for (const t of texts.slice(0, 5)) out.push(t);
  if (texts.length >= 2) out.push(`${texts[0] ?? ''} ${texts[1] ?? ''}`);
  return [...new Set(out)].slice(0, 6);
}

/** Top suggestions (best first), the shop's catalogue before the NDA register at similar scores. */
export async function suggestProducts(
  lines: readonly OcrLine[],
  deps: ProductSearchDeps,
  opts: { min?: number; limit?: number } = {},
): Promise<ProductSuggestion[]> {
  const min = opts.min ?? 0.4;
  const limit = opts.limit ?? 3;
  const ocrText = lines.map((l) => l.text).join(' ');
  const queries = productQueries(lines);
  const seen = new Map<string, ProductCandidate>();
  for (const q of queries) {
    const [cat, nda] = await Promise.all([
      deps.searchCatalogue(q, 8).catch(() => [] as ProductCandidate[]),
      deps.searchNda(q, 8).catch(() => [] as ProductCandidate[]),
    ]);
    for (const c of [...cat, ...nda]) seen.set(`${c.kind}:${c.id}`, c);
  }
  const scored = [...seen.values()]
    .map((c) => ({ ...c, score: scoreCandidate(ocrText, c) + (c.kind === 'product' ? 0.05 : 0) }))
    .filter((c) => c.score >= min)
    .sort((a, b) => b.score - a.score);
  // The same medicine in the catalogue hides its NDA twin.
  const out: ProductSuggestion[] = [];
  const keys = new Set<string>();
  for (const c of scored) {
    const k = `${c.brand}|${[...strengthsIn(c.strengthText)].join(',')}`.toLowerCase();
    if (keys.has(k)) continue;
    keys.add(k);
    out.push({ ...c, score: Math.min(1, c.score) });
    if (out.length >= limit) break;
  }
  return out;
}
