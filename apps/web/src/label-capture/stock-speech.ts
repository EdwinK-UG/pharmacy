import { batchOK, grammar, parseDate, parseSpeech } from './fields.js';
import {
  parseQuantity,
  quantityGrammar,
  spokenNumber,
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
    .replace(/[-\s]+/g, ' ')
    .trim();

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
    for (const text of [p.name, p.genericName]) {
      if (!text) continue;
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

export type Proposal = {
  candidates: StockProduct[];
  quantity: string;
  batch: string;
  expiry: string;
};
export function readStockSpeech(transcript: string, catalogue: readonly StockProduct[]): Proposal {
  const text = transcript.toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const segments = text.split(/\s+(batch|lot|expires|expiry)\s+/);
  const [head, , code, , date] = segments;
  if (
    segments.length !== 5 ||
    !head ||
    !code ||
    !date ||
    !['batch', 'lot'].includes(segments[1] ?? '') ||
    !['expiry', 'expires'].includes(segments[3] ?? '')
  )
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
  for (let i = 1; i < end; i++) {
    const n = strengthNumber(words.slice(i, end));
    if (!n || n < 0) continue;
    const strength = String(n) + String(measures.get(words[end] ?? ''));
    const name = words.slice(0, i).join(' ');
    if (!/^[a-z]+(?: [a-z]+)*$/.test(name)) continue;
    for (const p of catalogue) {
      if (strengthKey(p.strength) !== strength) continue;
      if ([p.name, p.genericName].some((alias) => alias && nameKey(alias) === name))
        matches.set(p.id, p);
    }
  }
  if (!matches.size)
    throw new Error(
      'No exact name and strength in this catalogue. Try the brand name or scan the pack.',
    );
  const quantity = words.slice(end + 1).join(' ');
  return {
    candidates: [...matches.values()],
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

export function resolveStockLine(p: Proposal, productId: string): StockReading | null {
  const product = p.candidates.find((c) => c.id === productId);
  const expiry = parseDate(p.expiry);
  if (!product || !expiry || !batchOK(p.batch)) return null;
  const count = parseQuantity(p.quantity, product.units);
  if (!count || !count.total) return null;
  return { product, count, batch: p.batch, expiry: expiry.label, iso: expiry.iso };
}
