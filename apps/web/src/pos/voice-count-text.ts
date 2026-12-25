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

// "…batch K19, June 2027": a month and a year say it is the expiry. A bare figure before the month
// may be the end of the batch, so only "5th June" is read as a day.
const undated =
  /(?:\b\d{1,2}(?:st|nd|rd|th)\s+(?:of\s+)?)?\b(?:january|february|march|april|may|june|july|august|september|october|november|december)[\s,.]+(?=20|twenty\b)/;

export function asCountWords(heard: string) {
  let text = heard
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
  if (!text.includes(' expiry ')) text = text.replace(undated, (month) => ' expiry ' + month);
  const [head = '', ...marked] = text.split(/ (batch|expiry) /);
  const said = (marker: string) =>
    marked.flatMap((part, i) => (i % 2 === 0 && part === marker ? [marked[i + 1] ?? ''] : []));
  const [batches, dates] = [said('batch'), said('expiry')];
  // Said twice: the rules ask for the line again.
  if (batches.length > 1 || dates.length > 1) return text.trim();
  const count = head
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, '')
    .replace(
      /(\d)\s*(mg|mcg|ml|g)\b/g,
      (_, d: string, u: string) => d + ' ' + (u === 'g' ? 'grams' : u),
    )
    .replace(/(?<=[a-z])['’](?=[a-z])/g, '')
    .replace(/[-,;:!?]|\.(?!\d)/g, ' ')
    .replace(/(?<![\d.])\d{1,6}(?![\d.])/g, (n) => aloud(Number(n)));
  const day = (dates[0] ?? '')
    .replace(/[^a-z\d ]/g, ' ')
    .replace(/\s+/g, ' ')
    // "20 27". Not "20 20", which is how "twenty twenty nine" is cut short.
    .replace(/\b20 (2[1-9]|[3-9]\d)\b/g, '20$1')
    .replace(/\b20 20\b/g, '')
    .replace(/(?<!\d)\d{1,2}(?:st|nd|rd|th)?(?!\d)/g, (n) => aloud(parseInt(n, 10)));
  return [
    count,
    ...batches.map((number) => ' batch ' + code(number)),
    ...dates.map(() => ' expiry ' + day),
  ]
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}
