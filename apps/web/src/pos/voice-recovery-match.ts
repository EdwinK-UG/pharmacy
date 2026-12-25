import { formFit, formOf, unitFor, unitName } from './voice-units.js';
export { unitFor };
import { extractStrength, loosely, matchesStrength } from './voice-strength.js';
import type { PosProductRecord as Product } from './RetailPos.js';
const quantities =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(
    ' ',
  );
const units =
  'strip|tablet|tab|capsule|cap|bottle|tube|vial|sachet|inhaler|box|pack|ampoule|piece|unit' +
  '|packet|blister|pill|ampul|ampel|injection|suppositor(?:y|ie)|pessar(?:y|ie)';
const start = new RegExp(
  '\\b(\\d+|a|an|' + quantities.join('|') + ')\\s+(' + units + ')(?:es|s)?\\b(?:\\s+of\\b)?',
  'gi',
);
// Between two quantities there can be zero, one or two medicines.
// Accept a changed direction only when every count has a product.
function explicitCut(cut: RegExpMatchArray) {
  return !!cut[0].trim();
}
function mixedNames(text: string, hits: RegExpMatchArray[]) {
  const trim = (s: string) =>
    s
      .replace(/^(?:[\s,;:!?]|\.(?!\d))*(?:and\b\s*)?|[\s,.;:!?]+$/gi, '')
      .replace(/\s+and$/i, '')
      .trim();
  const product = (s: string) => /[a-z]/i.test(extractStrength(s).name);
  const first = hits[0];
  if (!first) return;
  let pending = trim(text.slice(0, first.index));
  const names: string[] = [];
  for (const [i, h] of hits.entries()) {
    const next = hits[i + 1];
    const rest = trim(text.slice((h.index ?? 0) + h[0].length, next?.index));
    if (pending) {
      if (/\bof$/i.test(h[0]) || !product(pending)) return names.length ? names : undefined;
      names.push(pending);
      pending = rest;
      continue;
    }
    if (!rest) return names.length ? names : undefined;
    if (next && !/\bof$/i.test(next[0])) {
      // Prefer explicit boundaries. Without punctuation only split two
      // independently measured names, never a decimal or a concentration.
      const cuts = [...rest.matchAll(/[,;!?]\s*|\.\s+|\s+and\s+|\s+/gi)];
      let best = 0,
        pair: string[] = [];
      for (const cut of cuts) {
        const a = trim(rest.slice(0, cut.index)),
          b = trim(rest.slice((cut.index ?? 0) + cut[0].length));
        if (!a || !b || /\bper$/i.test(a) || /^per\b/i.test(b)) continue;
        const left = extractStrength(a),
          right = extractStrength(b);
        if (
          !/[a-z]/i.test(left.name) ||
          (!/[a-z]/i.test(right.name) &&
            !(
              right.strength &&
              left.strength &&
              explicitCut(cut) &&
              /^[0-9.]+ *mg$/i.test(b) &&
              /mg$/i.test(a)
            )) ||
          left.uncertain ||
          right.uncertain
        )
          continue;
        const explicit = !!cut[0].trim();
        if (!explicit && !(left.strength && right.strength)) continue;
        const score = (explicit ? 0.5 : 0) + Number(!!left.strength) + Number(!!right.strength);
        if (score > best) {
          best = score;
          pair = [a, b];
        } else if (score === best) pair = [];
      }
      if (pair[0] && pair[1]) {
        names.push(pair[0]);
        pending = pair[1];
        continue;
      }
    }
    names.push(rest);
  }
  // A last measured name with a missed count must not steal the preceding count.
  if (
    pending &&
    product(pending) &&
    extractStrength(pending).strength &&
    extractStrength(names.at(-1) ?? '').strength
  )
    return [...names, pending];
  return pending ? names.slice(0, -1) : names;
}

export function orders(text: string) {
  const hits = [...text.matchAll(start)].filter(
    (m) =>
      m[2]?.toLowerCase() !== 'unit' ||
      !/^(?:\s*(?:per\b|\/)|\s+in\s+\d)/i.test(text.slice((m.index ?? 0) + m[0].length)),
  );
  const lines: { name: string; qty: number; unit: string }[] = [];
  function add(s: string, qty = 0, unit = '') {
    const name = s
      .replace(/^(?:[\s,;:]|\.(?!\d))+|[\s,.;:]+$/g, '')
      .replace(/\s+and$/i, '')
      .trim();
    if (qty || name) lines.push({ name, qty, unit });
  }
  const assigned = mixedNames(text, hits);
  if (!assigned?.length) add(text.slice(0, hits[0]?.index).replace(/^(and\b|,)\s*/i, ''));
  hits.forEach((m, i) => {
    const n = (m[1] ?? '').toLowerCase(),
      u = (m[2] ?? '').toLowerCase();
    add(
      assigned?.[i] ?? text.slice((m.index ?? 0) + m[0].length, hits[i + 1]?.index),
      /^(a|an)$/.test(n) ? 1 : Math.max(Number(n) || 0, quantities.indexOf(n)),
      unitName(u),
    );
  });
  const trailing = assigned?.[hits.length];
  if (trailing) add(trailing);
  return lines;
}
const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function sound(s: string) {
  return s
    .replace(/ph/g, 'f')
    .replace(/[ckq]/g, 'k')
    .replace(/z/g, 's')
    .replace(/r(?=[^aeiou])/g, '')
    .replace(/e$/, '')
    .replace(/[aeiouy]+/g, 'a')
    .replace(/(.)\1+/g, '$1');
}
function similarity(a: string, b: string) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0] ?? 0;
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = d[j] ?? 0;
      d[j] = Math.min(old + 1, (d[j - 1] ?? 0) + 1, prev + Number(a[i - 1] !== b[j - 1]));
      prev = old;
    }
  }
  return 1 - (d[b.length] ?? 0) / Math.max(1, a.length, b.length);
}

export function ranked(products: ReadonlyMap<string, Product>, name: string, unit: string) {
  const key = clean(name).slice(0, 45),
    phone = sound(key);
  const rows = [];
  for (const p of products.values()) {
    let score = 0;
    for (const alias of [p.brandName, p.genericName, ...p.synonyms]) {
      const a = clean(alias).slice(0, 45);
      if (!a || !key) continue;
      if (key === a) {
        score = 1;
        break;
      }
      const first = clean(alias.split(/[\s/-]/)[0] ?? '');
      const candidate = first.length >= 3 && first.length >= key.length - 3 ? first : a;
      score = Math.max(
        score,
        a.startsWith(key) ? 0.86 : 0,
        0.52 * similarity(key, candidate) + 0.48 * similarity(phone, sound(candidate)),
      );
    }
    if (score > 0)
      rows.push({
        p,
        score: score + (unitFor(p, unit) ? 0.1 : 0) + (p.totalSellableBase > 0 ? 0.025 : 0),
      });
  }
  return rows
    .sort((a, b) => b.score - a.score)
    .slice(0, 16)
    .map((x) => x.p);
}
export function label(p: Product) {
  return [p.brandName, p.strengthValue + p.strengthUnit, p.dosageForm].filter(Boolean).join(' ');
}

type Entry = { key: string; phone: string; skel: string; items: Product[] };
type Index = Entry[];
const indexes = new WeakMap<ReadonlyMap<string, Product>, Index>();
const letters = (x: string) => x.toLowerCase().replace(/[^a-z]/g, '');
const phone = (w: string) =>
  w
    .replace(/r(?=[^aeiou]|$)/g, '')
    .replace(/ph/g, 'f')
    .replace(/ch|qu/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/c(?=[iey])/g, 's')
    .replace(/c/g, 'k')
    .replace(/z/g, 's')
    .replace(/y/g, 'i')
    .replace(/th/g, 't')
    .replace(/ai/g, 'e')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/e$/, '')
    .replace(/(.)\1+/g, '$1');
function entry(key: string): Entry {
  const p = phone(key);
  return { key, phone: p, skel: p.replace(/[aeiou]/g, ''), items: [] };
}
const packaging =
  /[\d(,+/%:;]|\b(?:inhalers?|sachets?|drops?|inj|injections?|vials?|syrups?|syrp|syp|syr|suspension|susp|creams?|ointments?|oint|gel|lotion|tabs?|tablets?|caps?|capsules?|eye|ear|nasal|oral|sugar|adult|junior|baby|india|uk|mg|mls?|extra|forte|plus|advance|xr|sr|dry|powder|solution|spray|pack|bottle|original)\b/;
/** The spoken part of a stock label, without strength, form or pack wording. */
export function familyLabel(name: string) {
  const head = name
    .toLowerCase()
    // "5ML SYRINGES" starts with the size.
    .replace(/^\s*\d+(?:\.\d+)?\s*(?:mls?|cc|mg)\s+(?=[a-z]{4})/, '')
    .replace(/\b(tabs?|caps?|inj|syp|syr|susp)(?=\d)/g, '$1 ')
    .split(packaging)[0];
  return (head ?? '').replace(/[^a-z]+/g, ' ').trim();
}
// Words that make it another product of the same name.
const types =
  'xr|sr|er|cr|mr|xl|la|ds|retard|forte|plus|extra|advance|cold|flu|night|junior|baby|adult'.split(
    '|',
  );
const forms =
  /cream|gel|ointment|lotion|syrup|suspension|drop|injection|inhaler|suppositor|pessar|nebule|\beye|\bear(?=s?\b|drop)|nasal/g;
export const typed = (name: string) =>
  name
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((word) => types.includes(word));
/**
 * How well the type in a product name, such as XR or Extra, suits the name that was heard. A
 * misheard type still counts: "glucophagex are" is closer to Glucophage XR than to Glucophage.
 */
export function typeFit(p: Product, heard: string) {
  const base = letters(familyLabel(p.brandName)),
    own = typed(p.brandName).filter((t) => !base.endsWith(t));
  const key = letters(heard);
  if (!base || !key) return 0;
  // "Hydrocortisone cream" names the form too.
  const listed = [p.brandName, p.dosageForm, formOf(p)].join(' ').toLowerCase();
  const named = heard.toLowerCase().match(forms) ?? [];
  // An eye drop is no ear drop, so every such word has to be there.
  const form = named.filter((word) => listed.includes(word)).length / Math.max(1, named.length);
  if (!own.length) return form + sim(key, base);
  const spelled = own.map((t) => (t.length === 2 ? spellOut(t.toUpperCase()) : t)).join('');
  return form + Math.max(sim(key, base + own.join('')), sim(key, base + spelled));
}
/** The type that was heard, when this product does not have it. A type stands after the name. */
export function missingType(p: Product, heard: string) {
  const listed = [p.brandName, p.genericName, ...p.synonyms].join(' ').toLowerCase();
  const words = heard.toLowerCase().match(/[a-z]+/g) ?? [];
  const other = new RegExp(`^(?:${units})(?:es|s)?$`);
  let end = words.length;
  while (end > 1 && (types.includes(words[end - 1] ?? '') || other.test(words[end - 1] ?? '')))
    end--;
  const missing = words
    .slice(end)
    .find((t) => types.includes(t) && t.length < 6 && !listed.split(/[^a-z]+/).includes(t));
  return missing ? (missing.length === 2 ? missing.toUpperCase() : missing) : '';
}
function dictionary(products: ReadonlyMap<string, Product>) {
  const cached = indexes.get(products);
  if (cached) return cached;
  const map = new Map<string, Entry>();
  for (const p of products.values()) {
    for (const name of [p.brandName, p.genericName, ...p.synonyms]) {
      const key = letters(familyLabel(name));
      if (
        /^(?:vitamin|sodium|calcium|oral|water|cream|capsule|acid|oil|syrup|sterile)$/.test(key) ||
        key.length < 4 ||
        key.length > 35
      )
        continue;
      const e = map.get(key) ?? entry(key);
      if (!e.items.includes(p)) e.items.push(p);
      map.set(key, e);
    }
  }
  const result = [...map.values()];
  indexes.set(products, result);
  return result;
}
const groups = ['aeiouy', 'bp', 'vf', 'kgqc', 'sz', 'lr', 'td', 'mn'];
const group = (c: string) => groups.find((g) => g.includes(c)) ?? c;
const costs = Array.from({ length: 26 }, (_, i) => group(String.fromCharCode(97 + i)));
// Synchronous edit distance, with a shared row for bounded inventory keys.
const work = new Float32Array(100);
function sim(a: string, b: string, weighted = false) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const d = work;
  for (let j = 0; j <= b.length; j++) d[j] = j;
  for (let i = 0; i < a.length; i++) {
    let prev = i;
    d[0] = i + 1;
    for (let j = 0; j < b.length; j++) {
      const old = d[j + 1] ?? 0;
      const sub =
        a[i] === b[j]
          ? 0
          : weighted && costs[a.charCodeAt(i) - 97] === costs[b.charCodeAt(j) - 97]
            ? 0.25
            : 1;
      d[j + 1] = Math.min(old + 1, (d[j] ?? 0) + 1, prev + sub);
      prev = old;
    }
  }
  return 1 - (d[b.length] ?? 0) / Math.max(a.length, b.length);
}
// Myers' bit-vector edit distance. Dictionary and query keys contain only a-z.
// Reuse the query masks across families. Long keys and fractional substitution
// costs still use the scalar implementation above.
function similarityTo(query: string) {
  const n = query.length;
  if (!n || n > 31) return (word: string) => sim(query, word);
  const masks = new Int32Array(26);
  for (let i = 0; i < n; i++) {
    const k = query.charCodeAt(i) - 97;
    masks[k] = (masks[k] ?? 0) | (1 << i);
  }
  const high = 1 << (n - 1);
  return (word: string) => {
    let positive = ~0,
      negative = 0,
      distance = n;
    for (let i = 0; i < word.length; i++) {
      const eq = masks[word.charCodeAt(i) - 97] ?? 0;
      const vertical = eq | negative;
      const horizontal = (((eq & positive) + positive) ^ positive) | eq;
      let plus = negative | ~(horizontal | positive);
      let minus = positive & horizontal;
      if (plus & high) distance++;
      if (minus & high) distance--;
      plus = (plus << 1) | 1;
      minus <<= 1;
      positive = minus | ~(vertical | plus);
      negative = plus & vertical;
    }
    return 1 - distance / Math.max(n, word.length);
  };
}
function prefix(a: string, b: string) {
  let i = 0;
  while (i < 4 && i < a.length && a[i] === b[i]) i++;
  return i / 4;
}
// Twelve is what a dozen means. The unit can follow the name, as in "one salbutamol inhaler".
const counted = quantities.slice(1).join('|');
const dozen = new RegExp(
  `\\b(?:(half|an?|${counted}|\\d)\\s+(?:a\\s+)?)?dozen\\s+(?=(?:${units}))`,
  'gi',
);
const inhaler = new RegExp(`\\b(an?|${counted}|\\d{1,3})\\s+([a-z-]{5,})\\s+inhalers?\\b`, 'gi');
function plainCounts(text: string) {
  return text
    .replace(dozen, (_, many: string | undefined) => {
      const n = (many ?? 'a').toLowerCase();
      const times = /^an?$/.test(n) ? 1 : Number(n) || quantities.indexOf(n);
      return String(n === 'half' ? 6 : 12 * times) + ' ';
    })
    .replace(inhaler, '$1 inhaler of $2');
}
export function decodeLines(text: string) {
  const normalized = plainCounts(text)
    .replace(
      /(\d\s*(?:mg|mcg|ml|milligrams?|%))[, ]+too? (?=(?:tablets|capsules|strips|bottles|tubes)\b)/gi,
      '$1 two ',
    )
    .replace(/\bcups? of\b/gi, 'capsules of')
    .replace(/\bvariants of\b/gi, 'vials of')
    .replace(/\b(circuits?|sockets?|saccades|searchits) of\b/gi, 'sachets of')
    .replace(/\b(via|vale|veil|virus|vio|vile|vayov|viles|viols?)\s+of\b/gi, 'vial of')
    .replace(/\b(streets?|ships?) of\b/gi, 'strips of')
    .replace(/\bbutters? of\b/gi, 'bottles of')
    .replace(/\bfirst strips?\b/gi, 'four strips')
    .replace(/\b(\d+)[.,]\s+/g, '$1 ');
  return orders(normalized).map((r) => ({ ...r, inferred: normalized !== text }));
}
// How stock names are pronounced does not change, and working it out takes most of the time.
const entries = new Map<string, Entry>();
function known(key: string) {
  const old = entries.get(key);
  if (old) return old;
  if (entries.size > 30000) entries.clear();
  const e = entry(key);
  entries.set(key, e);
  return e;
}
/** Compares one letters-only name with many others by spelling and pronunciation. */
export function speller(name: string) {
  const q = entry(name),
    spelled = similarityTo(q.key),
    pronounced = similarityTo(q.phone),
    skeleton = similarityTo(q.skel);
  return (other: string) => {
    if (other === name) return 1;
    const e = known(other);
    return (
      0.25 * spelled(e.key) +
      0.3 * pronounced(e.phone) +
      0.15 * skeleton(e.skel) +
      0.25 * sim(q.key, e.key, true) +
      0.05 * prefix(q.key, e.key)
    );
  };
}
/** Weighted spelling and pronunciation similarity between two letters-only names. */
export const spelling = (a: string, b: string) => speller(a)(b);
/**
 * A named selling unit, or a product sold as Each whose form suits the spoken unit. A record
 * without a form is only offered when the name is `near`, since it cannot confirm anything.
 */
export const offered = (p: Product, unit: string, near = false) =>
  !!unitFor(p, unit) || formFit(p, unit) > (near ? 0 : 0.5);
const alphabet =
  'ay bee cee dee ee ef jee aitch eye jay kay el em en o pee cue ar es tee you vee doubleyou ex why zed'.split(
    ' ',
  );
/** A short word in capitals was heard as separate letters, so write out how they sound. */
export const spellOut = (name: string) =>
  name
    .trim()
    .replace(/^[A-Z]{2,4}$/, (s) => [...s].map((c) => alphabet[c.charCodeAt(0) - 65]).join(''));
const digits = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
/** How alike the heard name and the closest name of this product are, from 0 to 1. */
export function nameFit(p: Product, heard: string) {
  const said = heard.replace(new RegExp(`\\b(?:${units})(?:es|s)?\\b|\\bof\\b`, 'gi'), ' ').trim();
  const bare = said.replace(new RegExp(`\\b(?:${types.join('|')})\\b`, 'gi'), ' ');
  // "HCT" may be listed as written or stand for how its letters sound, and "a 10-olol" is a name.
  const spoken = said.replace(/\d+/g, (n) => digits[Number(n)] ?? '');
  const fits = [...new Set([said, bare, spoken, spellOut(said)].map(letters))]
    .filter(Boolean)
    .map((key) => speller(key.slice(0, 45)));
  let best = 0;
  for (const name of [p.brandName, p.genericName, ...p.synonyms]) {
    const words = familyLabel(name).split(' ');
    const parts = [1, 2, 3].map((n) => words.slice(0, n).join(''));
    // "Ferrous + Folic acid" has its second medicine after the sign.
    parts.push(letters(name.split(/\d/)[0] ?? ''));
    for (const part of new Set(parts))
      if (part.length > 2) best = Math.max(best, ...fits.map((fit) => fit(part.slice(0, 45))));
  }
  return best;
}
/**
 * The recording can point to a product although the name was written very differently. That is
 * often right, but it is also how a medicine that is not stocked brings up another one.
 */
export const unclearName = (p: Product, heard: string) => !!heard && nameFit(p, heard) < 0.5;
/** Names with the same key are pronounced the same, such as Aciclovir and Acyclovir. */
export const soundKey = (key: string) => phone(key);
/** How alike a name must be before stock without a form is offered for a spoken unit. */
export const alike = 0.75;
// Strength-aware Small + Medium study ranking. Apply catalogue constraints
// before scoring. An exact family with an unavailable variant stays unresolved.
function strengthRank(lex: Index, name: string, strength: string, unit: string) {
  const expanded = spellOut(name);
  const q = entry(letters(expanded.normalize('NFD').replace(/[\u0300-\u036f]/g, '')).slice(0, 40));
  const exact = lex.some((e) => e.key === q.key);
  // Resolve short omissions before checking stock. Missing strength metadata
  // must not promote a different family just because its dose is known.
  const near = (key: string) => key.startsWith(q.key) && key.length <= q.key.length + 2;
  const partial = !exact && q.key.length >= 5 && lex.some((e) => near(e.key));
  const ranked: { score: number; items: Product[] }[] = [];
  // Stock often mixes named units with a plain Each. Both are listed, and the name decides
  // before the unit. Otherwise another brand would hide the product that was asked for.
  const listed = letters(name).length >= 4;
  for (const e of lex) {
    if (!q.key || (exact && e.key !== q.key) || (partial && !near(e.key))) continue;
    const score = exact
      ? 1.1
      : q.phone === e.phone
        ? 1
        : 0.25 * sim(q.key, e.key) +
          0.3 * sim(q.phone, e.phone) +
          0.15 * sim(q.skel, e.skel) +
          0.25 * sim(q.key, e.key, true) +
          0.05 * prefix(q.key, e.key);
    const items = e.items.filter(
      (p) =>
        (listed ? offered(p, unit, score >= alike) : unitFor(p, unit)) &&
        matchesStrength(p, strength),
    );
    if (!items.length) continue;
    const trade = (p: Product) => Number(letters(p.brandName).startsWith(e.key));
    const loose = (p: Product) => Number(loosely(p, strength));
    const named = (p: Product) => (unitFor(p, unit) ? 2 : formFit(p, unit));
    const fit = new Map(items.map((p) => [p, trade(p) ? typeFit(p, expanded) : 0]));
    ranked.push({
      // "Losartan 50mg" goes before "Lorsatan 50", also when that is spelled a little closer.
      score: score - (items.every(loose) ? 0.15 : 0),
      items: items.sort(
        (a, b) =>
          loose(a) - loose(b) ||
          trade(b) - trade(a) ||
          (fit.get(b) ?? 0) - (fit.get(a) ?? 0) ||
          named(b) - named(a),
      ),
    });
  }
  ranked.sort((a, b) => b.score - a.score);
  const confidence = ranked[0]?.score ?? 0,
    gap = confidence - (ranked[1]?.score ?? 0);
  const choices =
    confidence >= 0.35 ? [...new Set(ranked.flatMap((e) => e.items))].slice(0, 5) : [];
  return {
    choices,
    confidence,
    gap,
    ambiguous:
      partial ||
      gap < 0.075 ||
      (ranked[0]?.items.length ?? 0) > 1 ||
      choices.some((p) => !unitFor(p, unit)),
  };
}

export function matchList(
  products: ReadonlyMap<string, Product>,
  text: string,
  penalty = 0.2,
  prior = 0.055,
) {
  const lex = dictionary(products);
  return decodeLines(text).map((rawLine) => {
    const line = { ...rawLine, ...extractStrength(rawLine.name) };
    if (line.uncertain)
      return { ...line, choices: [] as Product[], confidence: 0, gap: 0, ambiguous: true };
    if (line.strength && line.unit) {
      return { ...line, ...strengthRank(lex, line.name, line.strength, line.unit) };
    }
    const q = entry(letters(line.name).slice(0, 40));
    const spelling = similarityTo(q.key),
      pronunciation = similarityTo(q.phone),
      skeleton = similarityTo(q.skel);
    const scores = [];
    for (const e of lex) {
      if (!q.key || e.key.length > q.key.length * 2 || q.key.length > e.key.length * 2) continue;
      const edit = spelling(e.key),
        phonetic = pronunciation(e.phone),
        skel = skeleton(e.skel),
        weighted = sim(q.key, e.key, true);
      const raw =
        q.key === e.key
          ? 1
          : 0.25 * edit +
            0.3 * phonetic +
            0.15 * skel +
            0.25 * weighted +
            0.05 * prefix(q.key, e.key);
      const compatible = e.items.some((p) => unitFor(p, line.unit));
      // Treat phonetic twins as a tie before unit and catalogue frequency adjustments.
      const score =
        (q.phone === e.phone ? 1 : raw) +
        prior * Math.min(2, Math.log(e.items.length)) -
        (compatible ? 0 : penalty);
      scores.push({ raw, score, e, compatible });
    }
    scores.sort((a, b) => b.score - a.score);
    // "Asomex D" as it is listed goes before Asomex, whatever unit it is kept in.
    const named = scores.findIndex((s) => s.e.key === q.key);
    if (
      named > 0 &&
      scores[0]?.e.phone !== q.phone &&
      scores[named]?.e.items.some((p) => unitFor(p, line.unit) || formFit(p, line.unit) > 0)
    )
      scores.unshift(...scores.splice(named, 1));
    const best = scores[0];
    // Compare the name before considering the strength. An unavailable strength of an
    // exact family cannot turn into another drug simply because it has the right number.
    const exactFamily = line.strength && scores.find((s) => s.e.key === q.key);
    const families = exactFamily
      ? [exactFamily]
      : scores
          .slice(0, 12)
          .filter((s) => !line.strength || (s.raw >= 0.5 && s.score >= (best?.score ?? 0) - 0.08));
    // The product that carries the name goes before others that only contain the medicine.
    const mixture = (p: Product) =>
      Number(/\+|,|\band\b|\bwith\b/i.test([p.genericName, p.strengthValue].join(' ')));
    const choices = [
      ...new Set(
        families.flatMap((s) =>
          s.e.items
            .filter((p) => matchesStrength(p, line.strength))
            .map((p) => ({
              p,
              loose: Number(loosely(p, line.strength)),
              trade: Number(letters(familyLabel(p.brandName)) === s.e.key),
              fit: letters(familyLabel(p.brandName)) === s.e.key ? typeFit(p, line.name) : 0,
              unit: Number(!!unitFor(p, line.unit)) || formFit(p, line.unit) / 2,
            }))
            .sort(
              (a, b) =>
                Number(b.unit > 0) - Number(a.unit > 0) ||
                a.loose - b.loose ||
                b.trade - a.trade ||
                b.fit - a.fit ||
                mixture(a.p) - mixture(b.p) ||
                b.unit - a.unit ||
                (b.p.sales90Days ?? 0) - (a.p.sales90Days ?? 0),
            )
            .map((x) => x.p),
        ),
      ),
    ];
    const variants = families[0]?.e.items.filter((p) => matchesStrength(p, line.strength)) ?? [];
    return {
      ...line,
      ambiguous:
        line.uncertain ||
        variants.length > 1 ||
        scores.some((s) => s.e !== best?.e && s.e.phone === best?.e.phone),
      choices: choices.slice(0, 16),
      confidence:
        best && choices[0] && unitFor(choices[0], line.unit) && line.qty && !line.uncertain
          ? best.raw
          : 0,
      gap: (best?.score ?? 0) - (scores[1]?.score ?? 0),
    };
  });
}

export function merge<
  T extends {
    qty: number;
    unit: string;
    confidence: number;
    gap: number;
    strength?: string;
    uncertain?: boolean;
  },
>(a: T[], b: T[]) {
  // Never discard a spoken measurement or turn a conflict into an automatic pick.
  if (a.some((l) => l.strength || l.uncertain) || b.some((l) => l.strength || l.uncertain)) {
    if (a.length !== b.length || a.some((l, i) => l.qty !== b[i]?.qty || l.unit !== b[i]?.unit)) {
      const retained =
        !a.length || (!a.some((l) => l.strength) && b.some((l) => l.strength)) ? b : a;
      return retained.map((l) => ({ ...l, uncertain: true }));
    }
    return a.map((l, i) => {
      const alt = b[i];
      if (!alt) return l;
      if (l.strength !== alt.strength || l.uncertain || alt.uncertain)
        return { ...(l.strength || !alt.strength ? l : alt), uncertain: true };
      return alt.confidence > l.confidence ? alt : l;
    });
  }
  const quality = (l: T) => l.confidence + Math.min(0.15, l.gap);
  const total = (ls: T[]) => ls.reduce((s, l) => s + quality(l) - 0.45, 0);
  if (a.length !== b.length || a.some((l, i) => l.qty !== b[i]?.qty || l.unit !== b[i]?.unit))
    return total(b) > total(a) ? b : a;
  return a.map((l, i) => {
    const alt = b[i];
    return alt && quality(alt) > quality(l) ? alt : l;
  });
}

export function needsRetry(lines: ReturnType<typeof matchList>) {
  return !lines.length || lines.some((l) => l.confidence < 0.45);
}

type SaleLine = ReturnType<typeof matchList>[number];
const usable = (l: SaleLine) =>
  !!(l.qty && l.unit && l.choices.length && !l.uncertain && l.confidence >= 0.35);
export function saleRetry(lines: SaleLine[]) {
  return !lines.length || lines.some((l) => !usable(l));
}
export function reconcileSale(first: SaleLine[], second?: SaleLine[]) {
  let lines = first;
  if (second) {
    if (first.length !== second.length) {
      if (second.filter(usable).length > first.filter(usable).length)
        lines = second.map((l) => ({ ...l, ambiguous: true }));
    } else
      lines = first.map((l, i) => {
        const alt = second[i];
        if (!alt || usable(l) || !usable(alt) || alt.qty !== l.qty || alt.unit !== l.unit) return l;
        return { ...alt, ambiguous: true };
      });
  }
  const [a, b] = lines;
  if (a && b && !a.qty && !a.unit && a.name === b.name && a.strength === b.strength && b.qty)
    return lines.slice(1);
  return lines;
}

// Manual review only. A partial name must never relax a spoken strength or unit.
export function reviewByName(
  products: ReadonlyMap<string, Product>,
  name: string,
  strength: string,
  unit: string,
) {
  const prefix = name.trim().toLowerCase();
  if (!strength || !unit || !/^[a-z]{5,}$/.test(prefix)) return [];
  const matches: Product[] = [];
  for (const product of products.values()) {
    if (!product.brandName.toLowerCase().startsWith(prefix)) continue;
    if (!unitFor(product, unit) || !matchesStrength(product, strength)) continue;
    matches.push(product);
    if (matches.length >= 8) break;
  }
  return matches;
}
