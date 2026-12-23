import type { PosProductRecord as Product } from './RetailPos.js';
import { extractStrength, matchesStrength } from './voice-strength.js';
import {
  matchList,
  offered,
  spelling,
  spellOut,
  soundKey,
  familyLabel,
  typeFit,
} from './voice-recovery-match.js';
import { medicineNames } from './voice-names.js';

/**
 * Second opinion from the same recording. The helper keeps the encoded audio of its
 * last reading, so whole orders built from stock can be scored against what was said.
 * Results are suggestions for review. They never select a product or a unit.
 */
export type Slot = { t: string[]; b?: number[] };
/** `l` scores the same words without the recording, to show what is written out of habit. */
export type Path = { a: number; t: number; p: number; k: number[]; l?: number };
export type Search = (request: {
  before: string;
  /** Stock names to expect. The helper adds them to its prompt. */
  names: string[];
  programs: Slot[][];
  /** How many programs at the end are single readings that must always be scored. */
  pinned: number;
  end: boolean;
  /** Also score the best readings without the recording. */
  prior: boolean;
}) => Promise<Path[]>;
export type Line = ReturnType<typeof matchList>[number] & {
  /** Choices are only possible matches. None is close enough to put forward. */
  unsure?: boolean;
  /** The strength as first heard, when the recording fits another one better. */
  heard?: string;
  /** The count was not clear and was worked out from the recording. */
  guessed?: boolean;
  /** A different medicine was named, and stock has nothing by that name. */
  absent?: boolean;
};

const numbers =
  'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(
    ' ',
  );
const unitWords = 'strip|tablet|capsule|bottle|tube|vial|sachet|inhaler|box|pack|ampoule';
const amount = '\\d+(?:\\.\\d+)?';
const measure = new RegExp(
  `(?:(?<![\\d.])${amount}|(?<![a-z])(?:${numbers.join('|')}))\\s*(?:mcg|micrograms?|mg|milligrams?|grams?|g|ml|millilit(?:er|re)s?|iu|%|percent)(?![a-z])` +
    `(?:\\s*(?:/|per)\\s*(?:${amount}\\s*)?(?:ml|millilit(?:er|re)s?|dose)(?![a-z]))?`,
  'gi',
);
// Any word directly before a selling unit sits where the count belongs.
const count = new RegExp(`(?<![a-z0-9.-])([a-z]+|\\d+)\\s+(${unitWords})(?:es|s)?(?![a-z])`, 'gi');

// "One salbutamol inhaler". Overlapping, so that every count in a run of words is tried.
const named = new RegExp(
  `(?<![a-z0-9.-])(?=(an?|${numbers.join('|')}|\\d{1,3})\\s+((?:[a-z][a-z-]*\\s+){0,2}[a-z][a-z-]{3,})\\s+(${unitWords})(?:es|s)?(?![a-z]|\\s+of(?![a-z])))`,
  'gi',
);
// None of these can be part of a name that stands between a count and its unit.
const never = new RegExp(
  `^(?:${numbers.join('|')}|an?|and|of|for|to|too|half|dozen|per|mg|mcg|ml|iu|percent|(?:milli|micro)?(?:gram|lit(?:er|re))s?|(?:${unitWords})(?:es|s)?)$`,
  'i',
);

// A dose unit without a readable number, such as "5th mg", still marks a strength.
// At the start of an order there is no name yet that the extra words could belong to.
const blurred =
  /(?<![a-z0-9.])(?:\d+(?:st|nd|rd|th)|for|to|too|(?<=(?:^|[.,;!?])\s*)[a-z]+(?:\s+[a-z]+)?)\s*(?:mg|milligrams?)(?![a-z])/gi;
// A short count can run into its unit, as in "festrips" for "five strips".
const merged =
  /(?<![a-z0-9-])[a-z]{1,4}(strip|tablet|capsule|bottle|tube|vial|sachet|inhaler)s(?![a-z])/gi;
// A clear count can also be written without the space, as in "TwoStrips".
const glued = new RegExp(
  `(?<![a-z0-9.-])(${numbers.join('|')}|\\d+)-?(${unitWords})(?:es|s)?(?![a-z])`,
  'gi',
);
// "A dozen tablets" is a count of twelve.
const dozens = new RegExp(
  `(?<![a-z0-9.-])(?:(half|an?|${numbers.slice(0, 9).join('|')}|[1-9])\\s+(?:a\\s+)?)?dozen\\s+(${unitWords})(?:es|s)?(?![a-z])`,
  'gi',
);
// "Half a strip" is no whole number of strips. The dispenser enters what it comes to.
const halves = new RegExp(
  `(?<![a-z0-9.-])(?:(?:an?|${numbers.join('|')}|\\d+)\\s+and\\s+(?:an?\\s+)?)?half(?:\\s+(?:of\\s+)?an?)?\\s+(${unitWords})(?:es|s)?(?![a-z])`,
  'gi',
);
type Item = {
  kind: 'Q' | 'M' | 'N';
  from: number;
  to: number;
  qty?: number;
  unit?: string;
  /** The amount was heard but is not a whole number of units, so it is never worked out. */
  part?: boolean;
  /** Where the unit after this name ends, as in "one salbutamol inhaler". Then `unit` is it. */
  tail?: number;
  /** A name together with a small word after it, which may be how its ending was heard. */
  wide?: string;
};
function quantity(word: string) {
  const w = word.toLowerCase();
  if (w === 'a' || w === 'an') return 1;
  if (w === 'for') return 4;
  if (w === 'to' || w === 'too') return 2;
  const n = /^\d+$/.test(w) ? Number(w) : numbers.indexOf(w) + 1;
  return n > 0 && n <= 999 ? n : 0;
}
function items(text: string): Item[] {
  const fixed: Item[] = [];
  for (const m of text.matchAll(measure))
    fixed.push({ kind: 'M', from: m.index, to: m.index + m[0].length });
  for (const m of text.matchAll(blurred))
    fixed.push({ kind: 'M', from: m.index, to: m.index + m[0].length });
  const taken = (from: number, to: number) => fixed.some((f) => from < f.to && to > f.from);
  for (const m of text.matchAll(dozens)) {
    const many = (m[1] ?? 'a').toLowerCase();
    fixed.push({
      kind: 'Q',
      from: m.index,
      to: m.index + m[0].length,
      qty: many === 'half' ? 6 : 12 * quantity(many),
      unit: (m[2] ?? '').toLowerCase(),
    });
  }
  for (const m of text.matchAll(halves))
    if (!taken(m.index, m.index + m[0].length))
      fixed.push({
        kind: 'Q',
        from: m.index,
        to: m.index + m[0].length,
        qty: 0,
        unit: (m[1] ?? '').toLowerCase(),
        part: true,
      });
  // The unit can also follow the name. Then the count is the word before the name.
  const tails: { from: number; to: number; tail: number }[] = [];
  for (const m of text.matchAll(named)) {
    const [, many = '', name = '', unit = ''] = m;
    if (name.split(/\s+/).some((word) => never.test(word))) continue;
    const from = text.indexOf(name, m.index + many.length),
      to = from + name.length;
    const tail = to + (/^\s+[a-z]+/i.exec(text.slice(to))?.[0].length ?? 0);
    if (taken(m.index, tail)) continue;
    const said = { qty: quantity(many), unit: unit.toLowerCase() };
    fixed.push({ kind: 'Q', from: m.index, to: m.index + many.length, ...said });
    tails.push({ from, to, tail });
  }
  for (const m of text.matchAll(count)) {
    const from = m.index,
      to = from + m[0].length;
    if (taken(from, to) || tails.some((t) => from < t.tail && to > t.from)) continue;
    fixed.push({
      kind: 'Q',
      from,
      to,
      qty: quantity(m[1] ?? ''),
      unit: (m[2] ?? '').toLowerCase(),
    });
  }
  for (const m of text.matchAll(glued))
    if (!fixed.some((f) => m.index < f.to && m.index + m[0].length > f.from))
      fixed.push({
        kind: 'Q',
        from: m.index,
        to: m.index + m[0].length,
        qty: quantity(m[1] ?? ''),
        unit: (m[2] ?? '').toLowerCase(),
      });
  for (const m of text.matchAll(merged))
    if (!fixed.some((f) => m.index < f.to && m.index + m[0].length > f.from))
      fixed.push({
        kind: 'Q',
        from: m.index,
        to: m.index + m[0].length,
        qty: 0,
        unit: (m[1] ?? '').toLowerCase(),
      });
  fixed.sort((a, b) => a.from - b.from);
  const out: Item[] = [];
  let at = 0;
  const words = (end: number) => {
    const part = text.slice(at, end);
    const lead = /^(?:[\s,.;:!?]|(?:of|and)(?![a-z]))*/i.exec(part)?.[0].length ?? 0;
    const tail = /(?:[\s,.;:!?]|(?<![a-z])(?:of|and))*$/i.exec(part.slice(lead))?.[0].length ?? 0;
    // "Metformin 500 mg tablets, five strips" names the form as well as the unit.
    const form = new RegExp(`^(?:${unitWords})(?:es|s)?$`, 'i');
    const said = part.slice(lead, part.length - tail);
    if (/[a-z]/i.test(said) && !(at && form.test(said)))
      out.push({ kind: 'N', from: at + lead, to: end - tail, wide: part.slice(lead) });
  };
  for (const f of fixed) {
    words(f.from);
    out.push(f);
    at = f.to;
    const t = tails.find((x) => x.from >= f.to && !/\S/.test(text.slice(f.to, x.from)));
    if (!t) continue;
    out.push({ kind: 'N', from: t.from, to: t.to, tail: t.tail });
    at = t.tail;
  }
  words(text.length);
  return out;
}
// "Zenta-8 tablets" can be a name and a count, or a name such as Omega-3. The count is unclear, so
// it is worked out from the recording and marked to be checked.
const hyphened = new RegExp(`(?<=[a-z])-(?=\\d{1,2}\\s+(${unitWords})(?:es|s)?$)`, 'i');
function withCount(text: string, order: Order): Order {
  const last = order.items.at(-1);
  if (last?.kind !== 'N' || last.tail || order.items.some((x) => x.kind === 'Q')) return order;
  const found = hyphened.exec(text.slice(last.from, last.to));
  if (!found) return order;
  const at = last.from + found.index,
    unit = (found[1] ?? '').toLowerCase();
  const count: Item = { kind: 'Q', from: at + 1, to: last.to, qty: 0, unit };
  return { ...order, items: [...order.items.slice(0, -1), { ...last, to: at }, count] };
}

// Cost of reading consecutive pieces as one order. Complete orders are free.
const shapes: Record<string, number> = {
  QNM: 0,
  NMQ: 0,
  MNQ: 0,
  QMN: 0.3,
  QN: 0.6,
  NQ: 0.7,
  NQM: 1.2,
  MNM: 1.4,
  NM: 1.6,
  MN: 1.6,
  NMM: 1.8,
  QM: 2.2,
  MQ: 2.2,
  N: 2.4,
  Q: 3,
  M: 3,
};
export type Order = { from: number; to: number; items: Item[] };
/** Split a reading into orders with every piece assigned once and in the order spoken. */
export function segment(text: string): Order[] {
  const all = items(text);
  const best: { cost: number; from: number }[] = [{ cost: 0, from: 0 }];
  for (let end = 1; end <= all.length; end++) {
    for (let from = Math.max(0, end - 3); from < end; from++) {
      const shape =
        shapes[
          all
            .slice(from, end)
            .map((x) => x.kind)
            .join('')
        ];
      const start = best[from];
      if (shape === undefined || !start) continue;
      let cost = start.cost + shape;
      for (let i = from; i < end - 1; i++)
        if (/[.;!?]\s/.test(text.slice(all[i]?.to, all[i + 1]?.from))) cost += 0.25;
      if (from && !/[.,;!?]/.test(text.slice(all[from - 1]?.to, all[from]?.from))) cost += 0.15;
      const old = best[end];
      if (!old || cost < old.cost) best[end] = { cost, from };
    }
  }
  const out: Order[] = [];
  for (let end = all.length; end > 0; end = best[end]?.from ?? 0) {
    const part = all.slice(best[end]?.from ?? 0, end);
    const first = part[0],
      last = part.at(-1);
    if (first && last) out.unshift({ from: first.from, to: last.tail ?? last.to, items: part });
  }
  return out.map((order, i) => withName(text, withCount(text, order), out[i - 1]?.to ?? 0));
}
// An order with a strength and a count had a name too. It may have been written as signs or
// figures, such as "+3/4", or left out. Mark its place so that stock names can be tried there.
function withName(text: string, order: Order, after: number): Order {
  const m = order.items.find((x) => x.kind === 'M'),
    q = order.items.find((x) => x.kind === 'Q');
  if (!m || !q || order.items.length !== 2) return order;
  const second = m.from < q.from ? q : m;
  for (const [from, to] of [
    [after, order.from],
    [Math.min(m.to, q.to), second.from],
  ] as const) {
    const signs = /[^\s,.;:!?](?:.*[^\s,.;:!?])?/.exec(text.slice(from, to));
    if (!signs || !/[0-9$£€+&#]/.test(signs[0])) continue;
    const n: Item = {
      kind: 'N',
      from: from + signs.index,
      to: from + signs.index + signs[0].length,
    };
    const all = [...order.items, n].sort((a, b) => a.from - b.from);
    return { from: Math.min(order.from, n.from), to: order.to, items: all };
  }
  return { ...order, items: [...order.items, { kind: 'N', from: m.from, to: m.from }] };
}

const letters = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
/** A family without items is a medicine that stock does not have. It is only there to be ruled out. */
type Family = { key: string; label: string; items: Product[] };
const families = new WeakMap<ReadonlyMap<string, Product>, Family[]>();
function stockFamilies(products: ReadonlyMap<string, Product>) {
  const cached = families.get(products);
  if (cached) return cached;
  const map = new Map<string, Family>();
  for (const p of products.values())
    for (const name of [p.brandName, p.genericName, ...p.synonyms]) {
      const label = familyLabel(name),
        key = letters(label);
      if (key.length < 4 || key.length > 35) continue;
      const f = map.get(key) ?? { key, label, items: [] };
      if (!f.items.includes(p)) f.items.push(p);
      map.set(key, f);
    }
  const out = [...map.values()];
  families.set(products, out);
  return out;
}

// Neighbouring words of every stock name, and the words that names start with.
const wordsOf = new WeakMap<
  ReadonlyMap<string, Product>,
  { first: Set<string>; pairs: Set<string> }
>();
function stockWords(products: ReadonlyMap<string, Product>) {
  const cached = wordsOf.get(products);
  if (cached) return cached;
  const first = new Set<string>(),
    pairs = new Set<string>();
  for (const p of products.values())
    for (const name of [p.brandName, p.genericName, ...p.synonyms]) {
      const list = name.toLowerCase().match(/[a-z]+/g) ?? [];
      if (list[0]) first.add(list[0]);
      list.forEach((word, i) => i && pairs.add([list[i - 1], word].join(' ')));
    }
  const out = { first, pairs };
  wordsOf.set(products, out);
  return out;
}
/**
 * "Metformin tablets 500 mg" and "folic acid tablets" have a unit and no count. The word before
 * the unit is then the name, or its last word, and must not be taken for a count nobody heard.
 */
function withoutCount(products: ReadonlyMap<string, Product>, text: string, order: Order): Order {
  const q = order.items.find((x) => x.kind === 'Q');
  if (!q || q.qty || q.part) return order;
  const word = /^([a-z]+)\s+[a-z]+$/i.exec(text.slice(q.from, q.to))?.[1];
  if (!word) return order;
  const n = order.items.find((x) => x.kind === 'N' && x.from < x.to),
    stock = stockWords(products),
    said = { tail: q.to, unit: q.unit ?? '' };
  const last = n && /[a-z]+$/i.exec(text.slice(n.from, n.to))?.[0];
  let name: Item | undefined;
  if (!n && (word.length > 5 || stock.first.has(word.toLowerCase())))
    name = { kind: 'N', from: q.from, to: q.from + word.length, ...said };
  else if (
    n &&
    last &&
    !/\S/.test(text.slice(n.to, q.from)) &&
    n.to <= q.from &&
    stock.pairs.has([last, word].join(' ').toLowerCase())
  )
    name = { ...n, to: q.from + word.length, ...said };
  if (!name) return order;
  const rest = order.items.filter((x) => x.kind === 'M');
  return { ...order, items: [...rest, name].sort((a, b) => a.from - b.from) };
}

const missing = new WeakMap<ReadonlyMap<string, Product>, Family[]>();
/** Medicines with well known names that stock does not have, under any brand. */
function notStocked(products: ReadonlyMap<string, Product>) {
  const cached = missing.get(products);
  if (cached) return cached;
  const stock = stockFamilies(products),
    sounds = new Set(stock.map((f) => soundKey(f.key)));
  const out = [...medicineNames]
    .filter((name) => !sounds.has(soundKey(name)) && !stock.some((f) => f.key.includes(name)))
    .map((name): Family => ({ key: name, label: name, items: [] }));
  missing.set(products, out);
  return out;
}

export const settings = {
  spell: 16,
  families: 14,
  joint: 360,
  pins: 4,
  // Closeness of a name and its lead over the next medicine that need no recheck. On
  // separate recordings these were never wrong when the medicine was in stock, and rarely
  // suggested anything when it was not.
  certain: [
    [1, 0],
    [0.8, 0.1],
    [0.65, 0.25],
  ] as const,
  habit: 0.3,
  alike: 20,
  // How close a name must be to a medicine that is not in stock to be compared with it.
  other: 0.7,
  window: 29,
};
const title = (s: string) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase());
// "Fourteen" and "forty" are easily confused. Every other change of strength is refused.
function twin(strength: string) {
  const m = /^(\d+)(?= )/.exec(strength);
  const n = Number(m?.[1]);
  const other =
    n >= 13 && n <= 19 ? (n - 10) * 10 : n >= 30 && n <= 90 && n % 10 === 0 ? n / 10 + 10 : 0;
  return other ? strength.replace(/^\d+/, String(other)) : '';
}
// What the letters of a misheard name could stand for.
function readings(name: string, wide = name) {
  return [...new Set([letters(name), letters(wide), letters(spellOut(name))])]
    .filter(Boolean)
    .map((key) => key.slice(0, 40));
}
type Option = {
  family: Family;
  strength: string;
  spell: number;
  bias: number;
  changed: boolean;
};
export type Result = Option & {
  acoustic: number;
  habit: number;
  total: number;
  qty: number;
  unit: string;
};
export type Reread = {
  qty: number;
  unit: string;
  spokenStrength: string;
  options: Result[];
  reference: number;
  /** How many medicines are sold in the unit and strength that were heard. */
  pool: number;
};
type Limits = {
  /** Search only these families and tell the helper to expect their names. */
  only?: ReadonlySet<Family>;
  exclude?: (f: Family) => boolean;
};
/** Score every plausible stock reading of one order against the retained recording. */
export async function readOrder(
  products: ReadonlyMap<string, Product>,
  text: string,
  order: Order,
  next: Order | undefined,
  search: Search,
  { only, exclude }: Limits = {},
): Promise<Reread | undefined> {
  const n = order.items.find((x) => x.kind === 'N'),
    measures = order.items.filter((x) => x.kind === 'M'),
    q = order.items.find((x) => x.kind === 'Q');
  if (!n) return;
  // A name that was left out can stand before the strength or after it.
  const silent = n.from === n.to,
    shape = silent ? '' : order.items.map((x) => x.kind).join(''),
    m = shape === 'MNM' ? measures[1] : measures[0];
  const raw = (x: Item) => text.slice(x.from, x.to);
  // "Ten tablets of X 20 mg" can be misread as "10 mg of X 20 mg".
  const lost = shape === 'MNM' && measures[0] ? parseInt(raw(measures[0]), 10) : 0;
  const keys = readings(raw(n), n.wide),
    heard = m ? extractStrength(raw(m)).strength : '',
    other = twin(heard);
  // Reuse the way this reading writes measurements, so format does not affect the score.
  const sample = (m && /\d\s*[a-z%]/i.test(raw(m)) ? raw(m) : text.match(measure)?.[0]) ?? '5 mg';
  const gap = /\d\s/.test(sample) ? ' ' : '',
    long = /milligram/i.test(sample);
  const write = (s: string) =>
    s
      .replace(/(\d) (?=[a-z])/g, '$1' + gap)
      .replace(/\/1(?= ?ml)/, '/')
      .replace(/(?<=\d ?)mg/g, long ? 'milligrams' : 'mg');
  // Nobody said a count. It stays empty, because the recording cannot tell what was meant.
  const unsaid = !q && !lost;
  const unit = q?.unit ?? n.unit ?? '';
  const units = unit ? [unit] : unitWords.split('|').slice(0, unsaid ? undefined : 6);
  const likeness = (family: Family) => Math.max(0, ...keys.map((key) => spelling(key, family.key)));
  const ranked = [...stockFamilies(products), ...notStocked(products)]
    .filter((f) => (!only || only.has(f)) && !exclude?.(f))
    .map((family) => ({ family, spell: likeness(family) }))
    .filter((x) => x.family.items.length || x.spell >= settings.other)
    .sort((a, b) => b.spell - a.spell);
  const top = ranked[0]?.spell ?? 0;
  const options: Option[] = [];
  let pool = 0;
  for (const [i, { family, spell }] of ranked.entries()) {
    const near = i < settings.families;
    const strengths = new Set<string>(family.items.length || (m && !heard) ? [] : [heard]);
    const onOffer = family.items.filter((p) => units.some((u) => offered(p, u)));
    // A heard strength that is in stock is final. Others only show that it is missing.
    const stocked = !!heard && onOffer.some((p) => matchesStrength(p, heard));
    if (stocked) strengths.add(heard);
    if (heard ? stocked : onOffer.length) pool++;
    for (const p of stocked ? [] : onOffer) {
      const s =
        extractStrength(p.strengthValue + ' ' + p.strengthUnit).strength ||
        extractStrength(p.brandName).strength;
      if ((near || (m && !heard)) && s) strengths.add(s.split(' + ')[0] ?? s);
      if (!heard && !m) strengths.add('');
    }
    for (const strength of strengths) {
      const changed = !!heard && strength !== heard;
      options.push({
        family,
        strength,
        spell,
        // "125 mg" for a syrup sold as 125 mg/5 ml is incomplete, not different.
        changed: changed && strength !== other && !strength.startsWith(heard + '/'),
        bias: settings.spell * (spell - top) - (changed ? 1 : 0),
      });
    }
  }
  options.sort((a, b) => b.bias - a.bias);
  options.length = Math.min(options.length, settings.joint);
  if (!options.length) return;
  const picks: Option[] = [];
  const slot = (form: (name: string, strength: string) => string): Slot => {
    const out: Slot = { t: [], b: [] };
    for (const o of options)
      for (const label of new Set([title(o.family.label), o.family.label])) {
        const text = form(label, write(o.strength));
        if (out.t.includes(text)) continue;
        out.t.push(text);
        out.b?.push(o.bias);
        picks[out.t.length - 1] = o;
      }
    return out;
  };
  const known = q?.qty || q?.part ? raw(q) : '';
  const counts: { qty: number; unit: string; text: string; bias: number }[] = [];
  if (unsaid) counts.push({ qty: 0, unit, text: '', bias: 0 });
  else if (known && q) counts.push({ qty: q.qty ?? 0, unit: q.unit ?? '', text: known, bias: 0 });
  // The unit was heard with something unclear in front of it, or the count was taken for a dose.
  else
    for (const unit of units)
      for (let i = 1; i <= 20; i++) {
        if (lost && i !== lost) continue;
        const u = unit + (i === 1 ? '' : unit === 'box' ? 'es' : 's');
        // Only a count nobody heard needs this. Whole packs are seldom sold by the dozen.
        const bias = i > 5 && !/tablet|capsule|sachet/.test(unit) ? -2 : 0;
        counts.push({ qty: i, unit, text: String(i) + ' ' + u, bias });
        if (i < 11) counts.push({ qty: i, unit, text: numbers[i - 1] + ' ' + u, bias });
      }
  const amounts = (form: (s: string) => string): Slot => ({
    t: counts.map((c) => form(c.text)),
    b: counts.map((c) => c.bias),
  });
  // Keep the separators of this reading. Without evidence prefer its usual comma.
  const between = (a: Item | undefined, b: Item | undefined) =>
    a && b && (a.tail ?? a.to) <= b.from
      ? text
          .slice(a.tail ?? a.to, b.from)
          .replace(/[^,\s]/g, '')
          .replace(/\s+/g, ' ')
      : '';
  const comma = /[a-z%],\s/i.test(text) ? ', ' : ' ';
  const beforeStrength = between(n, m) || comma,
    beforeCount = between(m && m.from >= n.to ? m : n, q) || comma;
  const of = m && n.from > m.to && /\bof\s*$/i.test(text.slice(m.to, n.from)) ? ' of ' : ' ';
  // With every piece present the word order is known, even if the count is not.
  const whole = shape === 'QNM' || shape === 'NMQ' || shape === 'MNQ' || !!n.tail,
    complete = !!known && whole,
    ahead = complete && (shape === 'QNM' || !!n.tail);
  const close = next ? (/^[\s,.;]*\S+/.exec(text.slice(order.to))?.[0] ?? '.') : '.';
  // Words already certain go in front once instead of being searched.
  const start = ahead ? n.from : order.from,
    after = n.tail ? text.slice(n.to, n.tail) : '';
  const nameFirst = (a: string, s: string) => ' ' + a + after + (s ? beforeStrength + s : ''),
    strengthFirst = (a: string, s: string) => ' ' + (s ? s + of : '') + a + after;
  const programs: Slot[][] = [];
  const kinds: { count: number; name: number }[] = [];
  const add = (at: { count: number; name: number }, ...slots: Slot[]) => {
    kinds.push(at);
    programs.push([...slots, { t: [close] }]);
  };
  if (ahead) add({ count: -1, name: 0 }, slot(nameFirst));
  else if (unsaid) {
    if (shape !== 'MN') add({ count: -1, name: 0 }, slot(nameFirst));
    if (m && shape !== 'NM') add({ count: -1, name: 0 }, slot(strengthFirst));
  } else {
    const spoken = (s: string) =>
      ' ' + (known ? s : s.charAt(0).toUpperCase() + s.slice(1)) + ' of';
    const early = !!q && !!m && q.from < m.from;
    if (silent ? early : !whole || shape === 'QNM')
      add({ count: 0, name: 1 }, amounts(spoken), slot(nameFirst));
    if (silent ? !early : (!whole && !lost) || shape === 'NMQ')
      add(
        { count: 1, name: 0 },
        slot(nameFirst),
        amounts((s) => beforeCount + s),
      );
    if (silent ? !early : (!whole && !lost) || shape === 'MNQ')
      add(
        { count: 1, name: 0 },
        slot(strengthFirst),
        amounts((s) => beforeCount + s),
      );
  }
  // The best spelled readings are always scored in full, whatever the search prefers.
  const pins =
    complete || unsaid ? options.filter((o) => o.spell >= 0.5).slice(0, settings.pins) : [];
  for (const o of pins) {
    const name = title(o.family.label),
      s = write(o.strength);
    const words = /^MNQ?$/.test(shape) ? strengthFirst(name, s) : nameFirst(name, s);
    programs.push([{ t: [ahead || unsaid ? words : words + beforeCount + known] }, { t: [close] }]);
  }
  programs.push([{ t: [' ' + text.slice(start, order.to)] }, { t: [close] }]);
  const paths = await search({
    before: text.slice(0, start).trimEnd(),
    names: only
      ? options.slice(0, 12).map((o) => [title(o.family.label), write(o.strength)].join(' ').trim())
      : [],
    programs,
    pinned: pins.length + 1,
    end: !next,
    prior: !!only,
  });
  const spokenPath = paths.find((p) => p.p === programs.length - 1),
    reference = spokenPath?.a;
  if (!spokenPath || reference === undefined) return;
  const result: Result[] = [];
  for (const p of paths) {
    const kind = kinds[p.p];
    const o = kind ? picks[p.k[kind.name] ?? -1] : pins[p.p - kinds.length],
      c = kind && kind.count >= 0 ? counts[p.k[kind.count] ?? -1] : counts[0];
    if (!o || !c) continue;
    const sold = (x: Product) => (c.unit ? [c.unit] : units).some((u) => offered(x, u));
    if (
      o.family.items.length &&
      !o.family.items.some((x) => sold(x) && matchesStrength(x, o.strength))
    )
      continue;
    const habit = only ? (p.l ?? 0) - (spokenPath.l ?? 0) : 0;
    result.push({
      ...o,
      acoustic: p.a,
      habit,
      total: p.a - settings.habit * habit + c.bias + settings.spell * (o.spell - 1),
      qty: c.qty,
      unit: c.unit,
    });
  }
  result.sort((a, b) => b.total - a.total);
  // Spelling variants of one spoken name are one answer. Keep the spelling nearest to it.
  const merged = new Map<string, Result>();
  for (const r of result) {
    const id = [soundKey(r.family.key), r.strength, r.qty, r.unit].join('|');
    const old = merged.get(id);
    if (!old) merged.set(id, r);
    else if (r.spell > old.spell) merged.set(id, { ...old, family: r.family, spell: r.spell });
  }
  return {
    pool,
    qty: q?.qty ?? 0,
    unit,
    spokenStrength: heard,
    options: [...merged.values()],
    reference,
  };
}

// Whisper reads 30 seconds at a time. A longer take is read in parts. Pauses inside
// an order can be as long as those between orders, so the last order of a part is
// always read again, whole, at the start of the next part.
const rate = 16000,
  step = 320;
function pauses(pcm: Int16Array<ArrayBuffer>) {
  const level: number[] = [];
  for (let i = 0; i + step <= pcm.length; i += step) {
    let v = 0;
    for (let j = i; j < i + step; j++) v += (pcm[j] ?? 0) ** 2;
    level.push(Math.sqrt(v / step));
  }
  const quiet = (level.slice().sort((a, b) => a - b)[Math.floor(level.length * 0.9)] ?? 0) * 0.065;
  const out: { at: number; length: number }[] = [];
  for (let i = 0; i < level.length; i++) {
    const from = i;
    while (i < level.length && (level[i] ?? 0) < quiet) i++;
    if (i - from >= 6)
      out.push({ at: Math.round(((from + i) / 2) * step), length: (i - from) * step });
  }
  return out;
}
// Where a share of the words has been spoken, not counting silence.
function spokenAt(share: number, gaps: { at: number; length: number }[], length: number) {
  const inside = gaps.filter((p) => p.at < length);
  let left = share * (length - inside.reduce((sum, p) => sum + p.length, 0)),
    at = 0;
  for (const p of inside) {
    const quiet = p.at - p.length / 2;
    if (left <= quiet - at) break;
    left -= quiet - at;
    at = quiet + p.length;
  }
  return at + left;
}
// The same order read twice. Only used where two parts of one recording overlap.
function sameOrder(a: string, b: string) {
  const [x, y] = [a, b].map((text) => {
    const order = segment(text)[0],
      n = order?.items.find((i) => i.kind === 'N'),
      q = order?.items.find((i) => i.kind === 'Q'),
      m = order?.items.find((i) => i.kind === 'M');
    return {
      name: n ? letters(text.slice(n.from, n.to)) : '',
      count: q ? [q.qty, q.unit].join(' ') : '',
      strength: m ? extractStrength(text.slice(m.from, m.to)).strength : '',
    };
  });
  return (
    !!x &&
    !!y &&
    x.count === y.count &&
    (!x.strength || !y.strength || x.strength === y.strength) &&
    spelling(x.name, y.name) >= 0.5
  );
}
const written = (text: string) =>
  segment(text).map((o) => {
    const raw = text.slice(o.from, o.to);
    return {
      raw,
      key: raw
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim(),
    };
  });
/** How many orders are written exactly like the one before them. */
export function repeats(text: string) {
  const all = written(text);
  return all.filter((order, i) => i > 0 && order.key === all[i - 1]?.key).length;
}
// Letters and figures a second. The fastest of 200 separate real orders had 17.
const fastest = 25;
/**
 * Whisper can write one spoken order again and again, more so in a short or noisy recording.
 * When that shows, listen once more with extra room. An order that was really said twice is in
 * both readings and stays. A copy that only one reading has was never said. If nobody could
 * have said it all in that time, each order is kept once and the user is asked to check.
 */
export async function readTwice(read: (again: boolean) => Promise<string>, seconds: number) {
  const rushed = (text: string) => text.replace(/[^a-z0-9]/gi, '').length > fastest * seconds;
  const first = await read(false),
    extra = repeats(first);
  if (!extra && !rushed(first)) return { text: first, doubtful: false };
  const second = await read(true),
    left = repeats(second);
  const lost = segment(second).length - left < segment(first).length - extra;
  if (!rushed(second) && (rushed(first) || (left <= extra && !lost)))
    return { text: second, doubtful: false };
  // The helper keeps only its last reading, so going back to the first means reading again.
  if (!rushed(first)) return { text: await read(false), doubtful: false };
  const all = written(first);
  const once = all.filter((order, i) => all.findIndex((x) => x.key === order.key) === i);
  return { text: once.map((order) => order.raw + '.').join(' '), doubtful: true };
}
export type Reader = {
  /** Transcribe samples and keep them available for `end` and `search`. */
  read: (part: Int16Array<ArrayBuffer>, again?: boolean) => Promise<string>;
  /** Sample position in that part where the given opening words finish. */
  end: (words: string) => Promise<number>;
  search: Search;
};

// Letters and figures a second. The slowest of 94 separate recordings had 4.8. An order said
// twice and written once has about half the usual 7.
const slowest = 4.7;
/**
 * Whisper can also write an order once that was said twice. Then the recording is far too long
 * for its words. Listen to each side of the pause in the middle, and believe it only if both
 * sides give the same complete order. The first side is read last, so it is the one kept.
 */
async function saidTwice(
  part: Int16Array<ArrayBuffer>,
  gaps: { at: number; length: number }[],
  text: string,
  read: Reader['read'],
) {
  const speech = part.length - gaps.reduce((sum, p) => sum + p.length, 0);
  if (text.replace(/[^a-z0-9]/gi, '').length > (slowest * speech) / rate)
    return { text, twice: false };
  const middle = gaps
    .map((p) => ({
      at: p.at,
      length: p.length,
      share:
        gaps.reduce((sum, q) => sum - (q.at < p.at ? q.length : 0), p.at - p.length / 2) / speech,
    }))
    .filter((p) => p.share > 0.35 && p.share < 0.65)
    .sort((a, b) => b.length - a.length)[0];
  if (!middle) return { text, twice: false };
  const second = await read(part.subarray(middle.at)),
    first = await read(part.subarray(0, middle.at));
  const complete = (side: string) => {
    const [order, ...more] = segment(side);
    return !more.length && !!order?.items.some((i) => i.kind === 'Q' && i.qty);
  };
  if (complete(first) && complete(second) && sameOrder(first, second) && sameOrder(first, text))
    return { text: first, twice: true };
  return { text: await read(part), twice: false };
}

// Chance, in log odds, that the best stock reading is what was said. Fitted on separate
// recordings of single orders, each with its medicine in stock and with it removed, and
// assuming that 95 in 100 requests are for something in stock. `pool` is how many medicines
// competed, as a tenfold step: the best of a few is less telling than the best of many.
// Sound is judged per letter, since a longer name collects more mismatch by its length alone.
// Nothing here depends on sales.
const odds = {
  first: { base: 0.348, sound: 1.883, spell: 1.933, lead: 0.227, pool: 0.145 },
  both: {
    base: 0.256,
    sound: 1.151,
    spell: 0.787,
    lead: 0.174,
    again: 1.668,
    ahead: 0.096,
    habit: -0.106,
    pool: 0.579,
  },
};
// Clear enough to skip the second look, and more likely right than wrong after it.
const clear = 2,
  likely = 0;
const tens = (n: number) => Math.log10(Math.max(1, n));
function features(look: Reread) {
  const best = look.options[0];
  if (!best) return { sound: -50, spell: 0, lead: 0, habit: 0 };
  const rival = look.options.find((o) => spelling(o.family.key, best.family.key) < 0.78);
  return {
    sound: (best.acoustic - look.reference) / Math.max(4, best.family.key.length),
    spell: best.spell,
    // Another strength of the same medicine is not a rival, and a large lead says no more.
    lead: rival ? Math.min(20, best.total - rival.total) : 20,
    habit: best.habit,
  };
}
export function firstOdds(look: Reread) {
  const w = odds.first,
    x = features(look);
  return (
    w.base + w.sound * x.sound + w.spell * x.spell + w.lead * x.lead + w.pool * tens(look.pool)
  );
}
export function finalOdds(first: Reread, second: Reread) {
  const w = odds.both,
    a = features(first),
    b = features(second);
  const same = first.options[0]?.family === second.options[0]?.family;
  return (
    w.base +
    w.sound * a.sound +
    w.spell * b.spell +
    (same ? w.lead * a.lead : 0) +
    w.again * b.sound +
    w.ahead * b.lead +
    w.habit * b.habit +
    w.pool * tens(first.pool)
  );
}
/** Recheck one order, first on sound alone and then expecting the closest stock names. */
export async function recheck(
  products: ReadonlyMap<string, Product>,
  text: string,
  order: Order,
  next: Order | undefined,
  search: Search,
  { exclude, always }: { exclude?: (f: Family) => boolean; always?: boolean } = {},
): Promise<{ first?: Reread; second?: Reread; answer?: Reread; odds: number }> {
  const first = await readOrder(products, text, order, next, search, { exclude });
  if (!first) return { odds: -Infinity };
  // A strength that was not asked for is never an answer, however clear the name is.
  const fits = (look: Reread) => !!look.options[0] && !look.options[0].changed;
  const sure = firstOdds(first);
  if (!always && sure >= clear && fits(first)) return { first, answer: first, odds: sure };
  const n = order.items.find((x) => x.kind === 'N');
  const keys = n ? readings(text.slice(n.from, n.to), n.wide) : [];
  const near = stockFamilies(products)
    .filter((f) => !exclude?.(f))
    .map((f) => ({ f, s: Math.max(0, ...keys.map((k) => spelling(k, f.key))) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 5);
  const only = new Set([
    ...first.options.slice(0, 5).map((o) => o.family),
    ...near.map((x) => x.f),
  ]);
  const second = await readOrder(products, text, order, next, search, { only });
  if (!second) return { first, odds: sure };
  const final = finalOdds(first, second);
  return {
    first,
    second,
    odds: final,
    ...(final >= likely && fits(second) ? { answer: second } : {}),
  };
}

/** Read, split and recheck a complete recording. Never adds or drops a spoken order. */
export async function readOrders(
  products: ReadonlyMap<string, Product>,
  pcm: Int16Array<ArrayBuffer>,
  reader: Reader,
  trace?: (r: unknown) => void,
) {
  const texts: string[] = [];
  const lines: Line[] = [];
  let failed = false;
  // A failed recheck keeps the first reading, which the caller asks the user to verify.
  const attempt = async <T>(run: () => Promise<T>) => {
    if (failed) return undefined;
    try {
      return await run();
    } catch {
      failed = true;
      return undefined;
    }
  };
  let rest = pcm;
  // Orders already kept from the part before, and the one that the next part starts with.
  let done: string[] = [],
    awaited = '';
  for (;;) {
    const long = rest.length > settings.window * rate;
    const gaps = pauses(rest);
    let part = rest;
    if (long) {
      const limit = settings.window * rate;
      const cut = gaps
        .filter((p) => p.at <= limit && p.at > limit - 6 * rate)
        .sort((a, b) => b.length - a.length)[0];
      part = rest.subarray(0, cut?.at ?? limit);
    }
    const quiet = gaps.reduce((sum, p) => sum + (p.at < part.length ? p.length : 0), 0);
    const reading = await readTwice(
      (again) => reader.read(part, again),
      Math.max(1, (part.length - quiet) / rate),
    );
    if (reading.doubtful) failed = true;
    const alone = rest === pcm && !long && segment(reading.text).length === 1;
    const { text, twice } = (alone
      ? await attempt(() => saidTwice(part, gaps, reading.text, reader.read))
      : undefined) ?? { text: reading.text, twice: false };
    const orders = segment(text).map((o) => withoutCount(products, text, o));
    const raw = orders.map((o) => text.slice(o.from, o.to));
    // If this part still starts too early, its first orders are ones already kept.
    const again = [1, 2, 3, 4].find(
      (n) =>
        !!awaited &&
        n <= done.length &&
        !sameOrder(raw[0] ?? '', awaited) &&
        sameOrder(raw[n] ?? '', awaited) &&
        raw.slice(1, n).every((r, i) => sameOrder(r, done[done.length - n + 1 + i] ?? '')),
    );
    let kept = orders.length,
      resume = part.length;
    // The last order may be cut, so it is read again from its start. Without a pause there
    // the start is only a guess that could lose a word. Then go back to an earlier order.
    for (let k = orders.length - 1; long && k > 0 && k >= orders.length - 3; k--) {
      const words = text.slice(0, orders[k]?.from).replace(/\s+$/, '');
      const at = await attempt(() => reader.end(words));
      if (at === undefined) break;
      // The decoder can confuse this place with an earlier one that has the same words. In 90
      // long takes the right place was always within 3 seconds of where the words should be.
      const guess = spokenAt(words.length / text.trimEnd().length, gaps, part.length);
      trace?.({ seam: at / rate, guess: guess / rate });
      if (Math.abs(at - guess) > 3 * rate) continue;
      const pause = gaps
        .map((p) => ({ ...p, off: Math.max(0, Math.abs(p.at - at) - p.length / 2) }))
        .filter((p) => p.off < 0.6 * rate)
        .sort((a, b) => b.length - 2 * b.off - (a.length - 2 * a.off))[0];
      const from = pause?.at ?? at - 0.3 * rate;
      if (from <= 4 * rate || from >= part.length) continue;
      const fits = rest.length - from <= settings.window * rate;
      if (kept === orders.length || (pause && fits)) {
        kept = k;
        resume = Math.round(from);
      }
      if (pause || !fits) break;
    }
    texts.push(text.slice(again ? orders[again]?.from : 0, orders[kept]?.from));
    for (const [j, order] of orders.slice(0, kept).entries()) {
      if (again && j < again) continue;
      const [line] = matchList(
        products,
        (raw[j] ?? '').replace(/\bfor (?=(?:tablets|capsules|strips|tubes|bottles)\b)/gi, 'four '),
      );
      if (line && certain(line) && !resembles(products, line)) {
        trace?.({ raw: raw[j], line });
        const unclear = order.items.some((x) => x.kind === 'Q' && !x.qty && !x.part);
        lines.push(unclear ? { ...line, guessed: true } : line);
        continue;
      }
      const result = await attempt(() =>
        recheck(products, text, order, orders[j + 1], reader.search),
      );
      trace?.({ raw: raw[j], line, ...result });
      lines.push(settle(products, line, text, order, result));
    }
    const [only] = lines;
    if (twice && only) {
      lines.push({ ...only });
      texts.push(text);
    }
    if (!long) break;
    done = raw.slice(again ?? 0, kept);
    awaited = raw[kept] ?? '';
    rest = rest.subarray(resume);
  }
  return { lines, texts, failed };
}
// The name is at least as close to a medicine that stock does not have, as with prednisone and
// prednisolone. The recording then has to decide between them.
const resembles = (products: ReadonlyMap<string, Product>, line: Line) => {
  const name = letters(line.name);
  return notStocked(products).some(
    (f) => spelling(name, f.key) >= Math.max(settings.other, line.confidence - 0.05),
  );
};
/**
 * For a reader that cannot recheck the sound. The name that was written is that of a medicine
 * stock does not have, so a similar name is not put forward as the answer.
 */
export function withoutLookalikes<T extends { name: string; choices: Product[] }>(
  products: ReadonlyMap<string, Product>,
  lines: T[],
): (T & { unsure?: boolean; absent?: boolean })[] {
  const other = new Set(notStocked(products).map((f) => f.key));
  return lines.map((line) =>
    other.has(letters(line.name)) ? { ...line, unsure: true, absent: true, ambiguous: true } : line,
  );
}
// A complete order whose name is close to one medicine and clearly apart from the next.
const certain = (line: Line) =>
  line.choices.length > 0 &&
  !!line.qty &&
  !!line.unit &&
  !line.uncertain &&
  settings.certain.some(([near, lead]) => line.confidence >= near && line.gap >= lead);
function settle(
  products: ReadonlyMap<string, Product>,
  line: Line | undefined,
  text: string,
  order: Order,
  result: Awaited<ReturnType<typeof recheck>> | undefined,
): Line {
  const q = order.items.find((x) => x.kind === 'Q'),
    n = order.items.find((x) => x.kind === 'N');
  const said = n ? text.slice(n.from, n.to) : '';
  if (!result && line) return { ...line, ambiguous: true };
  const { first, second, answer } = result ?? {};
  const m = order.items.findLast((x) => x.kind === 'M');
  const spoken =
    first?.spokenStrength ?? (m ? extractStrength(text.slice(m.from, m.to)).strength : '');
  const stock = (o: Result) => {
    const all = o.unit
      ? (matchList(products, `${o.qty} ${o.unit} of ${o.family.label} ${o.strength}`)[0]?.choices ??
        [])
      : o.family.items.filter((p) => matchesStrength(p, o.strength));
    // Several products can share the name. The type that was heard, such as XR, goes first.
    const fit = (p: Product) =>
      !o.family.items.includes(p)
        ? -1
        : letters(p.brandName).startsWith(o.family.key)
          ? typeFit(p, said)
          : 0;
    return all
      .map((p) => ({ p, fit: fit(p) }))
      .sort((a, b) => b.fit - a.fit)
      .map((x) => x.p);
  };
  const found = answer?.options[0];
  // The recording fits a medicine that stock does not have.
  const absent = !!found && !found.family.items.length;
  const best = absent ? undefined : found;
  const own = best ? stock(best) : [];
  // Another medicine that fits the recording almost as well belongs in the same list.
  const alike = (best ? (answer?.options ?? []) : [])
    .filter(
      (o) => o.family.items.length && !o.changed && best && best.total - o.total < settings.alike,
    )
    .flatMap((o) => stock(o).slice(0, 2))
    .filter((p) => !own.includes(p));
  const choices = [...new Set([...own.slice(0, 3), ...alike.slice(0, 4), ...own])].slice(0, 16);
  if (answer && best && choices.length) {
    const rival = answer.options.find(
      (o) => o.family !== best.family || o.strength !== best.strength,
    );
    return {
      name: said,
      qty: best.qty,
      unit: best.unit,
      inferred: line?.inferred ?? false,
      uncertain: false,
      strength: best.strength,
      ...(best.qty && best.qty !== q?.qty ? { guessed: true } : {}),
      ...(spoken !== best.strength && order.items.some((x) => x.kind === 'M')
        ? { heard: spoken || 'unclear' }
        : {}),
      choices,
      confidence: 1 / (1 + Math.exp(-(result?.odds ?? 0))),
      gap: rival ? best.total - rival.total : 1,
      ambiguous: true,
    };
  }
  // Nothing in stock fits well enough. Keep the order and offer possible matches only.
  const possible = [...(second?.options ?? []), ...(first?.options ?? [])]
    .filter((o) => o.family.items.length)
    .sort((a, b) => b.total - a.total)
    .slice(0, 4)
    .flatMap((o) => stock(o).slice(0, 3));
  return {
    name: said || (line?.name ?? ''),
    qty: q?.qty ?? 0,
    unit: q?.unit ?? n?.unit ?? '',
    strength: spoken,
    uncertain: false,
    inferred: false,
    choices: [...new Set([...possible, ...(line?.choices ?? [])])].slice(0, 12),
    confidence: 0,
    gap: 0,
    ambiguous: true,
    unsure: true,
    ...(absent ? { absent } : {}),
  };
}
// Pack counts and pack volumes in a product name say nothing about its strength.
const packing = /\bx\s?\d+\b|\b\d+\s?x\s?\d+\b|\b\d+\s?'?s\b|\b\d+(?:\.\d+)?\s?(?:ml|l)\b/gi;
function listsNoStrength(p: Product, strength: string) {
  const texts = [p.strengthValue + ' ' + p.strengthUnit, p.brandName, p.genericName].map((t) =>
    t.replace(packing, ' '),
  );
  if (texts.some((t) => extractStrength(t).strength)) return false;
  // "Metformin Denk 500" names a strength without its unit. It must be the one asked for.
  const said: string[] = strength.match(/\d+(?:\.\d+)?/g) ?? [];
  return (texts.join(' ').match(/\d+(?:\.\d+)?/g) ?? []).every((n) => said.includes(n));
}
const listedStrength = (p: Product) =>
  extractStrength(p.strengthValue + ' ' + p.strengthUnit).strength ||
  extractStrength(p.brandName).strength;
const size = (s: string) => parseFloat(s) * (/ mcg/.test(s) ? 1 : / mg/.test(s) ? 1e3 : 1e6);
/**
 * Nothing in stock has the spoken name and strength, but the name may be there on a product
 * whose record gives no strength. Put those forward to be checked against the pack. A product
 * that lists another strength is never among them. If there are only such products, say which
 * strengths stock lists, so that a wrong record is not mistaken for a name that was misheard.
 */
export function withUnlisted(
  products: ReadonlyMap<string, Product>,
  line: Line,
): Line & { unlisted?: boolean; listed?: { name: string; strengths: string[] } } {
  if (!line.strength || line.uncertain || line.absent || (line.choices.length && !line.unsure))
    return line;
  const name = letters(line.name),
    single = /^[^a-z]*[a-z]+[^a-z]*$/i.test(line.name);
  if (name.length < 5) return line;
  // Two different medicines are never near each other, however alike they are written.
  const near = (key: string) =>
    key === name || (!(medicineNames.has(name) && medicineNames.has(key)) && close(key));
  const close = (key: string) =>
    soundKey(key) === soundKey(name) ||
    (key.startsWith(name) && key.length <= name.length + 2) ||
    (key.length >= 5 && spelling(name, key) >= 0.85);
  const nearLabel = (label: string) =>
    near(letters(label)) || (single && near(letters(label.split(' ')[0] ?? '')));
  const same = stockFamilies(products).filter((f) => nearLabel(f.label));
  const items = [...new Set(same.flatMap((f) => f.items))].filter(
    (p) => !line.unit || offered(p, line.unit),
  );
  const all = [...new Set(items.map(listedStrength).filter(Boolean))],
    simple = all.filter((x) => !x.includes(' + '));
  const strengths = simple.length ? simple : all;
  // The strength is there after all, under a name that stock spells differently.
  const spelled = items.filter((p) => matchesStrength(p, line.strength));
  // When the name is listed with strengths, another brand without one is no better a guess.
  const found = items.filter(
    (p) =>
      listsNoStrength(p, line.strength) &&
      (!strengths.length || nearLabel(familyLabel(p.brandName))),
  );
  const lead = (list: Product[]) =>
    list
      .sort(
        (a, b) =>
          Number(b.totalSellableBase > 0) - Number(a.totalSellableBase > 0) ||
          (b.sales90Days ?? 0) - (a.sales90Days ?? 0),
      )
      .slice(0, 8);
  const choices = (list: Product[]) => [...new Set([...lead(list), ...line.choices])].slice(0, 12);
  if (spelled.length) return { ...line, choices: choices(spelled), unsure: false, ambiguous: true };
  if (found.length)
    return { ...line, choices: choices(found), unsure: false, ambiguous: true, unlisted: true };
  if (!strengths.length) return line;
  strengths.sort((a, b) => size(a) - size(b));
  const listed = {
    name: title((same.find((f) => letters(f.label) === name) ?? same[0])?.label ?? line.name),
    strengths: strengths.slice(0, 5),
  };
  return { ...line, unsure: true, ambiguous: true, listed };
}
/** The words shown as heard. A name that ends in figures is kept apart from the strength. */
export const heardText = (name: string, strength: string) =>
  name + (strength ? (/\d\W*$/.test(name) ? ' · ' : ' ') + strength : '');
