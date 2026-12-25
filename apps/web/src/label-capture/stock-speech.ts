import { batchOK, grammar, parseDate, parseSpeech } from './fields.js';
import {
  parseQuantity,
  quantityGrammar,
  spokenNumber,
  typedQuantity,
  type CountUnit,
  type SpokenCount,
} from './quantity.js';

export interface StockProduct {
  id: string;
  name: string;
  genericName?: string | null | undefined;
  strength: string;
  form: string;
  units: readonly CountUnit[];
  barcodes: readonly string[];
}
export interface StockReading {
  product: StockProduct;
  count: SpokenCount;
  batch: string;
  expiry: string;
  iso: string;
}
export function lineValues(r: StockReading) {
  return {
    unitLevel: r.count.line.unit.level,
    qty: String(r.count.line.count),
    quantityBoundToUnit: true,
    batch: r.batch,
    expiry: r.expiry,
    noExpiry: false,
    cost: '',
  };
}

const measures = new Map([
  ['milligram', 'mg'],
  ['milligrams', 'mg'],
  ['gram', 'g'],
  ['grams', 'g'],
  ['microgram', 'mcg'],
  ['micrograms', 'mcg'],
  ['milliliter', 'ml'],
  ['milliliters', 'ml'],
  ['millilitre', 'ml'],
  ['millilitres', 'ml'],
  ['mg', 'mg'],
  ['ml', 'ml'],
  ['mcg', 'mcg'],
]);
const markers = ['batch', 'lot', 'expiry', 'expires'];
const nameKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/\+/g, ' plus ')
    .replace(/[-.\s]+/g, ' ')
    .trim();

/**
 * How a product is said: its names, and its strength. An imported list often keeps the strength in
 * the name ("Amoxicillin 500mg Caps 100s"). The words in front of it are then the spoken name. Only
 * one plain strength counts: "20/120mg", "125mg/5ml" and "50 mg + 12.5 mg" are left to the search.
 */
const inName =
  /^([a-z][a-z\s.-]*?)[\s.-]*(\d+(?:\.\d+)?)\s*(mg|mcg|gm?|ml)s?(?![a-z])(?!\s*[/+])(?!.*\d\s*(?:mg|mcg|gm?|ml|%)s?(?![a-z]))/i;
/** "Amlodipine Tabs" is asked for as amlodipine. Products that differ only in form are a choice. */
const formWords =
  /[\s.-]+(?:(?:eye|ear|nasal|oral)[\s.-]+)?(?:tab(?:let)?s?|cap(?:sule)?s?|sy(?:ru)?p|syr|susp(?:ension)?|inj(?:ection)?|cream|gel|oint(?:ment)?|lotion|drops?|powder)$/i;
export function spokenAs(p: StockProduct) {
  const names = [p.name, p.genericName].filter((n): n is string => !!n);
  if (p.strength.trim()) return { names, strength: p.strength };
  // A bracket holds the maker, the country or another name: "Divator (Atorva) 10mg".
  const found = inName.exec(p.name.replace(/\s*\([^)]*\)\s*/g, ' ').trim());
  if (!found) return { names, strength: '' };
  const [, name = '', value = '', unit = ''] = found;
  return {
    names: [...new Set([name, name.replace(formWords, '')]), ...names],
    strength: value + ' ' + unit.toLowerCase().replace('gm', 'g'),
  };
}

// No privileged product or batch. Only vocabulary, never example lines or expected answers.
export function stockGrammar(products: readonly StockProduct[]) {
  const tokens = new Set([
    ...quantityGrammar,
    ...grammar('batch'),
    ...grammar('expiry'),
    ...markers,
    ...measures.keys(),
    ...'abcdefghijklmnopqrstuvwxyz',
  ]);
  for (const p of products) {
    for (const text of spokenAs(p).names) {
      for (const word of nameKey(text).split(' ')) if (/^[a-z]{2,40}$/.test(word)) tokens.add(word);
    }
  }
  return [...tokens];
}

function batchWords(text: string) {
  if (/\d/.test(text) && !text.includes(' ') && batchOK(text)) return text.toUpperCase();
  const parts = text.replace(/\bx ray\b/g, 'xray').split(' ');
  let batch = '';
  for (let i = 0; i < parts.length; i++) {
    const word = parts[i] ?? '';
    if (/^[a-z]$/.test(word)) batch += word.toUpperCase();
    else if (/^\d+$/.test(word)) batch += word;
    else if (word === 'dash' || word === 'slash') batch += word === 'dash' ? '-' : '/';
    else {
      const digitOrCode = parseSpeech('batch', word);
      if (digitOrCode) batch += digitOrCode;
      else {
        const pair = spokenNumber(parts.slice(i, i + 2));
        if (pair !== null && pair >= 20 && pair <= 99) {
          batch += String(pair);
          i++;
        } else {
          const n = spokenNumber([word]);
          if (n === null || n < 10 || n > 99) return '';
          batch += String(n);
        }
      }
    }
  }
  return batchOK(batch) ? batch : '';
}

function strengthKey(s: string) {
  return s
    .toLowerCase()
    .replace(/\s/g, '')
    .replace(/(\d)\.0+(?=[a-z])/, '$1')
    .replace(/[µμ]g$/, 'mcg');
}

function strengthNumber(words: string[]) {
  if (words.length === 1 && /^\d+(?:\.\d+)?$/.test(words[0] ?? '')) return Number(words[0]);
  const point = words.indexOf('point');
  if (point === -1) return spokenNumber(words);
  const integer = spokenNumber(words.slice(0, point));
  const digits = words.slice(point + 1).map((w) => spokenNumber([w]));
  if (integer === null || !digits.length || digits.some((n) => n === null || n > 9)) return null;
  return Number(String(integer) + '.' + digits.join(''));
}

/** How far apart two names are, from 0 (the same letters) to 1. */
function apart(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let before = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j] ?? 0;
      row[j] = Math.min(above + 1, (row[j - 1] ?? 0) + 1, before + (a[i - 1] === b[j - 1] ? 0 : 1));
      before = above;
    }
  }
  return (row[b.length] ?? 0) / Math.max(a.length, b.length, 1);
}
const lettersOf = (name: string) => name.toLowerCase().replace(/[^a-z]/g, '');

export type Proposal = {
  candidates: StockProduct[];
  /** The name as it was heard, when no product has exactly that name: the counter must choose. */
  near?: string;
  quantity: string;
  batch: string;
  expiry: string;
};
/**
 * `free`: the transcript is free text, so a name may be written another way than the product's. A
 * batch or date that was not said is then left empty for the counter to type.
 */
export function readStockSpeech(
  transcript: string,
  catalogue: readonly StockProduct[],
  free = false,
): Proposal {
  const text = transcript.toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const segments = text.split(/\s+(batch|lot|expires|expiry)\s+/);
  let [head, , code, , date] = segments;
  if (free) {
    const once = (marker: RegExp) => (text.match(marker) ?? []).length < 2;
    const parts =
      once(/\bbatch\b/g) && once(/\bexpiry\b/g)
        ? /^(.+?)(?: batch(?: (.*?))?)?(?: expiry(?: (.*))?)?$/.exec(text)
        : null;
    if (!parts) throw new Error('Say one product at a time, with one batch and one expiry.');
    [, head, code = '', date = ''] = parts;
  } else if (
    segments.length !== 5 ||
    !code ||
    !date ||
    !['batch', 'lot'].includes(segments[1] ?? '') ||
    !['expiry', 'expires'].includes(segments[3] ?? '')
  )
    head = '';
  if (!head || code === undefined || date === undefined)
    throw new Error('Say one product, strength, quantity, batch and expiry in that order.');
  const words = head
    .replace(/(\d)(mg|mcg|ml)\b/g, '$1 $2')
    .replace(/\bm (g|l)\b/g, 'm$1')
    .split(' ');
  const end = words.findIndex((w) => measures.has(w));
  if (end < 2 || end === words.length - 1)
    throw new Error(
      'Include the strength and unit before the count. Say “five hundred milligrams”.',
    );
  const matches = new Map<string, StockProduct>();
  const said = catalogue.map((p) => ({ p, ...spokenAs(p) }));
  for (let i = 1; i < end; i++) {
    const n = strengthNumber(words.slice(i, end));
    if (!n || n < 0) continue;
    const strength = String(n) + String(measures.get(words[end] ?? ''));
    const name = words.slice(0, i).join(' ');
    if (!/^[a-z]+(?: [a-z]+)*$/.test(name)) continue;
    for (const { p, names, strength: own } of said) {
      if (strengthKey(own) !== strength) continue;
      if (names.some((alias) => nameKey(alias) === name)) matches.set(p.id, p);
    }
  }
  let near = '';
  if (!matches.size && free) {
    // The strength was heard: only products of exactly that strength, the closest names first.
    const found = new Map<string, { score: number; p: StockProduct }>();
    for (let i = 1; i < end; i++) {
      const n = strengthNumber(words.slice(i, end));
      const heard = lettersOf(words.slice(0, i).join(''));
      if (!n || n < 0 || heard.length < 4) continue;
      near = words.slice(0, i).join(' ');
      const strength = String(n) + String(measures.get(words[end] ?? ''));
      for (const { p, names, strength: own } of said) {
        if (strengthKey(own) !== strength) continue;
        const score = Math.min(...names.map((name) => apart(heard, lettersOf(name))));
        if (score <= 0.45 && score < (found.get(p.id)?.score ?? 1)) found.set(p.id, { score, p });
      }
      // The longest number is the strength: "two hundred fifty", not "fifty".
      break;
    }
    for (const { p } of [...found.values()].sort((a, b) => a.score - b.score).slice(0, 8))
      matches.set(p.id, p);
  }
  if (!matches.size)
    throw new Error(
      'No exact name and strength in this catalogue. Try the brand name or scan the pack.',
    );
  const quantity = words.slice(end + 1).join(' ');
  return {
    candidates: [...matches.values()],
    ...(near ? { near } : {}),
    quantity,
    batch: batchWords(code),
    expiry:
      parseSpeech(
        'expiry',
        date.replace(/\b(20\d\d)\b/g, (year) =>
          year
            .split('')
            .map((d) => quantityGrammar[Number(d)])
            .join(' '),
        ),
      ) ?? '',
  };
}

/** `typed`: a count the counter entered in one of the product's units, used instead of the words. */
export type TypedCount = { level: string; count: string };
export function lineCount(p: Proposal, product: StockProduct, typed?: TypedCount | null) {
  return typed
    ? typedQuantity(typed.count, typed.level, product.units)
    : parseQuantity(p.quantity, product.units);
}
export function resolveStockLine(
  p: Proposal,
  productId: string,
  typed?: TypedCount | null,
): StockReading | null {
  const product = p.candidates.find((c) => c.id === productId);
  const expiry = parseDate(p.expiry);
  if (!product || !expiry || !batchOK(p.batch)) return null;
  const count = lineCount(p, product, typed);
  if (!count || !count.total) return null;
  return { product, count, batch: p.batch, expiry: expiry.label, iso: expiry.iso };
}
