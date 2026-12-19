import { isEligibleVoiceProduct, type VoiceMatchProduct } from './match.js';
import { SOUND_ALIKE_GROUPS } from './sound-alike.js';

export type SpeechHintProduct = Pick<
  VoiceMatchProduct,
  'id' | 'kind' | 'active' | 'totalSellableBase' | 'brandName' | 'genericName'
> & { ndaRegistered: boolean };

const MAX_PROMPT_CHARS = 200 * 4;
const soundAlikes = new Set(SOUND_ALIKE_GROUPS.flatMap((group) => group.names));

function nameWithoutPackaging(name: string): string {
  return name
    .normalize('NFKC')
    .replace(
      /\(?\s*\b\d+[.,]?\d*\s*(?:mg|mcg|[μµ]g|g|ml|kg|iu|units?|%)\s*(?:\/\s*\d*[.,]?\d*\s*(?:ml|mg|g))?\s*\)?/giu,
      ' ',
    )
    .replace(/\b\d+\s*[x×]\s*\d+\b/giu, ' ')
    .replace(/\b\d+\s+(?:tabs?|tablets?|caps?|capsules?|strips?|packs?)\b/giu, ' ')
    .replace(/\b(?:pack|box|bottle|strip|carton|tube|sachet)s?\s+of\s+\d+\b/giu, ' ')
    .replace(/\s+\d+(?:['’]s)?(?:\s+(?:tabs?|tablets?|caps?|capsules?|strips?|packs?))?\s*$/giu, '')
    .replace(
      /\s+(?:tablets?|capsules?|caplets?|strips?|packs?|bottles?|sachets?|syrup|suspension|injection)s?\s*$/giu,
      '',
    )
    .replace(/[^\p{L}\p{M}\p{N} +&'’-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s+&'’-]+|[\s+&'’-]+$/g, '');
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sales history, when present, contains base units sold per product in the preceding 90 days. */
export function buildSpeechHints(
  products: readonly SpeechHintProduct[],
  salesHistory?: ReadonlyMap<string, number>,
): string {
  const ndaIds = new Set(products.filter((product) => product.ndaRegistered).map(({ id }) => id));
  const names = new Map<string, { name: string; units: number }>();
  const required = new Set<string>();
  for (const product of products) {
    if (!isEligibleVoiceProduct(product, ndaIds)) continue;
    const seen = new Set<string>();
    for (const rawName of [product.brandName, product.genericName]) {
      const name = nameWithoutPackaging(rawName);
      const key = name.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if ((product.kind ?? 'medicine') === 'medicine') {
        for (const word of key.split(/[^a-z0-9]+/)) {
          if (soundAlikes.has(word)) required.add(word);
        }
      }
      const previous = names.get(key);
      names.set(key, {
        name: previous && compare(previous.name, name) < 0 ? previous.name : name,
        units: (previous?.units ?? 0) + (salesHistory?.get(product.id) ?? 0),
      });
    }
  }

  // Reserve the exact spellings from the bounded sound-alike list before spending the budget.
  const reserved = [...required].sort(compare);
  const prompt: string[] = [];
  let length = reserved.join(', ').length + 1;
  const ranked = [...names.entries()].sort(
    ([a, left], [b, right]) => right.units - left.units || compare(a, b),
  );
  for (const [key, { name }] of ranked) {
    if (required.has(key)) continue;
    const nextLength = length + name.length + (prompt.length || reserved.length ? 2 : 0);
    if (nextLength <= MAX_PROMPT_CHARS) {
      prompt.push(name);
      length = nextLength;
    }
  }
  // Whisper retains the end of the prompt if its actual tokenizer finds extra tokens.
  const namesInOrder = [...prompt, ...reserved];
  return namesInOrder.length ? namesInOrder.join(', ') + '.' : '';
}
