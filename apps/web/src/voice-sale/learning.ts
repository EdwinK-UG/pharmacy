/**
 * What Voice sale learns on this computer (Edwin, 19 Dec 2026).
 *
 * - Heard name -> product: when a dispenser keeps or changes a product for a misheard or
 *   partial name, the same heard name ranks that product first next time.
 * - Bare counts: which unit each person means by "two Panadol" (tablets or strips).
 *
 * Kept per person first, then for everyone on this computer. Only the heard medicine-name
 * words (normalised, at most four words), product ids, unit levels and counts are stored in
 * this browser's local storage. Never audio, whole transcripts, quantities or patient words.
 * Not synced. The owner can clear it on the Voice sale owner screen.
 */

const STORAGE_KEY = 'dawa.voiceSale.learning.v1';
export const VOICE_LEARNING_EVENT = 'dawa:voice-sale-learning';
const SHARED = 'shared';
const MAX_PHRASES_PER_SCOPE = 500;
const MAX_PRODUCTS_PER_SCOPE = 2000;
/** A bare-count unit is used only after it was confirmed this many times, and more than any other. */
const MIN_UNIT_CONFIRMATIONS = 2;

type Counts = Record<string, number>;
interface LearningData {
  v: 1;
  /** scope -> heard phrase -> product id -> times chosen */
  names: Record<string, Record<string, Counts>>;
  /** scope -> product id -> unit level -> times confirmed for a bare count */
  units: Record<string, Record<string, Counts>>;
}

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function empty(): LearningData {
  return { v: 1, names: {}, units: {} };
}

function read(): LearningData {
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return empty();
    const data = JSON.parse(raw) as Partial<LearningData>;
    if (data.v !== 1 || typeof data.names !== 'object' || typeof data.units !== 'object')
      return empty();
    return { v: 1, names: data.names ?? {}, units: data.units ?? {} };
  } catch {
    return empty();
  }
}

function write(data: LearningData): void {
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(data));
    window.dispatchEvent(new Event(VOICE_LEARNING_EVENT));
  } catch {
    // Learning is optional. A full or blocked storage never stops a sale.
  }
}

/** The heard medicine-name words as a storage key, or null when they shouldn't be kept. */
export function learningPhrase(phrase: string): string | null {
  const words = phrase
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (!words.length || words.length > 4) return null;
  const key = words.join(' ');
  return key.length > 40 ? null : key;
}

const scopes = (userId: string) => ['user:' + userId, SHARED];

function ranked(counts: Counts | undefined): string[] {
  return Object.entries(counts ?? {})
    .filter(([, n]) => n > 0)
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    .map(([id]) => id);
}

/** Products chosen before for this heard name: this person's choices first, then everyone's. */
export function learnedProductsFor(userId: string, phrase: string): string[] {
  const key = learningPhrase(phrase);
  if (!key) return [];
  const data = read();
  const out: string[] = [];
  for (const scope of scopes(userId)) {
    for (const id of ranked(data.names[scope]?.[key])) if (!out.includes(id)) out.push(id);
  }
  return out.slice(0, 3);
}

/** The unit this person (else anyone here) means by a bare count of this product, if clear. */
export function learnedBareUnitFor(userId: string, productId: string): string | null {
  const data = read();
  for (const scope of scopes(userId)) {
    const entries = Object.entries(data.units[scope]?.[productId] ?? {}).sort(
      ([, x], [, y]) => y - x,
    );
    const [top, next] = entries;
    if (top && top[1] >= MIN_UNIT_CONFIRMATIONS && (!next || top[1] > next[1])) return top[0];
  }
  return null;
}

export interface VoiceLearningEntry {
  /** Heard medicine-name words. */
  phrase: string;
  productId: string;
  /** Remember heard name -> product (a misheard, partial or changed pick). */
  learnName: boolean;
  /** Unit level confirmed for a bare count, when the line had one. */
  bareCountUnit: string | null;
}

function bump(
  table: Record<string, Record<string, Counts>>,
  scope: string,
  key: string,
  id: string,
  limit: number,
) {
  const byKey = (table[scope] ??= {});
  if (!byKey[key] && Object.keys(byKey).length >= limit) {
    // Forget the least used entry to stay small.
    const weakest = Object.entries(byKey)
      .map(([k, counts]) => [k, Object.values(counts).reduce((a, b) => a + b, 0)] as const)
      .sort(([, x], [, y]) => x - y)[0];
    if (weakest) Reflect.deleteProperty(byKey, weakest[0]);
  }
  const counts = (byKey[key] ??= {});
  counts[id] = Math.min((counts[id] ?? 0) + 1, 1000);
}

/** Records what was confirmed when lines were added to the cart. */
export function recordVoiceChoices(userId: string, entries: readonly VoiceLearningEntry[]): void {
  if (!userId || !entries.length) return;
  const data = read();
  let changed = false;
  for (const entry of entries) {
    for (const scope of scopes(userId)) {
      const key = learningPhrase(entry.phrase);
      if (entry.learnName && key) {
        bump(data.names, scope, key, entry.productId, MAX_PHRASES_PER_SCOPE);
        changed = true;
      }
      if (entry.bareCountUnit) {
        bump(data.units, scope, entry.productId, entry.bareCountUnit, MAX_PRODUCTS_PER_SCOPE);
        changed = true;
      }
    }
  }
  if (changed) write(data);
}

export function hasVoiceLearning(): boolean {
  const data = read();
  return Object.keys(data.names).length > 0 || Object.keys(data.units).length > 0;
}

/** Forgets everything Voice sale learned on this computer. */
export function clearVoiceLearning(): void {
  try {
    storage()?.removeItem(STORAGE_KEY);
    window.dispatchEvent(new Event(VOICE_LEARNING_EVENT));
  } catch {
    // ignore
  }
}
