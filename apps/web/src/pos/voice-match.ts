import type { PosProductRecord as Product } from './RetailPos.js';
const quantities =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(
    ' ',
  );
const units =
  'strip|tablet|tab|capsule|cap|bottle|tube|vial|sachet|inhaler|box|pack|ampoule|piece|unit';
const start = new RegExp(
  '\\b(\\d+|a|an|' + quantities.join('|') + ')\\s+(' + units + ')(?:es|s)?\\b(?:\\s+of\\b)?',
  'gi',
);
export function orders(text: string) {
  const hits = [...text.matchAll(start)];
  const lines: { name: string; qty: number; unit: string }[] = [];
  function add(s: string, qty = 0, unit = '') {
    const name = s
      .replace(/^[\s,.;:]+|[\s,.;:]+$/g, '')
      .replace(/\s+and$/i, '')
      .trim();
    if (qty || name) lines.push({ name, qty, unit });
  }
  add(text.slice(0, hits[0]?.index).replace(/^(and|,)\s*/i, ''));
  hits.forEach((m, i) => {
    const n = (m[1] ?? '').toLowerCase(),
      u = (m[2] ?? '').toLowerCase();
    add(
      text.slice((m.index ?? 0) + m[0].length, hits[i + 1]?.index),
      /^(a|an)$/.test(n) ? 1 : Math.max(Number(n) || 0, quantities.indexOf(n)),
      u === 'tab' ? 'tablet' : u === 'cap' ? 'capsule' : u,
    );
  });
  return lines;
}
export function unitFor(p: Product, unit: string) {
  if (!unit) return '';
  const matches = p.units.filter((u) =>
    [u.level, u.name.split(/[\s(]/)[0] ?? ''].some((x) =>
      [unit, unit + 's', unit + 'es'].includes(x.toLowerCase()),
    ),
  );
  return matches.length === 1 ? (matches[0]?.level ?? '') : '';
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
