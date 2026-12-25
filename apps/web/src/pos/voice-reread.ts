import type { PosProductRecord as Product } from './RetailPos.js';
import {
  asSpoken,
  extractStrength,
  labelStrength,
  loosely,
  matchesStrength,
} from './voice-strength.js';
import {
  alike,
  matchList,
  offered,
  speller,
  spelling,
  spellOut,
  soundKey,
  familyLabel,
  typed,
  typeFit,
} from './voice-recovery-match.js';
import { medicineNames, registeredFigures, registeredNames } from './voice-names.js';
import { afterwards, asides, correction, leading, numbers, type Aside } from './voice-talk.js';
import { formOf, unitName } from './voice-units.js';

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
  /** The medicine that stock does not have, spelled as in the register. */
  known?: string;
  /** Two medicines with nearly the same name that both fit. The dispenser has to choose. */
  either?: string[];
  /** The speaker took this order back. It stays in sight and is not sold. */
  cancelled?: boolean;
  /** The medicine is in stock, but only in these strengths. */
  listed?: { name: string; strengths: string[] };
  /** What was asked for is a kind of product, such as "cough syrup". */
  kind?: string;
  /** Stock has nothing that fits with only this medicine in it. The choices are mixtures. */
  mixed?: string;
};

// What stock is sold in, and every other word for it that is counted when it is heard.
const sellingUnits = 'strip|tablet|capsule|bottle|tube|vial|sachet|inhaler|box|pack|ampoule';
const unitWords =
  sellingUnits +
  '|packet|blister|tab|cap|pill|piece|ampule|ampul|ampel|injection|suppositor(?:y|ie)|pessar(?:y|ie)';
const amount = '\\d+(?:\\.\\d+)?';
const measure = new RegExp(
  `(?:(?<![\\d.])(?:${amount}\\s*/\\s*)?(?:\\d{1,3},(?=\\d{3}(?!\\d)))?${amount}(?:\\s+and\\s+(?:a\\s+)?(?:half|quarter|three\\s+quarters))?|(?<![a-z])(?:for|to)\\s+100|(?<![a-z])(?:${numbers.join('|')}))\\s*(?:mcg|micrograms?|mg|milligrams?|grams?|g|ml|millilit(?:er|re)s?|iu|%|percent)(?![a-z])` +
    `(?:\\s*(?:/|per)\\s*(?:${amount}\\s*)?(?:mls?|millilit(?:er|re)s?|dose|mg)(?![a-z]))?`,
  'gi',
);
// Any word directly before a selling unit sits where the count belongs.
const count = new RegExp(`(?<![a-z0-9.-])([a-z]+|\\d+)\\s+(${unitWords})(?:es|s)?(?![a-z])`, 'gi');

// "One salbutamol inhaler". Overlapping, so that every count in a run of words is tried.
const named = new RegExp(
  `(?<![a-z0-9.-])(?=(an?|${numbers.join('|')}|\\d{1,3})(?:\\s+|-|\\.\\s+)((?:[a-z][a-z-]*\\s+){0,2}[a-z][a-z-]{2,}|(?:[a-z]\\.?\\s+){1,3}[a-z])\\s+(${unitWords})(?:es|s)?(?![a-z]|\\s+of(?![a-z])))`,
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
  /(?<![a-z0-9.])(?:\d+(?:st|nd|rd|th)|for|to|too|and|then|than|(?<=(?:^|[.,;!?])\s*)[a-z]+(?:\s+[a-z]+)?)\s*(?:mg|milligrams?)(?![a-z])/gi;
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
const said = [...numbers, 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
// Counts in more than one word: "a hundred tablets", "a couple of strips".
const several = new RegExp(
  `(?<![a-z0-9.-])(?:(?:(an?|${numbers.slice(0, 9).join('|')}|[1-9])\\s+)?(hundred)|(?:an?\\s+)?(couple|pair)(?:\\s+of)?)\\s+(${unitWords})(?:es|s)?(?![a-z])`,
  'gi',
);
// "A few strips" and "ten to fifteen tablets" are no count. The dispenser enters what is meant.
const vague = new RegExp(
  `(?<![a-z0-9.-])(?:(?:(?:an?|the)\\s+)?(?:few|some|several|zero|quarter|third|enough)(?:\\s+of)?(?:\\s+an?)?|(?:${said.join('|')}|\\d{1,3})\\s*(?:-|–|to|or)\\s*(?:${said.join('|')}|\\d{1,3}))\\s+(${unitWords})(?:es|s)?(?![a-z])`,
  'gi',
);
// "One dose" is a full course, which can be any number of tablets.
const course = new RegExp(
  `(?<![a-z0-9.-])(?:an?|${numbers.join('|')}|\\d{1,2})\\s+(?:dose|course)s?(?![a-z])`,
  'gi',
);
// "Furosemide 40 mg times ten".
const times = new RegExp(
  `(?<![a-z0-9])(?:x|×|times|tines)\\s*(${numbers.join('|')}|\\d{1,3})(?=\\s*(?:[,.;!?]|$))`,
  'gi',
);
const sized = new RegExp(
  `(?<![a-z0-9.-])(${numbers.join('|')}|\\d{1,3})[\\s-]+(\\d{1,2}\\s*(?:mls?|mil|cc))(?=\\s+(?:syringes?|cannulas?|gloves)(?![a-z]))`,
  'gi',
);
// "Tablets of metformin" at the start of an order has lost its count.
const headless = new RegExp(`(?<=(?:^|[.,;!?])\\s*)(${unitWords})(?:es|s)?\\s+of(?![a-z])`, 'gi');
// "One vio of ampicillin" starts an order as well. Its unit was misheard and has to be chosen. A
// number is no unit, as in "two hundred of", and nor is a name, as in "two Panadol of 500 mg".
const noUnit = `${unitWords}|${said.join('|')}|hundred|thousand|dozen|couple|pair|half|halve|third|quarter|kind|type|sort|brand|day|week|month|hour|time|percent`;
const unknown = new RegExp(
  `(?<=(?:^|[.,;!?]\\s)\\s*)(${numbers.join('|')}|\\d{1,3})\\s+(?!(?:${noUnit})(?:es|s)?\\s)[a-z]{3,10}(?=\\s+of\\s+(?!\\d|(?:${said.join('|')}|hundred|point)(?![a-z])))`,
  'gi',
);
// "Quantity ten tablets".
const announced = /(?<![a-z])(?:quantity|qty|quantities)(?:\s+(?:is|of))?[\s:,]*$/i;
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
  /** "One dose" or "a course", which stands for any number of units. */
  course?: boolean;
  /** The amount was heard, but it is not certain that it is one. */
  loose?: boolean;
  /** A count that is written, though it can also be part of the name. */
  hint?: number;
  /** The form that was said after this name, as in "diclofenac gel". It ends at `tail`. */
  form?: string;
  /** Where the unit after this name ends, as in "one salbutamol inhaler". Then `unit` is it. */
  tail?: number;
  /** A name together with a small word after it, which may be how its ending was heard. */
  wide?: string;
  /** What stock makes of figures that name no unit, such as "80 480" for 80 mg + 480 mg. */
  strength?: string;
  /** Those figures were written differently and have to be checked. */
  doubt?: boolean;
};
function quantity(word: string) {
  const w = word.toLowerCase();
  if (w === 'a' || w === 'an') return 1;
  if (w === 'for') return 4;
  if (w === 'to' || w === 'too') return 2;
  const n = /^\d+$/.test(w) ? Number(w) : numbers.indexOf(w) + 1;
  return n > 0 && n <= 999 ? n : 0;
}
function items(text: string, talk: Aside[]): Item[] {
  const fixed: Item[] = [];
  const aside = (from: number, to: number) => talk.some((t) => from < t.to && to > t.from);
  // "Five 5 ml syringes" may be written "5-5 ml syringes".
  for (const m of text.matchAll(sized))
    fixed.push(
      {
        kind: 'Q',
        from: m.index,
        to: m.index + (m[1]?.length ?? 0),
        qty: quantity(m[1] ?? ''),
        unit: '',
        loose: true,
      },
      {
        kind: 'M',
        from: m.index + m[0].indexOf(m[2] ?? '', m[1]?.length ?? 0),
        to: m.index + m[0].length,
      },
    );
  for (const pattern of [measure, blurred])
    for (const m of text.matchAll(pattern))
      if (
        !aside(m.index, m.index + m[0].length) &&
        !fixed.some((f) => m.index < f.to && m.index + m[0].length > f.from)
      )
        fixed.push({ kind: 'M', from: m.index, to: m.index + m[0].length });
  const taken = (from: number, to: number) =>
    fixed.some((f) => from < f.to && to > f.from) || aside(from, to);
  const counted = (m: RegExpExecArray, unit: string, rest: Partial<Item>) => {
    const to = m.index + m[0].length;
    if (!taken(m.index, to)) fixed.push({ kind: 'Q', from: m.index, to, unit, ...rest });
  };
  for (const m of text.matchAll(several))
    counted(m, unitName(m[4] ?? ''), { qty: m[2] ? 100 * quantity(m[1] ?? 'a') : 2 });
  for (const m of text.matchAll(vague)) counted(m, unitName(m[1] ?? ''), { qty: 0, part: true });
  for (const m of text.matchAll(course)) counted(m, '', { qty: 0, part: true, course: true });
  for (const m of text.matchAll(headless)) counted(m, unitName(m[1] ?? ''), { qty: 0, part: true });
  for (const m of text.matchAll(times)) counted(m, '', { qty: quantity(m[1] ?? ''), loose: true });
  for (const m of text.matchAll(dozens)) {
    const many = (m[1] ?? 'a').toLowerCase();
    fixed.push({
      kind: 'Q',
      from: m.index,
      to: m.index + m[0].length,
      qty: many === 'half' ? 6 : 12 * quantity(many),
      unit: unitName(m[2] ?? ''),
    });
  }
  for (const m of text.matchAll(halves))
    if (!taken(m.index, m.index + m[0].length))
      fixed.push({
        kind: 'Q',
        from: m.index,
        to: m.index + m[0].length,
        qty: 0,
        unit: unitName(m[1] ?? ''),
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
    // "1. Salbutamol inhaler" can also be the first of a list.
    const loose = text.charAt(m.index + many.length) === '.';
    const amount = { qty: quantity(many), unit: unitName(unit), ...(loose ? { loose } : {}) };
    fixed.push({ kind: 'Q', from: m.index, to: m.index + many.length, ...amount });
    tails.push({ from, to, tail });
  }
  for (const m of text.matchAll(count)) {
    const from = m.index,
      to = from + m[0].length;
    if (taken(from, to) || tails.some((t) => from < t.tail && to > t.from)) continue;
    // "Piece" and "pill" say nothing about the unit and can be part of a misheard name. Unlike
    // before "tablets", another word there is no count.
    if (!unitName(m[2] ?? '') && !quantity(m[1] ?? '')) continue;
    fixed.push({
      kind: 'Q',
      from,
      to,
      qty: quantity(m[1] ?? ''),
      unit: unitName(m[2] ?? ''),
    });
  }
  for (const m of text.matchAll(glued))
    if (!taken(m.index, m.index + m[0].length))
      fixed.push({
        kind: 'Q',
        from: m.index,
        to: m.index + m[0].length,
        qty: quantity(m[1] ?? ''),
        unit: unitName(m[2] ?? ''),
      });
  for (const m of text.matchAll(unknown)) counted(m, '', { qty: quantity(m[1] ?? '') });
  for (const m of text.matchAll(merged))
    if (!taken(m.index, m.index + m[0].length))
      fixed.push({
        kind: 'Q',
        from: m.index,
        to: m.index + m[0].length,
        qty: 0,
        unit: unitName(m[1] ?? ''),
      });
  for (const f of fixed) {
    const word = f.kind === 'Q' ? announced.exec(text.slice(0, f.from)) : null;
    if (word) f.from = word.index;
  }
  fixed.sort((a, b) => a.from - b.from);
  // "Ten tablets of metformin tablets" and "metformin tablets 500 mg, two strips" have one count
  // and also name the form. The word before the form is then the name.
  for (const [i, f] of fixed.entries()) {
    const name =
      f.kind === 'Q' && !f.qty && !f.part && /^[a-z]{6,}(?=\s)/i.exec(text.slice(f.from));
    const before = fixed[i - 1],
      after = fixed[i + 1]?.kind === 'M' ? fixed[i + 2] : fixed[i + 1];
    if (!name) continue;
    const first =
      before?.kind === 'Q' && !!before.qty && /^\s+of\s+$/i.test(text.slice(before.to, f.from));
    // Nothing but the strength may stand between the name and its count.
    const middle = after?.kind === 'Q' && after.qty ? text.slice(f.to, after.from) : '-';
    const second = !/[a-z]|[.;!?]\s|-/i.test(middle.replace(measure, ' '));
    if (!first && !second) continue;
    fixed.splice(i, 1, { kind: 'N', from: f.from, to: f.from + name[0].length, tail: f.to });
  }
  const out: Item[] = [];
  let at = 0;
  const words = (end: number) => {
    // Talk inside a name parts it, as in "metformin, sorry, furosemide".
    const inside = talk.find((t) => t.to > at && t.from < end);
    if (inside) {
      if (inside.from > at) words(inside.from);
      at = Math.max(at, inside.to);
      if (at < end) words(end);
      return;
    }
    const part = text.slice(at, end);
    let lead = /^(?:[\s,.;:!?]|(?:of|and)(?![a-z]))*/i.exec(part)?.[0].length ?? 0;
    lead += leading(part.slice(lead), !/[a-z0-9]/i.test(text.slice(0, at)));
    const tail = /(?:[\s,.;:!?]|(?<![a-z])(?:of|and))*$/i.exec(part.slice(lead))?.[0].length ?? 0;
    // "Metformin 500 mg tablets, five strips" names the form as well as the unit.
    const form = new RegExp(`^(?:${unitWords})(?:es|s)?$`, 'i');
    const said = part.slice(lead, part.length - tail);
    // "Ten tablets of X 40 mg for John".
    const done =
      out.at(-1)?.kind !== 'N' && out.length > 1 && !/[.;!?]\s/.test(part.slice(0, lead));
    const next = fixed.find((f) => f.from >= end);
    // "Two, sorry, three tablets" and "furosemide 40 mg, ten" have a count there and no name.
    const alone = new RegExp(`^(?:${numbers.join('|')})$`, 'i').test(said);
    const fixes = talk.some(
      (t) => t.fix && t.from >= end && !/[a-z0-9]/i.test(text.slice(end, t.from)),
    );
    const last =
      out.at(-1)?.kind === 'M' && (!next || /[.;!?]\s/.test(text.slice(end - 1, next.from)));
    // "No, three." changes the order before it.
    const changes =
      /[.;!?]\s*$/.test(part) &&
      talk.some(
        (t) => t.fix && t.to <= at + lead && !/[a-z0-9]/i.test(text.slice(t.to, at + lead)),
      );
    if (alone && (fixes || last || changes)) return;
    if (done && afterwards(said) && !(next?.kind === 'M' && next.from - end < 3)) return;
    if (/[a-z]/i.test(said) && !(at && form.test(said)))
      out.push({ kind: 'N', from: at + lead, to: end - tail, wide: part.slice(lead) });
  };
  for (const f of fixed) {
    words(f.from);
    out.push(f);
    at = f.to;
    const t = tails.find((x) => x.from >= f.to && !/[^\s.-]/.test(text.slice(f.to, x.from)));
    if (!t) continue;
    out.push({ kind: 'N', from: t.from, to: t.to, tail: t.tail });
    at = t.tail;
  }
  words(text.length);
  return corrected(text, out, talk);
}
// "Two tablets, no, three tablets" and "metformin, sorry, furosemide" put one thing in place of
// another of the same kind. The new count is still shown to be checked.
function corrected(text: string, all: Item[], talk: Aside[]): Item[] {
  let out = all;
  for (const f of talk.filter((t) => t.fix)) {
    const before = out.findLast((x) => x.to <= f.from),
      after = out.find((x) => x.from >= f.to);
    const near = (from: number, to: number) => !/[a-z0-9]/i.test(text.slice(from, to));
    if (!before || !after || before.kind !== after.kind) continue;
    if (!near(before.to, f.from) || !near(f.to, after.from)) continue;
    // After a full stop it can also be about the order that was just completed.
    if (/[.;!?]/.test(text.slice(before.to, f.from))) continue;
    out = out
      .filter((x) => x !== before)
      .map((x) => (x === after && x.kind === 'Q' ? { ...x, loose: true } : x));
  }
  return out;
}
// "Zenta-8 tablets" can be a name and a count, or a name such as Omega-3. The count is unclear, so
// it is worked out from the recording and marked to be checked.
const hyphened = new RegExp(`(?<=[a-z])-(?=\\d{1,2}\\s+((?:${unitWords})(?:es|s)?)$)`, 'i');
function withCount(text: string, order: Order): Order {
  const last = order.items.at(-1);
  if (last?.kind !== 'N' || last.tail || order.items.some((x) => x.kind === 'Q')) return order;
  const found = hyphened.exec(text.slice(last.from, last.to));
  if (!found) return order;
  const at = last.from + found.index,
    unit = (found[1] ?? '').toLowerCase();
  const hint = parseInt(text.slice(at + 1), 10);
  const count: Item = { kind: 'Q', from: at + 1, to: last.to, qty: 0, unit: unitName(unit), hint };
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
  // Less than a strength taken from the order before it, as with "furosemide 40 mg and thanks".
  N: 2.1,
  Q: 3,
  M: 3,
};
export type Order = {
  from: number;
  to: number;
  items: Item[];
  /** Taken back by the speaker, as in "cancel that". */
  cancelled?: boolean;
  /** A count that was said once for several orders, as in "ten tablets each". */
  each?: { qty: number; unit: string };
  /** Only a strength was said. The name is that of the order before it. */
  sameName?: boolean;
  /** Where a correction of this order ends that has been dealt with. */
  until?: number;
};
// The cheapest way to read the pieces as orders: for each end, its cost and where its order starts.
function plan(text: string, all: Item[]) {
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
  return best;
}
// Where one name can end and another start: a mark, "and", or the form of the first one.
const partings =
  /[.,;!?]\s+(?:and\s+)?|\s+and\s+|(?<=\b(?:cream|gel|ointment|lotion|syrup|suspension|drops))\s+/gi;
// In "two tubes of clotrimazole cream. Hydralazine 25 mg, thirty tablets" no count or strength
// stands between the two names. They are parted only if the other pieces then fit clearly better.
function parted(text: string, all: Item[]): Item[] {
  const cost = (x: Item[]) => plan(text, x).at(-1)?.cost ?? 0;
  let out = all,
    least = cost(all);
  for (const n of all) {
    if (n.kind !== 'N' || n.tail) continue;
    let rest = n;
    for (const m of text.slice(n.from, n.to).matchAll(partings)) {
      const end = n.from + m.index,
        next = end + m[0].length;
      const spelled = (from: number, to: number) => letters(text.slice(from, to)).length > 3;
      if (!spelled(rest.from, end) || !spelled(next, n.to)) continue;
      const first: Item = { ...rest, to: end, wide: text.slice(rest.from, end) },
        second: Item = { ...rest, from: next, wide: rest.wide?.slice(next - rest.from) ?? '' };
      const tried = out.flatMap((x) => (x === rest ? [first, second] : [x]));
      const now = cost(tried);
      if (now + 0.5 > least) continue;
      out = tried;
      least = now;
      rest = second;
    }
  }
  return out;
}
/** Split a reading into orders with every piece assigned once and in the order spoken. */
export function segment(text: string): Order[] {
  const talk = asides(text),
    all = parted(text, items(text, talk)),
    best = plan(text, all);
  const out: Order[] = [];
  for (let end = all.length; end > 0; end = best[end]?.from ?? 0) {
    const part = all.slice(best[end]?.from ?? 0, end);
    const first = part[0],
      last = part.at(-1);
    if (first && last) out.unshift({ from: first.from, to: last.tail ?? last.to, items: part });
  }
  const orders = replaced(text, out, talk);
  return orders.map((order, i) => {
    const next = orders[i + 1]?.from ?? text.length;
    const whole = runTogether(text, withCount(text, order));
    return withName(text, afterThought(text, whole, talk, next), orders[i - 1]?.to ?? 0);
  });
}
// "Furosemide 40 mg, two tablets. No, three tablets." Alone after a correction, a count replaces
// the one before it.
function replaced(text: string, orders: Order[], talk: Aside[]): Order[] {
  const out: Order[] = [];
  for (const order of orders) {
    const before = out.at(-1),
      [q] = order.items;
    const old = before?.items.find((x) => x.kind === 'Q');
    const fix = before && talk.find((t) => t.fix && t.from >= before.to && t.to <= order.from);
    if (!before || !old || !fix || order.items.length > 1 || q?.kind !== 'Q' || !q.qty) {
      out.push(order);
      continue;
    }
    const count: Item = { ...old, qty: q.qty, unit: q.unit || (old.unit ?? ''), loose: true };
    const items = before.items.map((x) => (x === old ? count : x));
    // It ends after the correction, so that the correction is not applied again.
    out[out.length - 1] = { ...before, items, until: order.to };
  }
  return out;
}
// "No, make it three" or "cancel that" after a complete order. A new count is taken over and shown to
// be checked. If it is not clear what is meant, the count is left empty for the dispenser to enter.
function afterThought(text: string, order: Order, talk: Aside[], next: number): Order {
  const fix = talk.find(
    (t) =>
      t.fix &&
      t.from >= (order.until ?? order.to) &&
      t.to <= next &&
      !/[a-z0-9]/i.test(text.slice(order.until ?? order.to, t.from)),
  );
  if (!fix) return order;
  // "No, sorry, make it three" is one correction in several pieces.
  const last = talk.findLast(
    (t) => t.fix && t.to <= next && !/[a-z0-9]/i.test(text.slice(fix.to, Math.max(fix.to, t.from))),
  );
  const end = Math.max(fix.to, last?.to ?? 0);
  const { cancelled, qty, unit } = correction(text.slice(fix.from, end), text.slice(end, next));
  if (cancelled) return { ...order, cancelled };
  const changed = qty ? { qty, loose: true } : { qty: 0, part: true };
  const items = order.items.map((x) =>
    x.kind === 'Q'
      ? { ...x, ...changed, ...(qty && unitName(unit ?? '') ? { unit: unitName(unit ?? '') } : {}) }
      : x,
  );
  return { ...order, items };
}
// "Metformin five hundred, ten tablets" can be written as "Metformin 510 tablets". Without a
// strength or a comma, a large number after a name may be a strength and a count in one.
function runTogether(text: string, order: Order): Order {
  const [n, q] = order.items;
  if (order.items.length !== 2 || n?.kind !== 'N' || q?.kind !== 'Q') return order;
  if (/[^\s]/.test(text.slice(n.to, q.from))) return order;
  const written = /^\d+/.exec(text.slice(q.from, q.to))?.[0];
  if (!written || Number(written) <= 20) return order;
  const unclear: Item =
    Number(written) > 100 ? { ...q, qty: 0, part: true } : { ...q, loose: true };
  return { ...order, items: [n, unclear] };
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
type Family = { key: string; label: string; items: Product[]; figures?: string };
const salts =
  /^(?!(?:ferrous|zinc|magnesium|calcium|potassium|sodium|aluminium) )([a-z ]{5,}?) (?:axetil|sodium|potassium|hydrochloride|hcl|maleate|besylate|besilate|trihydrate|monohydrate|dihydrate|succinate|tartrate|fumarate|mesylate|phosphate|sulphate|sulfate)$/;
const typesAfter =
  /^((?: (?:retard|forte|plus|extra|advance|cold|flu|night|junior|baby|adult)(?![a-z]))+)/;
// "Lonart Forte" and "Ferrous + Folic acid" are also asked for by the whole name, and
// "Cefuroxime Axetil" without its salt.
function otherLabels(name: string) {
  const base = familyLabel(name);
  if (!base) return [];
  const text = name.toLowerCase().replace(/[^a-z+&]+/g, ' ');
  const type = text.startsWith(base) && typesAfter.exec(text.slice(base.length))?.[1];
  const both = /^([a-z ]+?) ?[+&] ?(.+)$/.exec(text);
  const second = both && familyLabel(both[2] ?? '');
  const plain = salts.exec(base)?.[1];
  return [
    ...(plain ? [plain] : []),
    ...(type ? [base + type] : []),
    ...(second && second.length > 3 ? [`${familyLabel(both[1] ?? '')} and ${second}`] : []),
  ];
}
const families = new WeakMap<ReadonlyMap<string, Product>, Family[]>();
export function stockFamilies(products: ReadonlyMap<string, Product>) {
  const cached = families.get(products);
  if (cached) return cached;
  const map = new Map<string, Family>();
  for (const p of products.values())
    for (const name of [p.brandName, p.genericName, ...p.synonyms])
      for (const label of [familyLabel(name), ...otherLabels(name)]) {
        const key = letters(label);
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
  { first: Set<string>; pairs: Set<string>; figures: Set<string> }
>();
function stockWords(products: ReadonlyMap<string, Product>) {
  const cached = wordsOf.get(products);
  if (cached) return cached;
  const first = new Set<string>(),
    pairs = new Set<string>(),
    figures = new Set<string>();
  for (const p of products.values())
    for (const name of [p.brandName, p.genericName, ...p.synonyms]) {
      const list = name.toLowerCase().match(/[a-z]+/g) ?? [];
      if (list[0]) first.add(list[0]);
      list.forEach((word, i) => i && pairs.add([list[i - 1], word].join(' ')));
      // "Omega 3" and "Vitamin B12", but not "Concor 5mg" or "Zinc 20s", where it is no name.
      for (const m of name
        .toLowerCase()
        .matchAll(/([a-z]+)[\s-]*(\d+)(?![\d.]*\s*(?:[a-z%/'’]|x\s*\d))(?=\s|$|[+,(-])/g))
        figures.add([m[1], m[2]].join(' '));
      const counted = /^(\d+|[a-z]+)\s+([a-z]+)/.exec(name.toLowerCase());
      if (counted) figures.add([counted[1], counted[2]].join(' '));
    }
  const out = { first, pairs, figures };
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
  // "Omega-3 capsules": the figure belongs to the name.
  const before = q.hint && order.items.find((x) => x.kind === 'N' && x.to <= q.from);
  if (before) {
    const last = /[a-z]+$/i.exec(text.slice(before.from, before.to))?.[0].toLowerCase();
    if (!last || !stockWords(products).figures.has([last, q.hint].join(' '))) return order;
    const to = q.from + String(q.hint).length;
    const name: Item = { ...before, to, tail: q.to, unit: q.unit ?? '' };
    return {
      ...order,
      items: order.items.flatMap((x) => (x === before ? [name] : x === q ? [] : [x])),
    };
  }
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

const started = new RegExp(
  `^(${numbers.join('|')}|\\d{1,3})(?:\\s*[.-]\\s*|\\s+)(?:of\\s+)?(?=[a-z]{3})`,
  'i',
);
const ended = new RegExp(
  `^[\\s,]*(?:(?:x|×|times|tines)\\s*)?(${numbers.join('|')}|\\d{1,3})(?=\\s*(?:[,.;!?]|$))`,
  'i',
);
/**
 * "Ten furosemide 40 mg" and "furosemide 40 mg, ten" have a count without a unit. It is shown to be
 * checked, and the unit stays open. "Seven Seas" and other names that start with a number are not.
 */
function bareCount(
  products: ReadonlyMap<string, Product>,
  text: string,
  order: Order,
  next: number,
): Order {
  if (order.items.some((x) => x.kind === 'Q')) return order;
  const n = order.items.find((x) => x.kind === 'N' && x.from < x.to);
  if (!n) return order;
  const said = text.slice(n.from, n.to),
    first = started.exec(said);
  const bare = (from: number, m: RegExpExecArray): Item => {
    const at = from + m[0].indexOf(m[1] ?? '');
    return {
      kind: 'Q',
      from: at,
      to: at + (m[1]?.length ?? 0),
      qty: quantity(m[1] ?? ''),
      unit: n.unit ?? '',
      loose: true,
    };
  };
  if (first && order.items[0] === n) {
    const name = said.slice(first[0].length);
    const word = /^[a-z]+/i.exec(name)?.[0] ?? '';
    if (stockWords(products).figures.has([first[1], word].join(' ').toLowerCase())) return order;
    const { wide, ...rest } = n;
    const left: Item = {
      ...rest,
      from: n.from + first[0].length,
      ...(wide ? { wide: wide.slice(first[0].length) } : {}),
    };
    return { ...order, items: [bare(n.from, first), left, ...order.items.slice(1)] };
  }
  const last = order.items.at(-1);
  if (last?.kind !== 'M') return order;
  const after = ended.exec(text.slice(order.to, next));
  if (!after) return order;
  const q = bare(order.to, after);
  return { from: order.from, to: q.to, items: [...order.items, q] };
}
/** "Panadol, Flagyl and Augmentin" are three orders when the parts are names that stock has. */
function listOfNames(products: ReadonlyMap<string, Product>, text: string, order: Order): Order[] {
  const [n] = order.items;
  if (order.items.length !== 1 || n?.kind !== 'N' || n.tail) return [order];
  const parts: Item[] = [];
  let at = n.from;
  for (const part of text.slice(n.from, n.to).split(/([,;.]\s*(?:and\s+)?|\s+and\s+)/i)) {
    if (/^[a-z]/i.test(part) && !/^and\s/i.test(part))
      parts.push({ kind: 'N', from: at, to: at + part.length });
    at += part.length;
  }
  if (parts.length < 2) return [order];
  const stock = stockFamilies(products);
  const known = (x: Item) => {
    const key = letters(text.slice(x.from, x.to));
    return key.length > 3 && stock.some((f) => spelling(key, f.key) >= settings.other);
  };
  return parts.filter(known).length > parts.length / 2
    ? parts.map((x) => ({ from: x.from, to: x.to, items: [x] }))
    : [order];
}
const formAfter =
  /^(.*[a-z]{3}.*?)\s+((?:(?:eye|ear|nasal|oral)\s*)?(?:creams?|gel|ointment|lotion|syrup|suspension|drops?|injections?|interactions?|inhaler|nebules?|tablets?|capsules?|spray|solution)|ear\s*drops?|eye\s*drops?)$/i;
/** "Diclofenac gel" is a name and a form. Only the name is compared with other names. */
function withForm(products: ReadonlyMap<string, Product>, text: string, order: Order): Order {
  const items = order.items.map((n) => {
    if (n.kind !== 'N' || n.tail) return n;
    const said = text.slice(n.from, n.to),
      [, name = '', form = ''] = formAfter.exec(said) ?? [];
    if (letters(name).length < 5 || stockFamilies(products).some((f) => f.key === letters(said)))
      return n;
    const { wide: _, ...rest } = n;
    return { ...rest, to: n.from + name.length, tail: n.to, form };
  });
  return { ...order, items };
}
const nameOf = (order?: Order) => order?.items.find((x) => x.kind === 'N' && x.from < x.to);
const strengthOf = (order?: Order) => order?.items.find((x) => x.kind === 'M');
const countOf = (order?: Order) => order?.items.find((x) => x.kind === 'Q');
/**
 * "Amoxil 125 mg, 100 ml, two bottles" and "125 mg Amoxil 100 ml" are one order: the second figure
 * is the size of the bottle, or of the tube after a percentage.
 */
function withSize(products: ReadonlyMap<string, Product>, text: string, all: Order[]): Order[] {
  const out: Order[] = [];
  for (const order of all) {
    const before = out.at(-1),
      [a, b] = [strengthOf(before), strengthOf(order)];
    const one = a && extractStrength(text.slice(a.from, a.to)).strength,
      two = b && extractStrength(text.slice(b.from, b.to)).strength;
    const size =
      !!one &&
      !!two &&
      !/^[\d.]+ (?:ml|l)$/.test(one) &&
      (/^[\d.]+ (?:ml|l)$/.test(two) || /^[\d.]+ g .*%|%.* [\d.]+ g$/.test(`${one} ${two}`));
    const first = before && a?.to === before.to && nameOf(before) && !nameOf(order);
    const last = before?.items.length === 1 && nameOf(order) && order.items[0]?.kind === 'N';
    if (
      !before ||
      !a ||
      !b ||
      !size ||
      !(first || last) ||
      (countOf(before) && countOf(order)) ||
      !/^[\s,]*$/.test(text.slice(before.to, first ? b.from : order.from))
    ) {
      out.push(order);
      continue;
    }
    const both = `${one} + ${two}`,
      known = near(products, text, nameOf(first ? before : order)).some((f) => stocks(f, both));
    // Without that size in stock the strength still counts, and the row shows what was heard.
    const strength = known ? { strength: both } : { strength: one, doubt: true };
    const m: Item = { ...a, ...(first ? { to: b.to } : {}), ...strength };
    out[out.length - 1] = {
      from: before.from,
      to: order.to,
      items: [
        ...before.items.map((x) => (x === a ? m : x)),
        ...order.items.filter((x) => x !== b && (x.kind !== 'N' || x.from < x.to)),
      ],
    };
  }
  return out;
}
/**
 * "Amlodipine 5 mg and 10 mg, ten tablets each" is two orders. The name and the count are said
 * once and belong to both. "Losartan 50 mg and 12.5 mg" is one order if stock has that tablet.
 */
function shared(products: ReadonlyMap<string, Product>, text: string, all: Order[]): Order[] {
  const out: Order[] = [];
  const joined = (a: Order, b: Order) =>
    /^[\s,]*(?:and|plus|&)[\s,]*$/i.test(text.slice(a.to, strengthOf(b)?.from));
  // "Losartan 100 mg 25 mg" without a word between them is only taken as the tablet with both.
  const next = (a: Order, b: Order) => /^[\s,]+$/.test(text.slice(a.to, strengthOf(b)?.from));
  for (const order of all) {
    const before = out.at(-1),
      m = strengthOf(order),
      old = strengthOf(before);
    const bare = !!before && next(before, order);
    const follows =
      before && m && old && nameOf(before) && !nameOf(order) && (bare || joined(before, order));
    if (!follows || old.to !== before.to) {
      out.push(order);
      continue;
    }
    const both: Item = { ...old, to: m.to };
    const strength = extractStrength(text.slice(both.from, both.to)).strength;
    const q = countOf(order);
    // "Ten tablets each" is said of two things, never of one tablet.
    const one = bare
      ? !(q && countOf(before)) && !(q && isEach(text, q))
      : !countOf(before) && !(q && isEach(text, q));
    if (one && near(products, text, nameOf(before)).some((f) => stocks(f, strength))) {
      const items = [
        ...before.items.map((x) => (x === old ? both : x)),
        ...order.items.filter((x) => x.kind === 'Q'),
      ];
      out[out.length - 1] = { ...before, to: order.to, items };
    } else if (bare) out.push(order);
    else out.push({ ...order, items: order.items.filter((x) => x.kind !== 'N'), sameName: true });
  }
  return each(products, text, out);
}
function each(products: ReadonlyMap<string, Product>, text: string, all: Order[]): Order[] {
  const out = all.flatMap((order) => {
    const [n, q] = order.items;
    if (n?.kind !== 'N' || q?.kind !== 'Q' || order.items.length > 2 || !isEach(text, q))
      return [order];
    const names = listOfNames(products, text, { from: n.from, to: n.to, items: [n] });
    const last = names.pop();
    return last && names.length
      ? [...names, { ...last, to: order.to, items: [...last.items, q] }]
      : [order];
  });
  for (const [i, order] of out.entries()) {
    const q = countOf(order);
    if (!q?.qty || !isEach(text, q)) continue;
    const count = { qty: q.qty, unit: q.unit ?? '' };
    // The count comes last, as in "5 mg and 10 mg, ten tablets each", or first.
    const way = q === order.items[0] && order.items.length > 1 ? 1 : -1;
    for (let j = i + way; ; j += way) {
      const other = out[j];
      const gap =
        other &&
        text.slice(...(way > 0 ? [out[j - 1]?.to, other.from] : [other.to, out[j + 1]?.from]));
      if (!other || countOf(other) || /[.;!?]\s/.test(gap ?? '')) break;
      const items = other.items.map((x) => (x.kind === 'N' ? { ...x, unit: count.unit } : x));
      out[j] = { ...other, items, each: count };
    }
  }
  return out;
}
const isEach = (text: string, q: Item) => /^[\s,]*(?:of\s+)?each(?![a-z])/i.test(text.slice(q.to));
const stocks = (f: Family, strength: string) =>
  !!strength && f.items.some((p) => matchesStrength(p, strength));
/** The medicines in stock with a name like this one, the closest first. */
function near(products: ReadonlyMap<string, Product>, text: string, n?: Item, least = 0.6) {
  const key = n ? letters(text.slice(n.from, n.to)).slice(0, 40) : '';
  if (key.length < 3) return [];
  const like = speller(key);
  return stockFamilies(products)
    .map((f) => ({ f, s: like(f.key) }))
    .filter((x) => x.s >= least)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.f);
}
const twoParts = /^(\d+(?:\.\d+)?) mg \+ (\d+(?:\.\d+)?) mg$/;
/** How "80/480" and "100/25" can be written down when no unit was said. */
function figuresOf(strength: string) {
  const [, a = '', b = ''] = twoParts.exec(strength) ?? [];
  if (!a) return [];
  const x = Number(a),
    y = Number(b);
  const out = [a + b];
  // "Eighty four-eighty" is written 8480, and "a hundred twenty-five" 125.
  if (x < 100 && x % 10 === 0 && y >= 100 && y < 1000)
    out.push(String(x + Math.floor(y / 100)) + String(y % 100).padStart(2, '0'));
  if (x % 100 === 0 && y < 100) out.push(String(x + y));
  return out;
}
const combined = new WeakMap<ReadonlyMap<string, Product>, Map<string, Set<string>>>();
/** The strengths of tablets with two medicines, by the figures they can be written as. */
function pairsOf(products: ReadonlyMap<string, Product>) {
  const cached = combined.get(products);
  if (cached) return cached;
  const out = new Map<string, Set<string>>();
  for (const p of products.values())
    for (const strength of new Set([
      extractStrength(p.strengthValue + ' ' + p.strengthUnit).strength,
      labelStrength(p.brandName),
    ]))
      for (const figures of figuresOf(strength))
        out.set(figures, (out.get(figures) ?? new Set()).add(strength));
  combined.set(products, out);
  return out;
}
const small = 'one two three four five six seven eight nine'.split(' ');
/**
 * Strengths are often said without a unit or in short, and written in ways that no label uses:
 * "Coartem 8480" is 80/480, "six 25 mg" is 625 mg, "457 mg/5 mg" is per 5 ml. Such a reading only
 * counts if stock has a medicine like the one named in exactly that strength, and not in the one
 * that is written. It is shown to be checked.
 */
function withStrength(products: ReadonlyMap<string, Product>, text: string, order: Order): Order {
  const n = nameOf(order),
    measures = order.items.filter((x) => x.kind === 'M'),
    [m] = measures;
  if (!n || n.tail || measures.length > 1) return order;
  const said = text.slice(n.from, n.to);
  const put = (
    at: number,
    strength: Item,
    rest = order.items.filter((x) => x !== n && x !== m),
  ) => {
    const name: Item = { kind: 'N', from: n.from, to: n.from + said.slice(0, at).trimEnd().length };
    const items = [...rest, name, strength].sort((a, b) => a.from - b.from);
    return { ...order, items };
  };
  if (!m) {
    const figures = /(?:\d+(?:\.\d+)?[\s,/-]*)+$/.exec(said);
    const digits = figures?.[0].replace(/[^\d.]/g, '') ?? '';
    if (!figures?.index || digits.length < 3) return order;
    const all = [...(pairsOf(products).get(digits) ?? [])];
    if (!all.length) return order;
    const name = { ...n, to: n.from + figures.index };
    const close = near(products, text, name, 0.45);
    const own = all.filter((s) => close.some((f) => stocks(f, s)));
    // Five figures can hardly be anything else, however badly the name was heard.
    const [strength, second] = own.length ? own : digits.length > 3 ? all : [];
    if (!strength || second) return order;
    const plain = figures[0].match(/\d+(?:\.\d+)?/g) ?? [];
    return put(figures.index, {
      kind: 'M',
      from: n.from + figures.index,
      to: n.from + figures[0].trimEnd().length + figures.index,
      strength,
      doubt: plain.join(' + ') !== strength.replace(/ mg/g, ''),
    });
  }
  const raw = text.slice(m.from, m.to),
    heard = extractStrength(raw).strength;
  if (!heard) return order;
  const perMl = /\/\s*\d+\s*mg$/i.test(raw) && extractStrength(raw.replace(/mg$/i, 'ml')).strength;
  const first = /(?:^|\s)([1-9]|to|too|for|[a-z]{3,5})$/i.exec(said),
    word = (first?.[1] ?? '').toLowerCase();
  const hundreds = Number(word) || { to: 2, too: 2, for: 4 }[word] || small.indexOf(word) + 1;
  const run = /^\d[\d,]*\s*mg$/i.test(raw) ? raw.replace(/\D/g, '') : '';
  if (!perMl && run.length < 4 && !(hundreds && /^\d\d mg$/.test(heard))) return order;
  const close = near(products, text, n);
  if (close.some((f) => stocks(f, heard))) return order;
  if (run.length > 3) {
    const as = (strength: string) => ({
      ...order,
      items: order.items.map((x) => (x === m ? { ...m, strength, doubt: true } : x)),
    });
    // "Galvus fifty five hundred" is 50/500, written 5500 mg or 50,500 mg.
    const pairs = [...(pairsOf(products).get(run) ?? [])];
    const [pair, more] = pairs.filter((x) => close.some((f) => stocks(f, x)));
    if (pair) return more ? order : as(pair);
    // "Two, 500 mg" can lose its space.
    const last = extractStrength(raw.replace(/^.*,/, '')).strength;
    return raw.includes(',') && close.some((f) => stocks(f, last)) ? as(last) : order;
  }
  if (perMl && close.some((f) => stocks(f, perMl)))
    return {
      ...order,
      items: order.items.map((x) => (x === m ? { ...m, strength: perMl, doubt: true } : x)),
    };
  // "Augmentin 6 25 mg" and "azithromycin to 50 mg".
  if (first && hundreds && !perMl && !/\S/.test(text.slice(n.to, m.from))) {
    const strength = String(hundreds) + heard;
    const alone = near(products, text, { ...n, to: n.from + first.index });
    if (alone.some((f) => stocks(f, strength)))
      return put(first.index, {
        ...m,
        from: n.from + first.index + first[0].length - word.length,
        strength,
        doubt: true,
      });
  }
  return order;
}
const startOf = (text: string, order: Order) =>
  (/^[a-z0-9]+\s+[a-z0-9]+/i.exec(text.slice(order.from, order.to))?.[0] ?? '').toLowerCase();
/** Split a reading into orders, with what is known about the names in stock. */
export function ordersIn(products: ReadonlyMap<string, Product>, text: string): Order[] {
  const { figures } = stockWords(products);
  const all: Order[] = [];
  for (const order of shared(products, text, withSize(products, text, segment(text)))) {
    const [q, n, ...others] = order.items;
    const word = (x?: Item) => (x && /^[a-z0-9]+/i.exec(text.slice(x.from, x.to))?.[0]) ?? '';
    const before = all.at(-1);
    if (q?.kind === 'Q' && n?.tail && figures.has([word(q), word(n)].join(' ').toLowerCase()))
      all.push({ ...order, items: [{ ...n, from: q.from }, ...others] });
    // Its real count was left without a name.
    else if (
      order.items.length < 3 &&
      before &&
      q?.kind === 'Q' &&
      (!n || n.from === n.to) &&
      before.items.every((x) => x.kind !== 'Q') &&
      figures.has(startOf(text, before))
    )
      all[all.length - 1] = { from: before.from, to: q.to, items: [...before.items, q] };
    else all.push(order);
  }
  return all.flatMap((order, i) => {
    const next = all[i + 1]?.from ?? text.length;
    const counted = bareCount(products, text, withoutCount(products, text, order), next);
    const measured = withStrength(products, text, withForm(products, text, counted));
    return listOfNames(products, text, measured);
  });
}

/**
 * "Zentamol Plus 150 mg" is written "Zentamol +150 mg", and "two bottles of Zentamol Plus" ends
 * in the sign. Only for a name that stock has with Plus:
 * between two medicines or two strengths it stays a sign.
 */
export function withPlus(products: ReadonlyMap<string, Product>, text: string) {
  return text.replace(
    /([a-z]{4,})\s*\+\s*(?=\d[\d.,/]*\s*(?:m?c?g|ml|%|milli|micro|gram)|([.,;!?]|$))/gi,
    (all, word: string, end?: string) => {
      const heard = word.toLowerCase();
      // "Two strips + 10 mg amlodipine" are two orders.
      if (formWord.test(heard)) return all;
      const like = (key: string) =>
        Math.max(spelling(heard, key), spelling(soundKey(heard), soundKey(key)));
      let plus = 0,
        other = 0;
      for (const { label, key } of stockFamilies(products))
        if (/ plus$/i.test(label)) plus = Math.max(plus, like(letters(label.slice(0, -5))));
        else other = Math.max(other, like(key));
      const listed = plus >= 0.6 && plus >= other;
      return listed ? `${word} Plus${end === undefined ? ' ' : ''}` : all;
    },
  );
}

let names: Family[] = [];
/** Well known generic names and everything that is registered in Uganda. */
function allNames() {
  const registered = registeredNames();
  if (names.length < medicineNames.size + registered.length)
    names = [...medicineNames, ...registered].map((label) => ({
      key: letters(label),
      label,
      items: [],
      figures: registeredFigures(label),
    }));
  return names;
}
const stocked = new WeakMap<
  ReadonlyMap<string, Product>,
  { keys: Set<string>; sounds: Set<string>; text: string }
>();
/** Whether stock has this name, a longer one with it, or the same one without its last words. */
function hasName(products: ReadonlyMap<string, Product>, { key, label }: Family) {
  let own = stocked.get(products);
  if (!own) {
    const keys = stockFamilies(products).map((f) => f.key);
    // "Losartan" is in "Amlodipine Losartan", but not in a name that only ends in the same letters.
    const from = stockFamilies(products).flatMap(({ label }) => {
      const words = label.split(' ');
      return words.map((_, i) => ' ' + letters(words.slice(i).join('')));
    });
    own = { keys: new Set(keys), sounds: new Set(keys.map(soundKey)), text: from.join('') };
    stocked.set(products, own);
  }
  if (own.sounds.has(soundKey(key)) || own.text.includes(' ' + key)) return true;
  // Whole words only: "Hydroxy" in stock is not hydroxyzine.
  const words = label.split(' ');
  return words.some((_, i) => {
    const start = letters(words.slice(0, i).join(''));
    return start.length >= 5 && own.keys.has(start);
  });
}
/** Medicines with a name at least this close to one that was heard, which stock does not have. */
function notStocked(
  products: ReadonlyMap<string, Product>,
  closeness: (key: string) => number,
  least: number,
  strength: string,
) {
  return allNames()
    .map((family) => ({ family, spell: closeness(family.key) }))
    .filter(
      (x) =>
        x.spell >= least &&
        (x.spell === 1 || made(x.family, strength)) &&
        !hasName(products, x.family),
    );
}
/** A similar name that is registered, but never in this strength, was not what was said. */
function made({ figures }: Family, strength: string) {
  const [figure] = strength.match(/\d+(?:\.\d+)?/) ?? [];
  if (!figures || !figure) return true;
  // 1 g can be written as 1000 mg.
  return figures
    .split(' ')
    .some((x) => [1, 1000, 0.001].some((k) => Math.abs(Number(x) * k - Number(figure)) < 1e-6));
}

export const settings = {
  spell: 16,
  families: 14,
  joint: 360,
  pins: 4,
  // Closeness of a name and its lead over the next medicine that need no recheck. On
  // separate recordings these were never wrong when the medicine was in stock, and rarely
  // suggested anything when it was not.
  /** Spelling from which a name is clear without its sound. */
  written: 0.85,
  certain: [
    [1, 0],
    [0.8, 0.1],
    [0.65, 0.25],
  ] as const,
  habit: 0.3,
  // The cost of a label that has the figure without a unit, as in "Lorsatan 50".
  loose: 3,
  // The cost of a medicine that stock only has in other strengths. Most orders are for what there is.
  lacking: 8,
  // The least odds of an unclear order that is worth hearing once more on its own, and how many.
  again: -3,
  most: 3,
  alike: 20,
  // How close a name must be to a medicine that is not in stock to be compared with it.
  other: 0.7,
  // How much worse than the best medicine in stock such a name may fit the sound to be asked again.
  behind: 2,
  // Two nearly identical names in stock are asked about when the sound favours neither by more.
  twin: 2.5,
  // The same for two medicines with other names, if what was written is not clearly one of them
  // and not closer to the first by more than this.
  tie: 2.5,
  clear: 0.9,
  apart: 0.12,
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
// The "of" before a name that starts with a vowel or an r.
const runIn = /^(?:over|offer|off|out of|or)\s+/i;
// What the letters of a misheard name could stand for.
function readings(name: string, wide = name) {
  // A figure inside a misheard name was a sound, so compare it as a word.
  const spoken = name.replace(/(?<![\d.])\d{1,2}(?![\d.])/g, (n) => said[Number(n) - 1] ?? n);
  const list = [name, wide, spellOut(name), ...(spoken === name ? [] : [spoken])];
  // "Tablets over ten all" is "tablets of atenolol".
  if (runIn.test(name)) list.push(spoken.replace(runIn, ''), spoken.replace(runIn, 'r'));
  return [...new Set(list.map(letters))].filter(Boolean).map((key) => key.slice(0, 40));
}
type Option = {
  family: Family;
  strength: string;
  spell: number;
  bias: number;
  changed: boolean;
  /** Stock has the medicine, but not in the strength that was heard. */
  lacking?: boolean;
  /** The label has this figure without a unit. */
  loose: boolean;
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
  /** What did best so far. These are always scored, whatever the search prefers. */
  best?: readonly { family: Family; strength: string }[];
  exclude?: (f: Family) => boolean;
};
/** Score every plausible stock reading of one order against the retained recording. */
export async function readOrder(
  products: ReadonlyMap<string, Product>,
  text: string,
  order: Order,
  next: Order | undefined,
  search: Search,
  { only, best = [], exclude }: Limits = {},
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
    heard = m ? (m.strength ?? extractStrength(raw(m)).strength) : '',
    other = m?.strength ? '' : twin(heard);
  // Reuse the way this reading writes measurements, so format does not affect the score.
  const sample = (m && /\d\s*[a-z%]/i.test(raw(m)) ? raw(m) : text.match(measure)?.[0]) ?? '5 mg';
  const gap = /\d\s/.test(sample) ? ' ' : '',
    long = /milligram/i.test(sample);
  const write = (s: string) => {
    // Two strengths, or figures without a unit, are written in too many ways to guess.
    if (m && s === heard && (m.strength || s.includes(' + '))) return raw(m);
    return s
      .replace(/(\d) (?=[a-z])/g, '$1' + gap)
      .replace(/\/1(?= ?ml)/, '/')
      .replace(/(?<=\d ?)mg/g, long ? 'milligrams' : 'mg');
  };
  // Nobody said a count. It stays empty, because the recording cannot tell what was meant.
  const unsaid = !q && !lost;
  const unit = q?.unit ?? n.unit ?? '';
  // A dose or a course is something to swallow or to inject, not a plaster.
  const taken = !!q?.course && !unit;
  const units = unit
    ? [unit]
    : taken
      ? ['tablet', 'capsule', 'sachet', 'bottle', 'injection']
      : sellingUnits.split('|').slice(0, unsaid || q?.qty ? undefined : 6);
  const compare = keys.map(speller);
  const likeness = (key: string) => Math.max(0, ...compare.map((like) => like(key)));
  const ranked = [
    ...stockFamilies(products).map((family) => ({ family, spell: likeness(family.key) })),
    // Figures without a unit were read with the help of stock, so only stock can answer them.
    ...(m?.strength ? [] : notStocked(products, likeness, settings.other, heard)),
  ]
    .filter(({ family }) => (!only || only.has(family)) && !exclude?.(family))
    .sort((a, b) => b.spell - a.spell);
  const top = ranked[0]?.spell ?? 0;
  const options: Option[] = [];
  let pool = 0;
  for (const [i, { family, spell }] of ranked.entries()) {
    const near = i < settings.families;
    const strengths = new Set<string>(family.items.length || (m && !heard) ? [] : [heard]);
    const like = spell >= alike;
    const onOffer = family.items.filter((p) => units.some((u) => offered(p, u, like)));
    // A heard strength that is in stock is final. Others only show that it is missing.
    const stocked = !!heard && onOffer.some((p) => matchesStrength(p, heard));
    if (stocked) strengths.add(heard);
    // Then a medicine in stock with a similar name must not win only because its strength fits.
    // "125 mg" is only incomplete for 125 mg/5 ml, and a label without a strength says nothing.
    const lacking =
      !!heard &&
      near &&
      !stocked &&
      !m?.strength &&
      onOffer.length > 0 &&
      onOffer.map(listedStrength).every((s) => s && s !== other && !s.startsWith(heard + '/'));
    if (lacking) strengths.add(heard);
    if (heard ? stocked : onOffer.length) pool++;
    for (const s of stocked ? [] : onOffer.map(listedStrength)) {
      if ((near || (m && !heard)) && s) strengths.add(s.split(' + ')[0] ?? s);
      if (!heard && !m) strengths.add('');
    }
    for (const strength of strengths) {
      const changed = !!heard && strength !== heard;
      const items = strength ? onOffer.filter((p) => matchesStrength(p, strength)) : [];
      const loose = items.length > 0 && items.every((p) => loosely(p, strength));
      options.push({
        family,
        strength,
        spell,
        // "125 mg" for a syrup sold as 125 mg/5 ml is incomplete, not different.
        changed:
          (lacking && !changed) ||
          (changed && strength !== other && !strength.startsWith(heard + '/')),
        ...(lacking && !changed ? { lacking } : {}),
        loose,
        bias:
          settings.spell * (spell - top) -
          (changed ? 1 : lacking ? settings.lacking : 0) -
          (loose ? settings.loose : 0),
      });
    }
  }
  options.sort((a, b) => b.bias - a.bias);
  options.length = Math.min(options.length, settings.joint);
  if (!options.length) return;
  const picks: Option[] = [];
  // "Tablets over ..." can be "tablets of ...". Then "of" belongs before every name.
  const runs = !!q && q.to <= n.from && runIn.test(raw(n)) ? ['of '] : [];
  const slot = (form: (name: string, strength: string) => string): Slot => {
    const out: Slot = { t: [], b: [] };
    for (const o of options)
      for (const label of new Set([
        title(o.family.label),
        o.family.label,
        ...runs.map((w) => w + title(o.family.label)),
      ])) {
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
  const beforeStrength = between(n, m) || (m?.strength ? ' ' : comma),
    beforeCount = between(m && m.from >= n.to ? m : n, q) || comma;
  const of = m && n.from > m.to && /\bof\s*$/i.test(text.slice(m.to, n.from)) ? ' of ' : ' ';
  // With every piece present the word order is known, even if the count is not.
  const whole = shape === 'QNM' || shape === 'NMQ' || shape === 'MNQ' || !!n.tail,
    complete = !!known && whole,
    ahead = complete && (shape === 'QNM' || (!!n.tail && (!q || q.from < n.from)));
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
  if (complete || unsaid)
    for (const { family, strength } of best) {
      const o = options.find((x) => x.family === family && x.strength === strength);
      if (o && !pins.includes(o)) pins.push(o);
    }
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
    const sold = (x: Product) =>
      (c.unit ? [c.unit] : units).some((u) => offered(x, u, o.spell >= alike));
    if (
      o.family.items.length &&
      !o.family.items.some((x) => sold(x) && (o.lacking || matchesStrength(x, o.strength)))
    )
      continue;
    const habit = only ? (p.l ?? 0) - (spokenPath.l ?? 0) : 0;
    result.push({
      ...o,
      acoustic: p.a,
      habit,
      total:
        p.a -
        settings.habit * habit +
        c.bias +
        settings.spell * (o.spell - 1) -
        (o.loose ? settings.loose : 0) -
        (o.lacking ? settings.lacking : 0),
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
function levels(pcm: Int16Array<ArrayBuffer>) {
  const level: number[] = [];
  for (let i = 0; i + step <= pcm.length; i += step) {
    let v = 0;
    for (let j = i; j < i + step; j++) v += (pcm[j] ?? 0) ** 2;
    level.push(Math.sqrt(v / step));
  }
  return level;
}
const share = (level: number[], part: number) =>
  level.slice().sort((a, b) => a - b)[Math.floor(level.length * part)] ?? 0;
/**
 * The level under which the speaker is silent. What is there all the time is a fan or the street,
 * but it never counts as much louder than a quiet word.
 */
export const stillLevel = (level: number[], room = share(level, 0.1)) =>
  Math.max(share(level, 0.9) * 0.05, Math.min(room * 2, share(level, 0.9) * 0.25));
// The space bar that ends a recording is a click of up to a tenth of a second. A word is longer.
const click = 6;
/**
 * Whether anything was said after the first `from` samples, which end in a pause. If in doubt it
 * was: then the recording is only read once more, while a missed order would be lost.
 */
export function saidMore(pcm: Int16Array<ArrayBuffer>, from: number) {
  const level = levels(pcm),
    at = Math.floor(from / step);
  if (!at) return true;
  const still = stillLevel(level, share(level.slice(Math.max(0, at - 15), at), 0.5));
  return level.slice(at).filter((v) => v >= still).length > click;
}
function pauses(pcm: Int16Array<ArrayBuffer>, overNoise = false) {
  const level = levels(pcm);
  // Speech has quiet moments. What is there all the time is a fan or the street.
  const quiet = Math.max(share(level, 0.9) * 0.065, overNoise ? share(level, 0.1) * 2 : 0);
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
function facts(text: string) {
  const order = segment(text)[0],
    n = order?.items.find((i) => i.kind === 'N'),
    q = order?.items.find((i) => i.kind === 'Q'),
    m = order?.items.find((i) => i.kind === 'M');
  return {
    name: n ? letters(text.slice(n.from, n.to)) : '',
    count: q ? [q.qty, q.unit].join(' ') : '',
    strength: m ? extractStrength(text.slice(m.from, m.to)).strength : '',
    clear: !!q?.qty && !!m,
  };
}
// The same order read twice.
function sameOrder(a: string, b: string) {
  const x = facts(a),
    y = facts(b);
  return (
    x.count === y.count &&
    (!x.strength || !y.strength || x.strength === y.strength) &&
    spelling(x.name, y.name) >= 0.5
  );
}
// Every order is still there, each with its own match. A name can be written differently when it
// is read again, so for the rest the same count and strength are enough.
function keepsAll(old: string[], now: string[]) {
  const left = [...now];
  const without = (orders: string[], same: (a: string, b: string) => boolean) =>
    orders.filter((o) => {
      const at = left.findIndex((x) => same(x, o));
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
  return !without(without(old, sameOrder), (a, b) => {
    const x = facts(a),
      y = facts(b);
    return x.clear && y.clear && x.count === y.count && x.strength === y.strength;
  }).length;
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

const speechIn = (part: Int16Array<ArrayBuffer>) =>
  part.length - pauses(part, true).reduce((sum, p) => sum + p.length, 0);
// Letters a second, with figures and units as they are said. The usual is 13, and lists with
// strengths that were written in full had at least 11. A short order can be said more slowly: one
// in forty had less than 7, and most of those that were said twice and written once. Once
// something is known to be missing, a part with less than 8.5 is worth another look.
const usual = 13,
  slowest = 7,
  doubted = 8.5;
/** Seconds of speech for which there are no words, if the text is far too short. */
function unwritten(text: string, speech: number, least = slowest) {
  const seconds = speech / rate,
    count = asSpoken(text).replace(/[^a-z]/g, '').length;
  return count < least * seconds ? seconds - count / usual : 0;
}
const has = (order: Order, ...kinds: string[]) =>
  kinds.every((k) => order.items.some((i) => i.kind === k && (k !== 'Q' || i.qty)));
/** The text is this one order again, with its count. */
const repeated = (text: string, order: string) => {
  const [first, ...more] = segment(text);
  return !more.length && !!first && has(first, 'Q') && sameOrder(text, order);
};
type Side = { part: Int16Array<ArrayBuffer>; text: string };
/** Read each side of the longest pause near the middle, and split a side again if it needs it. */
async function inParts(
  part: Int16Array<ArrayBuffer>,
  whole: string,
  read: Reader['read'],
): Promise<Side[]> {
  const gaps = pauses(part, true),
    speech = speechIn(part);
  const [middle] = gaps
    .map((p) => {
      const before = gaps.reduce((sum, q) => sum + (q.at < p.at ? q.length : 0), p.length / 2);
      return { ...p, share: (p.at - before) / speech };
    })
    .filter((p) => p.share > 0.25 && p.share < 0.75)
    .sort((a, b) => b.length - a.length);
  if (!middle) return [];
  const sides: Side[] = [];
  // From the end to the start, so that the helper keeps the first side.
  for (const side of [part.subarray(middle.at), part.subarray(0, middle.at)]) {
    const speech = speechIn(side);
    const { text, doubtful } = await readTwice(
      (again) => read(side, again),
      Math.max(1, speech / rate),
    );
    if (doubtful) return [];
    // A slow speaker can need two seconds more for the same order. Another order takes longer.
    const enough = repeated(text, whole) ? 2.5 : 1;
    const more = unwritten(text, speech, doubted) >= enough ? await inParts(side, whole, read) : [];
    sides.unshift(...(more.length ? more : [{ part: side, text }]));
  }
  return sides;
}
type Full = {
  text: string;
  /** How often the one order in the text was said. */
  copies: number;
  /** There is still speech without words. */
  missed: boolean;
  /** The text is only that of the start, up to here. Go on from there. */
  upTo?: number;
};
/**
 * Whisper can leave out whole orders, or write an order once that was said twice. Then the
 * recording is far too long for its words. Listen to it in parts, and believe those only if they
 * still have every order that was written and more. The orders are then taken from one part after
 * the other: in the whole recording a search would skip the same speech again and compare stock
 * with the wrong order.
 */
async function inFull(
  part: Int16Array<ArrayBuffer>,
  text: string,
  reader: Reader['read'],
): Promise<Full> {
  const speech = speechIn(part);
  // Long enough to be an order, not a cough or a short name.
  if (unwritten(text, speech) < 1) return { text, copies: 1, missed: false };
  // The helper keeps only its last reading.
  let kept = part;
  const read: Reader['read'] = (side, again) => reader((kept = side), again);
  const keep = async (side: Int16Array<ArrayBuffer>) => {
    if (kept !== side) await read(side);
  };
  const sides = await inParts(part, text, read);
  const old = segment(text).map((o) => text.slice(o.from, o.to)),
    alone = old.length === 1,
    [first, ...others] = sides;
  if (alone && first && others.length && sides.every((side) => repeated(side.text, text))) {
    await keep(first.part);
    return { text: first.text, copies: sides.length, missed: false };
  }
  const join = (some: Side[]) => some.map((s) => s.text.trim()).join(' ');
  const joined = join(sides),
    orders = segment(joined),
    raw = orders.map((o) => joined.slice(o.from, o.to));
  // "Two tablets of furosemide 40 mg. Four tablets of furosemide 20 mg" can be written as one
  // order. Each part then has to name a count, a medicine and a strength of its own.
  const better =
    keepsAll(old, raw) &&
    (alone
      ? orders.length > 1 && orders.every((o) => has(o, 'Q', 'N', 'M'))
      : orders.filter((o) => has(o, 'Q', 'N')).length >
        segment(text).filter((o) => has(o, 'Q', 'N')).length);
  // No order may lie across the place where the first part ends.
  const apart = first && segment(first.text).length + segment(join(others)).length;
  if (better && first && apart === orders.length) {
    await keep(first.part);
    const missed = unwritten(first.text, speechIn(first.part)) >= 2;
    return { text: first.text, copies: 1, missed, upTo: first.part.length };
  }
  await keep(part);
  // A slow speaker is no reason to warn when the parts give the same list, all with words.
  const same =
    old.length === raw.length &&
    old.every((o, i) => sameOrder(o, raw[i] ?? '')) &&
    sides.every((side) => letters(side.text)) &&
    letters(joined).length < 1.4 * letters(text).length;
  return { text, copies: 1, missed: !same && unwritten(text, speech) >= 2 };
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
  likely = 0,
  // A name at least this close that came first in both looks is accepted a little earlier. Of 585
  // separate recordings, each with its medicine in stock and with it removed, none between these
  // odds and `likely` was another medicine. With odds of -1, clomipramine, which stock did not
  // have, came back as chlorpromazine.
  agreed = { odds: -0.75, spell: 0.6 };
const tens = (n: number) => Math.log10(Math.max(1, n));
// Two brands of one medicine do not make each other less likely. Both are listed.
function sameMedicine(a: Family, b: Family) {
  const contents = (f: Family) => new Set(f.items.map((p) => soundKey(letters(p.genericName))));
  const [x, y] = [contents(a), contents(b)];
  return [...x].some((name) => name.length > 4 && y.has(name));
}
function features(look: Reread) {
  const best = look.options[0];
  if (!best) return { sound: -50, spell: 0, lead: 0, habit: 0 };
  // A strength that stock lacks only counts when it is the best answer.
  const rival = look.options.find(
    (o) =>
      !o.lacking &&
      spelling(o.family.key, best.family.key) < 0.78 &&
      !sameMedicine(o.family, best.family),
  );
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
  const compare = keys.map(speller);
  const near = stockFamilies(products)
    .filter((f) => !exclude?.(f))
    .map((f) => ({ f, s: Math.max(0, ...compare.map((like) => like(f.key))) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 5);
  // The second look puts names forward itself, so it only gets those that the sound supports.
  const best = first.options.find((o) => o.family.items.length)?.total ?? -Infinity;
  const only = new Set([
    ...first.options
      .slice(0, 5)
      .filter((o) => o.family.items.length || o.total >= best - settings.behind)
      .map((o) => o.family),
    ...near.map((x) => x.f),
  ]);
  const second = await readOrder(products, text, order, next, search, {
    only,
    best: first.options.slice(0, 2),
  });
  if (!second) return { first, odds: sure };
  const final = finalOdds(first, second);
  // A name written exactly as in stock needs no better odds, if the sound agrees each time.
  const [one] = first.options,
    [two] = second.options;
  const same = !!two && one?.family === two.family;
  const enough =
    final >= likely ||
    (same && (two.spell === 1 || (final >= agreed.odds && two.spell >= agreed.spell)));
  return {
    first,
    second,
    odds: final,
    ...(enough && fits(second) ? { answer: second } : {}),
  };
}

export type Heard = {
  pcm: Int16Array<ArrayBuffer>;
  ended: boolean;
  /** The speaker is silent for a moment. This may already be the whole list. */
  paused?: boolean;
};
/**
 * A recording that may still be going on. Resolves with everything recorded so far once there are
 * more than `samples`, or in a pause if more was said than in the first `read` samples, or with
 * the complete recording when it has ended.
 */
export type Feed = (samples: number, read: number) => Promise<Heard>;
/**
 * Read, split and recheck a recording. Never adds or drops a spoken order. The first 30 seconds of
 * a long one can be read while the rest is still being spoken. In a pause everything so far is
 * read as if it were all. That stands if nothing more is said, and is dropped otherwise.
 */
export async function readOrders(
  products: ReadonlyMap<string, Product>,
  recording: Int16Array<ArrayBuffer> | Feed,
  reader: Reader,
  trace?: (r: unknown) => void,
) {
  const texts: string[] = [];
  const lines: Line[] = [];
  let failed = false,
    missed = false;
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
  const limit = settings.window * rate;
  let start = 0;
  // Orders already kept from the part before, and the one that the next part starts with.
  let done: string[] = [],
    awaited = '';
  // Rechecks for the same words, from when they were read in a pause.
  const checked = new Map<string, Awaited<ReturnType<typeof recheck>>>(),
    confirmed = new Map<string, boolean>();
  /** Read the next part. Resolves to true when that was the last one. */
  const readPart = async ({ pcm, ended }: Heard) => {
    const rest = start ? pcm.subarray(start) : pcm;
    let long = rest.length > limit;
    const gaps = pauses(rest);
    let part = rest;
    if (long) {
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
    const full = await attempt(() => inFull(part, reading.text, reader.read));
    const text = withPlus(products, full?.text ?? reading.text);
    if (full?.missed) missed = true;
    // The rest is read again on its own, so nothing at the end of this part has to be.
    const whole = !long || !!full?.upTo;
    if (full?.upTo) {
      part = part.subarray(0, full.upTo);
      long = true;
    }
    const orders = ordersIn(products, text);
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
    for (let k = orders.length - 1; !whole && k > 0 && k >= orders.length - 3; k--) {
      // "And 10 mg" at the start of a part would have lost its name.
      if (orders[k]?.sameName) continue;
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
      const fits = !ended || rest.length - from <= limit;
      if (kept === orders.length || (pause && fits)) {
        kept = k;
        resume = Math.round(from);
      }
      if (pause || !fits) break;
    }
    texts.push(text.slice(again ? orders[again]?.from : 0, orders[kept]?.from));
    const open: Unclear[] = [];
    const asked = (order: Order, line: Line) =>
      lookAlike(
        products,
        withSign(
          products,
          text.slice(order.from, order.to),
          aloneFirst(products, formFirst(products, line)),
        ),
      );
    for (const [j, order] of orders.slice(0, kept).entries()) {
      if (again && j < again) continue;
      const add = (line: Line) => lines.push(completed(order, line));
      const before = lines.at(-1);
      if (order.sameName && before) {
        add(otherStrength(products, text, order, before));
        continue;
      }
      const q = order.items.find((x) => x.kind === 'Q');
      const [line] = matchList(
        products,
        wording(text, order).replace(
          /\bfor (?=(?:tablets|capsules|strips|tubes|bottles)\b)/gi,
          'four ',
        ),
      );
      // A count has to have been found as one. The figure in "Omega-3 capsules" is none.
      const plain = !!q && !q.part && !q.loose && (!q.qty || q.qty === line?.qty);
      if (
        line &&
        plain &&
        certain(line) &&
        !resembles(products, line) &&
        !hasTwin(products, line)
      ) {
        trace?.({ raw: raw[j], line });
        const unclear = q && !q.qty;
        add(asked(order, unclear ? { ...line, guessed: true } : line));
        continue;
      }
      const next = orders[j + 1];
      const key = [start, order.from, order.to, text.slice(0, next?.to ?? order.to)].join('|');
      const result =
        checked.get(key) ??
        (await attempt(() => recheck(products, text, order, next, reader.search)));
      if (result) checked.set(key, result);
      trace?.({ raw: raw[j], line, ...result });
      const settled = twins(
        asked(order, settle(products, line, text, order, result)),
        result?.first,
      );
      const second =
        settled.unsure && !settled.either && !settled.mixed ? result?.second : undefined;
      if (result && second && orders.length > 1 && inStock(second) && result.odds >= settings.again)
        open.push({ at: lines.length, line, order, result, second, key });
      add(result ? settled : byTextAlone(products, settled));
    }
    open.sort((a, b) => b.result.odds - a.result.odds).splice(settings.most);
    const ask = open.filter((u) => !confirmed.has(u.key));
    const agreed = await hearAgain(products, part, text, ask, reader, attempt);
    if (!failed) for (const u of ask) confirmed.set(u.key, agreed.includes(u));
    for (const { at, line, order, result, second } of open.filter((u) => confirmed.get(u.key))) {
      const settled = settle(products, line, text, order, { ...result, answer: second });
      lines[at] = completed(order, asked(order, settled));
    }
    const last = lines.at(-1);
    for (let n = 1; last && !long && n < (full?.copies ?? 1); n++) {
      lines.push({ ...last });
      texts.push(text);
    }
    if (!long) return true;
    done = raw.slice(again ?? 0, kept);
    awaited = raw[kept] ?? '';
    start += resume;
    return false;
  };
  let early: { samples: number; undo: () => void } | undefined;
  for (;;) {
    const heard: Heard =
      typeof recording === 'function'
        ? await recording(start + limit, early?.samples ?? 0)
        : { pcm: recording, ended: true };
    if (early) {
      if (heard.ended && !failed && !saidMore(heard.pcm, early.samples)) break;
      early.undo();
      early = undefined;
    }
    if (!heard.paused || heard.pcm.length - start > limit) {
      if (await readPart(heard)) break;
      continue;
    }
    const before = { lines: lines.length, texts: texts.length, failed, missed };
    const from = { start, done, awaited };
    early = {
      samples: heard.pcm.length,
      undo: () => {
        lines.length = before.lines;
        texts.length = before.texts;
        ({ failed, missed } = before);
        ({ start, done, awaited } = from);
      },
    };
    try {
      while (!(await readPart({ pcm: heard.pcm, ended: true })));
    } catch {
      // Overtaken by what was said next, or the helper failed. It is read again in any case.
      failed = true;
    }
  }
  return { lines, texts, failed, missed };
}
type Unclear = {
  at: number;
  key: string;
  line: Line | undefined;
  order: Order;
  result: Awaited<ReturnType<typeof recheck>>;
  second: Reread;
};
const inStock = ({ options: [best] }: Reread) =>
  !!best && !best.changed && best.family.items.length > 0;
/**
 * Between other orders a name can be hard to hear. An order that is still unclear, but has a
 * likely answer in stock, is cut out of the recording and heard once more on its own. Returns
 * those for which that finds the same medicine, in the same strength.
 */
async function hearAgain(
  products: ReadonlyMap<string, Product>,
  part: Int16Array<ArrayBuffer>,
  text: string,
  open: Unclear[],
  reader: Reader,
  attempt: <T>(run: () => Promise<T>) => Promise<T | undefined>,
) {
  // All places are looked up first. The next reading replaces this one in the helper.
  const cuts: { unclear: Unclear; from: number; to: number }[] = [];
  for (const unclear of open) {
    const { from, to } = unclear.order;
    const place = await attempt(async () => ({
      from: from ? await reader.end(text.slice(0, from).trimEnd()) : 0,
      to: await reader.end(text.slice(0, to).trimEnd()),
    }));
    if (place)
      cuts.push({
        unclear,
        from: Math.max(0, Math.round(place.from - 0.25 * rate)),
        to: Math.min(part.length, Math.round(place.to + 0.4 * rate)),
      });
  }
  const agreed: Unclear[] = [];
  for (const { unclear, from, to } of cuts) {
    if (to - from < 0.8 * rate) continue;
    const look = await attempt(async () => {
      const said = withPlus(products, await reader.read(part.subarray(from, to)));
      const [order, ...more] = ordersIn(products, said);
      if (!order || more.length) return undefined;
      return recheck(products, said, order, undefined, reader.search, { always: true });
    });
    const found = look && look.odds >= likely ? (look.second ?? look.first) : undefined;
    const [a] = unclear.second.options,
      [b] = found?.options ?? [];
    if (a && b && !b.changed && a.family === b.family && a.strength === b.strength)
      agreed.push(unclear);
  }
  return agreed;
}
/** What was said about an order outside of it: that it is taken back, or a count for several. */
function completed(order: Order, line: Line): Line {
  const { each, cancelled } = order;
  const out = cancelled ? { ...line, cancelled } : line;
  if (!each || out.qty) return out;
  const unit = out.unit || each.unit;
  return { ...out, qty: each.qty, unit };
}
/** The same medicine as in the order before it, in the strength that was said after it. */
function otherStrength(
  products: ReadonlyMap<string, Product>,
  text: string,
  order: Order,
  before: Line,
): Line {
  const m = strengthOf(order),
    q = countOf(order),
    unit = q?.unit ?? order.each?.unit ?? '';
  const strength = m ? extractStrength(text.slice(m.from, m.to)).strength : '';
  const [first] = before.unsure ? [] : before.choices;
  const name = letters(before.name);
  const family = stockFamilies(products)
    .filter((f) => first && f.items.includes(first))
    .sort((a, b) => spelling(name, b.key) - spelling(name, a.key))[0];
  const items = (family?.items ?? []).filter(
    (p) => matchesStrength(p, strength) && (!unit || offered(p, unit, true)),
  );
  const [ranked] = matchList(
    products,
    `1 ${unit || 'tablet'} of ${family?.label ?? ''} ${strength}`,
  );
  const choices = [
    ...new Set([...(ranked?.choices ?? []).filter((p) => items.includes(p)), ...items]),
  ].slice(0, 16);
  return {
    name: before.name,
    qty: q?.qty ?? 0,
    unit,
    strength,
    uncertain: false,
    inferred: false,
    choices,
    confidence: before.confidence,
    gap: before.gap,
    ambiguous: true,
    ...(choices.length ? {} : { unsure: true }),
    ...(!choices.length && family
      ? { listed: { name: title(family.label), strengths: strengthsOf(family.items) } }
      : {}),
  };
}
// The words of an order without what was said in between, such as "uh" or "sorry".
const wording = (text: string, order: Order) =>
  asides(text).some((t) => t.from < order.to && t.to > order.from)
    ? order.items.map((x) => text.slice(x.from, x.tail ?? x.to)).join(' ')
    : text.slice(order.from, order.to);
// The name is at least as close to a medicine that stock does not have, as with prednisone and
// prednisolone. The recording then has to decide between them.
const resembles = (products: ReadonlyMap<string, Product>, line: Line) => {
  const least = Math.max(settings.other, line.confidence - 0.05);
  return notStocked(products, speller(letters(line.name)), least, line.strength).length > 0;
};
/**
 * For a reader that cannot recheck the sound. The name that was written is that of a medicine
 * stock does not have, so a similar name is not put forward as the answer.
 */
export function withoutLookalikes<T extends { name: string; choices: Product[] }>(
  products: ReadonlyMap<string, Product>,
  lines: T[],
): (T & { unsure?: boolean; absent?: boolean; known?: string })[] {
  const known = new Map(allNames().map((f) => [f.key, f]));
  const other = (key: string) => {
    const family = known.get(key);
    return !!family && !hasName(products, family);
  };
  return lines.map((line) =>
    other(letters(line.name))
      ? { ...line, unsure: true, absent: true, known: title(line.name), ambiguous: true }
      : line,
  );
}
// Letters whose names rhyme, as in HCT and HCG.
const rhymes = ['bcdegptvz', 'ajk', 'mn', 'fsx', 'iy', 'quw'];
/**
 * A name of two to four separate letters is easily heard as another one. If stock has both, and
 * nothing that was said tells them apart, the dispenser has to choose.
 */
function rhyming(products: ReadonlyMap<string, Product>, line: Line): Line {
  const name = line.name.replace(/[\s.]/g, '');
  if (!/^[A-Z]{2,4}$/.test(name) || line.unsure) return line;
  const like = (a: string) =>
    a.length === name.length &&
    a !== name &&
    [...a].every((c, i) => {
      const x = c.toLowerCase(),
        y = name.charAt(i).toLowerCase();
      return x === y || rhymes.some((g) => g.includes(x) && g.includes(y));
    });
  const others = new Map<string, Product[]>();
  for (const p of products.values()) {
    const first = /^[a-z]+/i.exec(p.brandName)?.[0].toUpperCase() ?? '';
    if (!like(first) || !matchesStrength(p, line.strength)) continue;
    if (line.unit && !offered(p, line.unit, true)) continue;
    others.set(first, [...(others.get(first) ?? []), p]);
  }
  if (!others.size) return line;
  const rest = [...others.values()].flatMap((list) => list.slice(0, 3));
  return {
    ...line,
    choices: [...new Set([...line.choices.slice(0, 3), ...rest, ...line.choices])].slice(0, 16),
    ambiguous: true,
    unsure: true,
    either: [name, ...others.keys()].slice(0, 3),
  };
}
const formWord = new RegExp(
  `^(?:${unitWords}|syrup|mixture|cream|gel|ointment|lotion|drop|suspension|solution|spray|powder)(?:es|s)?$`,
);
/**
 * "Zentadine cream" is listed as Zentadine Antiseptic Cream, next to Zentadine Oint. The one in the
 * form that was said comes first, if it is the same brand.
 */
function formFirst(products: ReadonlyMap<string, Product>, line: Line): Line {
  const [best] = line.choices,
    said = /^(.+?)\s+(cream|gel|ointment|lotion|drop)s?\b/i.exec(line.name.toLowerCase());
  if (!best || !said || line.unsure) return line;
  const [, heard = '', form = ''] = said,
    label = familyLabel(best.brandName);
  const has = (p: Product) => [p.brandName, p.dosageForm].join(' ').toLowerCase().includes(form);
  const brand = label.startsWith(heard + ' ') ? heard : label;
  if (!brand || has(best) || !`${heard} `.startsWith(brand + ' ')) return line;
  const others = [...products.values()].filter(
    (p) =>
      has(p) &&
      `${familyLabel(p.brandName)} `.startsWith(brand + ' ') &&
      matchesStrength(p, line.strength) &&
      offered(p, line.unit, true),
  );
  if (!others.length) return line;
  return { ...line, choices: [...new Set([...others.slice(0, 3), ...line.choices])].slice(0, 16) };
}
/** The medicines of a product that contains several, as its generic name lists them. */
function ingredients(p: Product) {
  const parts = p.genericName
    .toLowerCase()
    .split(/\s*[+/&,]\s*|\s+(?:and|with)\s+/)
    .map((part) => familyLabel(part))
    .filter((part) => part.length > 3);
  return parts.length > 1 ? parts : [];
}
/**
 * Stock files a mixture under the first medicine in it, so a kit with fluconazole and two others
 * also answers to "fluconazole". Asked for by that name alone, the products with nothing else in
 * them go first. If there are none, no mixture is put forward: the dispenser has to choose.
 */
function aloneFirst(products: ReadonlyMap<string, Product>, line: Line): Line {
  const [best] = line.choices;
  if (!best || line.unsure) return line;
  const [first = '', ...others] = ingredients(best),
    like = speller(letters(line.name)),
    plain = [first, ...otherLabels(first)].map(letters),
    alike = Math.max(...plain.map(like));
  // "80/480 mg" is the strength of a mixture, and a misheard brand is no name of what is in it.
  if (!others.length || line.strength.includes(' + ') || alike < settings.other) return line;
  // It was asked for by its own name, or by more than the first medicine in it.
  const own = [best.brandName, ...best.synonyms].flatMap((n) => [
    familyLabel(n),
    ...otherLabels(n),
  ]);
  if (own.some((label) => like(letters(label)) >= alike)) return line;
  if (/[+&/]|\b(?:and|with|plus)\b/i.test(line.name)) return line;
  const words = line.name.toLowerCase().match(/[a-z]{4,}/g) ?? [];
  if (
    words
      .slice(1)
      .some((w) => others.some((o) => o.split(' ').some((x) => spelling(w, x) >= settings.other)))
  )
    return line;
  const named = stockFamilies(products).filter((f) => plain.includes(f.key));
  const all = [...new Set(named.flatMap((f) => f.items))].filter(
    (p) => !ingredients(p).length && (!line.unit || offered(p, line.unit, true)),
  );
  // Capsules can stand for tablets, but tablets are no answer to a request for a bottle.
  const solid = /^(?:tablet|capsule)$/;
  const alone = all.filter(
    (p) =>
      matchesStrength(p, line.strength) &&
      (line.strength || sameFigures(p, line.name, true)) &&
      (!line.unit || offered(p, line.unit) || (solid.test(line.unit) && solid.test(formOf(p)))),
  );
  if (!alone.length) {
    const choices = [
      ...new Set([...line.choices.slice(0, 4), ...all.slice(0, 4), ...line.choices]),
    ];
    return {
      ...line,
      choices: choices.slice(0, 16),
      ambiguous: true,
      unsure: true,
      mixed: title(first),
    };
  }
  // Then the products that carry the medicine's own name, before a brand of it.
  const rank = (p: Product) => [
    Number(!line.unit || offered(p, line.unit)),
    Number(plain.includes(letters(familyLabel(p.brandName)))),
    -(line.choices.indexOf(p) + 1 || line.choices.length + 1),
  ];
  alone.sort((x, y) => {
    const [a, b] = [rank(x), rank(y)];
    return b.map((n, i) => n - (a[i] ?? 0)).find((n) => n) ?? 0;
  });
  return { ...line, choices: [...new Set([...alone, ...line.choices])].slice(0, 16) };
}
/** A sign after the name that is left, as in "Kentamol + 50 ml", can be the Plus of another product. */
function withSign(products: ReadonlyMap<string, Product>, said: string, line: Line): Line {
  const [best] = line.choices;
  if (!best || line.unsure || !/[a-z]{3}\s*\+\s*\d/i.test(said)) return line;
  const families = stockFamilies(products);
  for (const own of families.filter((f) => f.items.includes(best))) {
    const other = families.find(
      (f) => f.label.toLowerCase() === (own.label.split(' ')[0] ?? '').toLowerCase() + ' plus',
    );
    if (!other || other.items.includes(best)) continue;
    const others = other.items.filter(
      (p) =>
        offered(p, line.unit, true) &&
        (matchesStrength(p, line.strength) ||
          labelStrength(p.brandName).startsWith(line.strength + ' + ')),
    );
    if (!others.length) continue;
    const mine = line.choices.filter((p) => own.items.includes(p));
    const choices = [...new Set([...mine.slice(0, 3), ...others.slice(0, 3), ...line.choices])];
    return {
      ...line,
      choices: choices.slice(0, 16),
      ambiguous: true,
      unsure: true,
      either: [own.label, other.label].map(title),
    };
  }
  return line;
}
/** "Zentamol Plus 150 mg" when that is only listed as 150/12.5 mg, and Zentamol as 150 mg. */
function shorter(products: ReadonlyMap<string, Product>, line: Line, name: string): Line {
  const families = stockFamilies(products),
    label = name.toLowerCase(),
    { listed: _, ...rest } = line;
  const others = families
    .filter((f) => f.label.toLowerCase() === label)
    .flatMap((f) => f.items)
    .filter((p) => labelStrength(p.brandName).startsWith(line.strength + ' + '));
  if (!line.strength || !others.length) return line;
  for (const own of families.filter((f) => label.startsWith(f.label.toLowerCase() + ' '))) {
    const mine = own.items.filter(
      (p) => matchesStrength(p, line.strength) && offered(p, line.unit, true),
    );
    if (!mine.length) continue;
    const choices = [...new Set([...mine.slice(0, 3), ...others.slice(0, 3), ...line.choices])];
    return { ...rest, choices: choices.slice(0, 16), either: [own.label, name].map(title) };
  }
  return line;
}
/**
 * "Zentamol P" is another product than Zentamol, and a single letter is easily misheard, as in
 * "Zentamol page". When there is a word that the shorter name does not explain, and stock has the
 * longer one in that strength too, the dispenser has to choose. "Zentamol Plus 150 mg" can also be
 * the first figure of a tablet with two medicines, 150/12.5.
 */
function withEnding(products: ReadonlyMap<string, Product>, line: Line): Line {
  const [best] = line.choices;
  if (line.listed) return shorter(products, line, line.listed.name);
  if (!best || line.unsure) return line;
  const families = stockFamilies(products),
    heard = line.name.toLowerCase().match(/[a-z]+/g) ?? [],
    listed = [best.brandName, best.genericName, best.dosageForm].join(' ').toLowerCase();
  for (const own of families.filter((f) => f.items.includes(best))) {
    const length = own.label.match(/[a-z]+/gi)?.length ?? 1,
      more = heard.slice(length);
    if (!more.length || more.every((w) => formWord.test(w) || listed.includes(w))) continue;
    // Glucophage XR has an ending of its own, and that was already weighed.
    if (typed(best.brandName).some((t) => !own.label.toLowerCase().split(' ').includes(t)))
      continue;
    const whole = heard.join('');
    // "Met forming" is one name in two words. An ending only makes the name less like it.
    const start = heard.slice(0, length).join('');
    if (spelling(start, own.key) <= spelling(whole, own.key)) continue;
    // The ending was heard as it is listed, however the name itself was written.
    const ending = (f: Family) =>
      f.key === whole || f.label.toLowerCase() === [own.label.toLowerCase(), ...more].join(' ');
    const suits = (f: Family, p: Product) =>
      matchesStrength(p, line.strength) ||
      (ending(f) && labelStrength(p.brandName).startsWith(line.strength + ' + '));
    const [other] = families
      .filter(
        (f) =>
          f.label.toLowerCase().startsWith(own.label.toLowerCase() + ' ') &&
          (ending(f) || f.key.length - own.key.length <= 5) &&
          !f.items.includes(best) &&
          f.items.some((p) => suits(f, p) && offered(p, line.unit, true)),
      )
      .sort((a, b) => spelling(whole, b.key) - spelling(whole, a.key));
    if (!other) continue;
    const mine = line.choices.filter((p) => own.items.includes(p)).slice(0, 3),
      others = other.items.filter((p) => suits(other, p)).slice(0, 3);
    return {
      ...line,
      choices: [...new Set([...mine, ...others, ...line.choices])].slice(0, 16),
      ambiguous: true,
      unsure: true,
      either: [own.label, other.label].map(title),
    };
  }
  return line;
}
const onset = (key: string) => /^[^aeiou]*/.exec(soundKey(key))?.[0];
/**
 * Flucloxacillin ends in the whole name of another medicine, cloxacillin. A reading that starts
 * unlike the one that fits best, such as "bloxacillin", can be both, so none is put forward.
 */
function lookAlike(products: ReadonlyMap<string, Product>, given: Line): Line {
  const line = withEnding(products, given),
    best = line.choices[0],
    name = letters(line.name);
  if (!best || line.unsure || name.length < 8) return line;
  // Medicloamp contains cloxacillin, but it was asked for by its own name.
  if (spelling(name, letters(familyLabel(best.brandName))) > 0.9) return line;
  // Only for two medicines. A brand such as Sinopril is lisinopril itself.
  const near = stockFamilies(products).filter((f) => f.key.length >= 8 && medicineNames.has(f.key));
  for (const a of near.filter((f) => f.items.includes(best))) {
    if (onset(name) === onset(a.key)) continue;
    for (const b of near) {
      if (a === b || b.items.includes(best)) continue;
      // Only when the shorter name came first. Something more at the start speaks for the longer.
      if (!b.key.endsWith(a.key)) continue;
      if (spelling(name, a.key) - spelling(name, b.key) > 0.2) continue;
      const others = b.items.filter((p) => matchesStrength(p, line.strength));
      if (!others.length) continue;
      const own = line.choices.filter((p) => a.items.includes(p)).slice(0, 3);
      return {
        ...line,
        choices: [...new Set([...own, ...others.slice(0, 3), ...line.choices])].slice(0, 16),
        ambiguous: true,
        unsure: true,
        either: [a.label, b.label].map(title),
      };
    }
  }
  return line;
}
/** Two brands, or two medicines, whose names are nearly the same, such as Amlodac and Amlodar. */
const nearlySame = (a: string, b: string) =>
  a.length >= 5 &&
  soundKey(a) !== soundKey(b) &&
  medicineNames.has(a) === medicineNames.has(b) &&
  spelling(a, b) >= 0.8;
/** The name was written as one of them, and stock has the other in that strength as well. */
const hasTwin = (products: ReadonlyMap<string, Product>, line: Line) => {
  const name = letters(line.name),
    families = stockFamilies(products),
    [best] = line.choices;
  return (
    !!best &&
    families.some((f) => f.key === name) &&
    families.some(
      (f) =>
        nearlySame(name, f.key) &&
        !f.items.includes(best) &&
        f.items.some((p) => matchesStrength(p, line.strength) && offered(p, line.unit, true)),
    )
  );
};
/** When the recording fits both about as well, the dispenser has to choose. */
function twins(line: Line, look: Reread | undefined): Line {
  const [best] = line.choices;
  if (!best || line.unsure || !look) return line;
  const heard = look.options.filter((o) => !o.changed);
  const own = heard.find((o) => o.family.items.includes(best));
  if (!own) return line;
  for (const o of heard) {
    if (o.strength !== own.strength || own.acoustic - o.acoustic >= settings.twin) continue;
    if (o.family.items.includes(best) || !nearlySame(own.family.key, o.family.key)) continue;
    // There is no Vitamin C 12 to confuse with Vitamin B 12.
    const others = o.family.items.filter(
      (p) =>
        matchesStrength(p, line.strength) &&
        (sameFigures(p, line.name) || !sameFigures(best, line.name)),
    );
    if (!others.length) continue;
    const mine = line.choices.filter((p) => own.family.items.includes(p)).slice(0, 3);
    return {
      ...line,
      choices: [...new Set([...mine, ...others.slice(0, 3), ...line.choices])].slice(0, 16),
      ambiguous: true,
      unsure: true,
      either: [own.family.label, o.family.label].map(title),
    };
  }
  return line;
}
// "Oa" is spoken as one vowel, and the vowel before a last n, m, l or r is hardly heard at all.
const byEar = (key: string) =>
  soundKey(key.replace(/oa/g, 'o')).replace(/[aeiou]+(?=[nmlr]$)/, '@');
/** Two brands that cannot be told apart by ear, such as "Zoartem" and "Zortum". */
const soundsAs = (a: string, b: string) =>
  a.length >= 5 &&
  b.length >= 5 &&
  byEar(a) === byEar(b) &&
  !(medicineNames.has(a) && medicineNames.has(b));
// A complete order whose name is close to one medicine and clearly apart from the next.
const clearName = (line: Line) =>
  line.choices.length > 0 &&
  !line.uncertain &&
  settings.certain.some(([near, lead]) => line.confidence >= near && line.gap >= lead);
const certain = (line: Line) => clearName(line) && !!line.qty && !!line.unit;
/**
 * For an order whose sound could not be checked. Only a name that is clear as it was written then
 * counts, and only if no medicine that stock does not have is written about as closely.
 */
function byTextAlone(products: ReadonlyMap<string, Product>, line: Line): Line {
  const [best] = line.choices;
  if (line.unsure || !best) return line;
  const written = speller(letters(line.name));
  const own = Math.max(
    0,
    ...stockFamilies(products)
      .filter((f) => f.items.includes(best))
      .map((f) => written(f.key)),
  );
  const clear = own >= settings.written || (own >= settings.other && clearName(line));
  const least = Math.max(settings.other, own - 0.05);
  return clear && !notStocked(products, written, least, line.strength).length
    ? line
    : { ...line, unsure: true };
}
// Every figure in the name that was heard is also in this product's name or strength.
function sameFigures(p: Product, said: string, unpacked = false) {
  // "Diclofenac 100" is not the pack of a hundred.
  const label = unpacked ? p.brandName.replace(packing, ' ') : p.brandName;
  const own = [label, p.strengthValue].join(' ').match(/\d+(?:\.\d+)?/g) ?? [];
  return (said.match(/\d+(?:\.\d+)?/g) ?? []).every((n) =>
    own.some((x) => Number(x) === Number(n)),
  );
}
function settle(
  products: ReadonlyMap<string, Product>,
  line: Line | undefined,
  text: string,
  order: Order,
  result: Awaited<ReturnType<typeof recheck>> | undefined,
): Line {
  const q = order.items.find((x) => x.kind === 'Q'),
    n = order.items.find((x) => x.kind === 'N');
  const said = (n ? text.slice(n.from, n.form ? n.tail : n.to) : '').replace(
    /(?<=\sin)teraction/i,
    'jection',
  );
  if (!result && line)
    return {
      ...line,
      // The figure in "Omega-3 capsules" is not a count either.
      ...(!q || q.part ? { qty: 0 } : q.loose ? { qty: q.qty ?? 0, guessed: true } : {}),
      ambiguous: true,
    };
  const { first, second, answer } = result ?? {};
  const m = order.items.findLast((x) => x.kind === 'M');
  const spoken =
    first?.spokenStrength ??
    (m ? (m.strength ?? extractStrength(text.slice(m.from, m.to)).strength) : '');
  const rated = (o: Result) => {
    const all = o.unit
      ? [
          ...(matchList(products, `${o.qty} ${o.unit} of ${o.family.label} ${o.strength}`)[0]
            ?.choices ?? []),
          ...o.family.items.filter(
            (p) => offered(p, o.unit, true) && matchesStrength(p, o.strength),
          ),
        ]
      : o.family.items.filter((p) => matchesStrength(p, o.strength));
    // Several products can share the name. The type that was heard, such as XR, goes first.
    const fit = (p: Product) =>
      !o.family.items.includes(p)
        ? -1
        : letters(p.brandName).startsWith(o.family.key)
          ? typeFit(p, said)
          : 0;
    return all.map((p) => ({
      p,
      fit: fit(p),
      same: o.strength ? 0 : Number(sameFigures(p, said)) + Number(sameFigures(p, said, true)),
      loose: Number(loosely(p, o.strength)),
      // A cream is no answer to a request for pessaries, as long as there are any.
      unit: !o.unit || offered(p, o.unit) ? 2 : Number(offered(p, o.unit, true)),
    }));
  };
  const ranked = (list: Result[]) => [
    ...new Set(
      list
        .flatMap(rated)
        .sort((a, b) => b.same - a.same || b.unit - a.unit || a.loose - b.loose || b.fit - a.fit)
        .map((x) => x.p),
    ),
  ];
  const stock = (o: Result) => ranked([o]);
  const found = answer?.options[0];
  // The recording fits a medicine that stock does not have.
  const absent = !!found && !found.family.items.length;
  // Without a count and a strength it may be talk. Then only a name that is really alike counts,
  // and figures in the name, as in "Vitamin B12", have to be those of a product.
  const talk = !!found && !q?.unit && !n?.form && !m && found.spell < settings.other;
  const other =
    !!found &&
    !found.strength &&
    /\d/.test(said) &&
    found.family.items.some((p) => /\d/.test(p.brandName)) &&
    !found.family.items.some((p) => sameFigures(p, said));
  const best = absent || talk || other ? undefined : found;
  // Aciclovir and Acyclovir are one name, so the products of both belong together.
  const twins = best
    ? stockFamilies(products).filter(
        (f) => f !== best.family && soundKey(f.key) === soundKey(best.family.key),
      )
    : [];
  const own = best ? ranked([best, ...twins.map((family) => ({ ...best, family }))]) : [];
  // Another medicine that fits the recording almost as well belongs in the same list.
  const alike = (best ? (answer?.options ?? []) : [])
    .filter(
      (o) => o.family.items.length && !o.changed && best && best.total - o.total < settings.alike,
    )
    .flatMap((o) => stock(o).slice(0, 2))
    .filter((p) => !own.includes(p));
  const listed = [...new Set([...own.slice(0, 3), ...alike.slice(0, 4), ...own])];
  // Eye drops are no ear drops. When stock spells the two names differently, the form decides.
  const place = /\b(?:eye|ear)(?=\b|drop)/i.exec(said)?.[0].toLowerCase();
  const placed = (p: Product) => Number(new RegExp(`\\b${place ?? ''}\\b`, 'i').test(p.brandName));
  if (place) listed.sort((a, b) => placed(b) - placed(a));
  const choices = listed.slice(0, 16);
  if (answer && best && choices.length) {
    const rival = answer.options.find(
      (o) => o.family !== best.family || o.strength !== best.strength,
    );
    // Two different medicines that fit about equally well are for the dispenser to choose from.
    const even =
      best.spell < settings.clear
        ? answer.options.find(
            (o) =>
              o.family.items.length &&
              !o.changed &&
              o.strength === best.strength &&
              best.total - o.total < settings.tie &&
              best.spell - o.spell < settings.apart &&
              // Names this alike can be two spellings of one medicine. `twins` decides about those.
              spelling(best.family.key, o.family.key) < 0.8 &&
              soundKey(best.family.key) !== soundKey(o.family.key) &&
              !sameMedicine(best.family, o.family) &&
              stock(o).length,
          )
        : undefined;
    return {
      name: said,
      qty: best.qty,
      unit: best.unit,
      inferred: line?.inferred ?? false,
      uncertain: false,
      strength: best.strength,
      ...(best.qty && (q?.loose || best.qty !== q?.qty) ? { guessed: true } : {}),
      ...(m && (spoken !== best.strength || m.doubt)
        ? { heard: m.doubt ? text.slice(m.from, m.to) : spoken || 'unclear' }
        : {}),
      choices: even
        ? [...new Set([...own.slice(0, 3), ...stock(even).slice(0, 3), ...choices])].slice(0, 16)
        : choices,
      confidence: 1 / (1 + Math.exp(-(result?.odds ?? 0))),
      gap: rival ? best.total - rival.total : 1,
      ambiguous: true,
      ...(even ? { unsure: true, either: [best.family.label, even.family.label].map(title) } : {}),
    };
  }
  // Nothing in stock fits well enough. Keep the order and offer possible matches only.
  const possible = [...(second?.options ?? []), ...(first?.options ?? [])]
    .filter((o) => o.family.items.length)
    .sort((a, b) => b.total - a.total)
    .slice(0, 4)
    .flatMap((o) => stock(o).slice(0, 3));
  // Said without a strength, the absent name can be one in stock that sounds the same.
  const echoes = absent
    ? stockFamilies(products)
        .filter((f) => soundsAs(f.key, found.family.key))
        .map((family) => ({
          family,
          items: family.items.filter(
            (p) =>
              matchesStrength(p, spoken) &&
              offered(p, found.unit || q?.unit || n?.unit || '', true),
          ),
        }))
        .filter((x) => x.items.length)
    : [];
  // The recording clearly fits a medicine that stock only has in other strengths. Say which.
  const elsewhere = (second ?? first)?.options[0];
  const only =
    elsewhere?.changed &&
    (result?.odds ?? 0) >= likely &&
    first?.options[0]?.family === elsewhere.family
      ? { name: title(elsewhere.family.label), strengths: strengthsOf(elsewhere.family.items) }
      : undefined;
  return {
    name: said || (line?.name ?? ''),
    qty: q?.qty ?? 0,
    ...(q?.loose ? { guessed: true } : {}),
    unit: q?.unit ?? n?.unit ?? '',
    strength: spoken,
    uncertain: false,
    inferred: false,
    choices: [
      ...new Set([
        ...echoes.flatMap((x) => x.items.slice(0, 4)),
        ...(only ? (elsewhere?.family.items.slice(0, 4) ?? []) : []),
        ...possible,
        ...(line?.choices ?? []),
      ]),
    ].slice(0, 12),
    confidence: 0,
    gap: 0,
    ambiguous: true,
    unsure: true,
    ...(absent && !echoes.length ? { absent, known: title(found.family.label) } : {}),
    ...(absent && echoes[0]
      ? { either: [echoes[0].family.label, found.family.label].map(title) }
      : {}),
    ...(only ? { listed: only } : {}),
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
  extractStrength(p.strengthValue + ' ' + p.strengthUnit).strength || labelStrength(p.brandName);
const strengthsOf = (items: Product[]) =>
  [...new Set(items.map(listedStrength).filter(Boolean))]
    .sort((a, b) => size(a) - size(b))
    .slice(0, 5);
const size = (s: string) => parseFloat(s) * (/ mcg/.test(s) ? 1 : / mg/.test(s) ? 1e3 : 1e6);
// "ORS" and "Eno" are too short to compare by sound, so they have to be written exactly.
function shortName(products: ReadonlyMap<string, Product>, line: Line) {
  const name = letters(line.name);
  if (name.length < 2 || name.length > 3) return [];
  return [...products.values()]
    .filter(
      (p) =>
        letters(p.brandName.split(/[^a-z]/i)[0] ?? '') === name &&
        matchesStrength(p, line.strength) &&
        (!line.unit || offered(p, line.unit, true)),
    )
    .slice(0, 8);
}
const kinds = /^(?:cough|cold|flu|worm|teething|gripe|pain|heartburn|allergy|ulcer|malaria)$/;
const packed = new RegExp(
  `^(?:${unitWords}|syrup|mixture|medicine|remedy|linctus|water|cream|gel|drop|for|of|and|dry|wet)(?:es|s)?$`,
);
/** "Cough syrup" is a kind of product and no name. Show what stock has, without choosing one. */
function kindOf(products: ReadonlyMap<string, Product>, line: Line): Line | undefined {
  const words = line.name.toLowerCase().match(/[a-z]+/g) ?? [],
    named = words.filter((w) => !packed.test(w));
  if (!named.length || !named.every((w) => kinds.test(w)) || line.strength) return;
  const has = (p: Product, w: string) =>
    new RegExp(`(?<![a-z])${w}(?![a-z])`, 'i').test(p.brandName);
  const dry = words.filter((w) => w === 'dry' || w === 'wet');
  const items = [...products.values()].filter(
    (p) =>
      [...named, ...dry].every((w) => has(p, w)) && (!line.unit || offered(p, line.unit, true)),
  );
  if (items.length < 2) return;
  items.sort(
    (a, b) =>
      Number(b.totalSellableBase > 0) - Number(a.totalSellableBase > 0) ||
      (b.sales90Days ?? 0) - (a.sales90Days ?? 0),
  );
  return { ...line, choices: items.slice(0, 16), ambiguous: true, unsure: true, kind: line.name };
}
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
  if (
    line.uncertain ||
    line.absent ||
    line.either ||
    line.mixed ||
    (line.choices.length && !line.unsure)
  )
    return line;
  const short = shortName(products, line);
  if (short.length)
    return rhyming(products, { ...line, choices: short, unsure: false, ambiguous: true });
  const kind = kindOf(products, line);
  if (kind) return kind;
  if (!line.strength) return line;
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
    (p) => !line.unit || offered(p, line.unit, true),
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
