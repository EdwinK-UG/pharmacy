/**
 * Close-sounding names for Voice Sale suggestions ("banado" for Panadol).
 *
 * Tuned to common speech-to-text slips with Ugandan English: b/p, d/t, g/k, l/r, v/f and s/z
 * swaps, vowel changes, a dropped last consonant or vowel, and an extra last vowel.
 * Strength and form checks apply independently of name similarity.
 */

function wordKey(word: string): string {
  const w = word
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z]/g, '')
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/qu/g, 'kw')
    .replace(/x/g, 'ks')
    .replace(/([^aeiou])h/g, '$1')
    // Many speakers drop an r after a vowel ("Coartem" heard as "coatem"). Remove it before
    // another consonant on both sides so either spelling gives the same key.
    .replace(/(?<=[aeiouy])r(?=[^aeiouyr])/g, '');
  const mapped = [...w]
    .map((c) => {
      if ('aeiouy'.includes(c)) return 'a';
      if (c === 'b') return 'p';
      if (c === 'd') return 't';
      if (c === 'g' || c === 'c' || c === 'q') return 'k';
      if (c === 'l') return 'r';
      if (c === 'v') return 'f';
      if (c === 'z') return 's';
      return c;
    })
    .join('');
  // Many speakers drop an r after a vowel ("Coartem" heard as "coatem"). Remove it before
  // another consonant on both sides so either spelling gives the same key.
  return mapped.replace(/(.)\1+/g, '$1');
}

// Only catalogue spellings may be cached. Never retain words from an order.
const variantCache = new Map<string, string[]>();
/** The keys a word may be heard as: as is, or without its last sound. */
function wordVariants(word: string): string[] {
  const key = wordKey(word);
  return key.length > 3 ? [key, key.slice(0, -1)] : [key];
}

function stockVariants(word: string): string[] {
  const cached = variantCache.get(word);
  if (cached) return cached;
  const variants = wordVariants(word);
  if (variantCache.size > 100_000) variantCache.clear();
  variantCache.set(word, variants);
  return variants;
}

const MIN_LETTERS = 4;

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => /[a-z]/.test(w));
}

/** True when two keys differ by at most one inserted, removed or changed sound. */
function withinOneSound(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

// Long names are distinctive enough to allow one more slip ("level satirizine").
const LONG_KEY = 10;

function wordSoundsLike(w: string, other: string): boolean {
  if (w === other) return true;
  if (w.length < MIN_LETTERS || other.length < MIN_LETTERS) return false;
  const mine = wordVariants(w);
  const theirs = stockVariants(other);
  if (theirs.some((v) => mine.includes(v))) return true;
  const [a, b] = [mine[0] ?? '', theirs[0] ?? ''];
  return a.length >= LONG_KEY && b.length >= LONG_KEY && withinOneSound(a, b);
}

/**
 * True when every spoken word sounds like the matching word of the name. Words may also be
 * split or joined differently ("levo cetirizine" or "level satirizine" for Levocetirizine).
 */
export function soundsLike(spoken: string, name: string): boolean {
  const a = wordsOf(spoken);
  const b = wordsOf(name);
  if (!a.length || !b.length) return false;
  if (a.join('') === b.join('')) return false; // an exact name is not a sound-alike hit
  if (a.length === b.length && a.every((w, i) => wordSoundsLike(w, b[i] ?? ''))) return true;
  if (a.length === 1 && b.length === 1) return false;
  return wordSoundsLike(a.join(''), b.join(''));
}

/**
 * True when the spoken words sound like the first words of a longer name
 * ("banado" for "Panadol Advance"). Never true for an exact name.
 */
export function soundsLikeStart(spoken: string, name: string): boolean {
  const a = wordsOf(spoken);
  const b = wordsOf(name);
  if (!a.length || b.length <= a.length) return false;
  return soundsLike(a.join(' '), b.slice(0, a.length).join(' '));
}

/** How closely a spoken phrase sounds like a name: 0 not at all, 2 whole name, 1 its start. */
export function soundScore(spoken: string, name: string): 0 | 1 | 2 {
  if (soundsLike(spoken, name)) return 2;
  return soundsLikeStart(spoken, name) ? 1 : 0;
}

export interface PhoneticName {
  id: string;
  names: readonly string[];
}

/**
 * Up to `limit` product ids whose brand or generic name sounds like the spoken phrase, closest
 * first (a whole-name match before a match on the start of a longer name). The caller offers them
 * with a low score, after the ordinary search hits.
 */
export function phoneticCandidates(
  phrase: string,
  products: Iterable<PhoneticName>,
  limit = 3,
): string[] {
  if (!phrase.trim()) return [];
  const scored: { id: string; score: number; order: number }[] = [];
  let order = 0;
  for (const p of products) {
    const score = Math.max(0, ...p.names.map((n) => soundScore(phrase, n)));
    if (score > 0) scored.push({ id: p.id, score, order: order++ });
  }
  return scored
    .sort((x, y) => y.score - x.score || x.order - y.order)
    .slice(0, limit)
    .map((c) => c.id);
}
