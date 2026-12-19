/**
 * Close-sounding names for Voice Sale suggestions ("banado" for Panadol).
 *
 * Tuned to common speech-to-text slips with Ugandan English: b/p, d/t, g/k, l/r, v/f and s/z
 * swaps, vowel changes, a dropped last consonant or vowel, and an extra last vowel. A phonetic
 * hit is only ever offered as a choice. It is never picked automatically, never overrides the
 * strength or form checks, and adds no sound-alike group.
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
    .replace(/([^aeiou])h/g, '$1');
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

/** True when every spoken word sounds like the matching word of the name. */
export function soundsLike(spoken: string, name: string): boolean {
  const a = wordsOf(spoken);
  const b = wordsOf(name);
  if (!a.length || a.length !== b.length) return false;
  if (a.every((w, i) => w === b[i])) return false; // an exact name is not a sound-alike hit
  return a.every((w, i) => {
    const other = b[i] ?? '';
    if (w === other) return true;
    if (w.length < MIN_LETTERS || other.length < MIN_LETTERS) return false;
    const mine = wordVariants(w);
    return stockVariants(other).some((v) => mine.includes(v));
  });
}

export interface PhoneticName {
  id: string;
  names: readonly string[];
}

/**
 * Up to `limit` product ids whose brand or generic name sounds like the spoken phrase. The
 * caller offers them as choices with a low score, after the ordinary search hits.
 */
export function phoneticCandidates(
  phrase: string,
  products: Iterable<PhoneticName>,
  limit = 3,
): string[] {
  const out: string[] = [];
  if (!phrase.trim()) return out;
  for (const p of products) {
    if (p.names.some((n) => soundsLike(phrase, n))) {
      out.push(p.id);
      if (out.length >= limit) break;
    }
  }
  return out;
}
