import { grammar } from '../label-capture/fields.js';
import { quantityGrammar } from '../label-capture/quantity.js';

/**
 * The voice-order model writes freely: "Rosuvastatin 10 mg, 15 boxes. BatchQ46407. Expiry October
 * 2030." The counting rules read words. This only spells the same thing in those words. What it
 * cannot place stays as it is, so the rules leave that field empty for the counter to fill in.
 */
const codeWords = grammar('batch').filter((word) => /^[a-z]{4,}$/.test(word));
const small = quantityGrammar.slice(0, 20);
const tens = quantityGrammar.slice(20, 28);
function aloud(n: number): string {
  if (n < 20) return small[n] ?? '';
  if (n < 100) return (tens[Math.floor(n / 10) - 2] ?? '') + (n % 10 ? ' ' + aloud(n % 10) : '');
  const [step, word] = n < 1000 ? [100, 'hundred'] : [1000, 'thousand'];
  return aloud(Math.floor(n / step)) + ' ' + word + (n % step ? ' ' + aloud(n % step) : '');
}

// "Batchtango 17": the code word is written onto the word before it.
const joined = new RegExp(`\\bbatch(?=(?:${codeWords.join('|')})\\b)`, 'g');
// "One seven two" may be written "17 to". Such a word is not two letters of a code.
const everyday = new Set(
  'to be my no of in is it at an or on so by we he me do go up us as am if oh ok'.split(' '),
);
const code = (text: string) =>
  text
    // "7,401" is one run of digits.
    .replace(/(?<=\d),\s*(?=\d)/g, '')
    .replace(/(?<=[a-z\d])[-.](?=[a-z\d])/g, ' ')
    .replace(/[^a-z\d/ ]/g, ' ')
    .split(/\s+/)
    .map((word) =>
      /\d/.test(word) || (word.length < 3 && !everyday.has(word)) ? word.split('').join(' ') : word,
    )
    .join(' ')
    .replace(/\//g, 'slash')
    .trim();

export function asCountWords(heard: string) {
  const text = heard
    .toLowerCase()
    .replace(/\bx[- ]ray\b/g, 'xray')
    .replace(/\balfa\b/g, 'alpha')
    .replace(/\bjuliett\b/g, 'juliet')
    .replace(/\bwhisky\b/g, 'whiskey')
    .replace(joined, 'batch ')
    // "BatchQ 4 6" and "BatQ46" are written without the space.
    .replace(
      /\b(?:batch|bat|lot)(?=(?:[a-z]?\d|[a-z]?\b))[\s:,.-]*(?:(?:number|no\.?)\s+)?/g,
      ' batch ',
    )
    .replace(
      /\b(?:expiry|expires|expiree|expiring|expire|exp)\b[\s:,.-]*(?:date\b[\s:,.-]*)?/g,
      ' expiry ',
    );
  const [head = '', batch, ...rest] = text.split(' batch ');
  const [number = '', date, ...more] = (batch ?? '').split(' expiry ');
  if (batch === undefined || date === undefined || rest.length || more.length) return text.trim();
  const count = head
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, '')
    .replace(
      /(\d)\s*(mg|mcg|ml|g)\b/g,
      (_, d: string, u: string) => d + ' ' + (u === 'g' ? 'grams' : u),
    )
    .replace(/(?<=[a-z])['’](?=[a-z])/g, '')
    .replace(/[-,;:!?]|\.(?!\d)/g, ' ')
    .replace(/(?<![\d.])\d{1,6}(?![\d.])/g, (n) => aloud(Number(n)));
  const day = date
    .replace(/[^a-z\d ]/g, ' ')
    .replace(/\s+/g, ' ')
    // "20 27". Not "20 20", which is how "twenty twenty nine" is cut short.
    .replace(/\b20 (2[1-9]|[3-9]\d)\b/g, '20$1')
    .replace(/\b20 20\b/g, '')
    .replace(/(?<!\d)\d{1,2}(?:st|nd|rd|th)?(?!\d)/g, (n) => aloud(parseInt(n, 10)));
  // Free transcription may render spoken digits as a fraction or decimal.
  // Do not invent a separator or silently strip one. The counter can still
  // say "slash" or "dash" explicitly, or correct this field on the pack review.
  const lot = /[a-z0-9]\s*[-./]\s*\d|\d\s*[-./]\s*[a-z]/.test(number) ? '[unk]' : code(number);
  return `${count} batch ${lot} expiry ${day}`.replace(/\s+/g, ' ').trim();
}
