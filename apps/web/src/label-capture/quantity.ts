/** Resolve spoken unit names against one product. Never infer a pack size from
 * a common brand, the grammar, or the presence of only one pack. */
export interface CountUnit {
  level: string;
  name: string;
  baseQty?: number;
}
interface Part {
  unit: CountUnit;
  count: number;
}
export interface SpokenCount {
  /** A single level for opening counts, phone files and invoice lines. */
  line: Part;
  /** Keep a pack + loose split when the stock form can display it. */
  packs: Part | null;
  loose: number;
  total: number | null;
  calculation: string;
}

const small =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const tens = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const units =
  'box boxes strip strips tablet tablets capsule capsules bottle bottles vial vials pack packs piece pieces unit units sachet sachets tube tubes ampoule ampoules tin tins blister blisters carton cartons pair pairs dose doses singles single injection injections kit kits roll rolls bag bags jar jars'.split(
    ' ',
  );
// Keep common conflicting words in the vocabulary. A negative, fraction or
// correction should cause a retry, never be stripped from a recognised count.
export const quantityGrammar = [
  ...small,
  ...tens,
  'hundred',
  'thousand',
  'and',
  'plus',
  'loose',
  ...units,
  'point',
  'half',
  'minus',
  'no',
  'not',
  '[unk]',
];

function underHundred(words: string[]) {
  const a = words[0] ?? '';
  if (words.length === 1 && small.includes(a)) return small.indexOf(a);
  const t = tens.indexOf(a);
  if (t < 0 || words.length > 2) return null;
  if (words.length === 1) return (t + 2) * 10;
  const ones = small.indexOf(words[1] ?? '');
  return ones >= 1 && ones <= 9 ? (t + 2) * 10 + ones : null;
}
function underThousand(words: string[]): number | null {
  if (words[1] !== 'hundred') return underHundred(words);
  const n = small.indexOf(words[0] ?? '');
  if (n < 1 || n > 9) return null;
  if (words.length === 2) return n * 100;
  const rest = underHundred(words.slice(words[2] === 'and' ? 3 : 2));
  return rest ? n * 100 + rest : null;
}
export function spokenNumber(words: string[]) {
  const split = words.indexOf('thousand');
  if (split === -1) return underThousand(words);
  const n = underThousand(words.slice(0, split));
  if (!n) return null;
  if (words.length === split + 1) return n * 1000;
  const rest = underThousand(words.slice(split + (words[split + 1] === 'and' ? 2 : 1)));
  return rest ? n * 1000 + rest : null;
}
export function quantityUnit(name: string) {
  const key = name
    .toLowerCase()
    .trim()
    .replace(/\s*\(\s*\d+(?:\s*[x×]\s*\d+)*\s*\)$/, '')
    .trim();
  if (key === 'boxes') return 'box';
  if (key === 'pack / box') return 'box';
  // "Each" says nothing of tablets or strips: only a plain piece is one of it.
  if (key === 'single piece' || key === 'each') return 'piece';
  if (key === 'tabs' || key === 'tab') return 'tablet';
  if (key === 'caps' || key === 'cap') return 'capsule';
  return key.replace(/s$/, '');
}

function formatUnit(n: number, name: string) {
  const key = quantityUnit(name);
  const plural = key === 'box' ? 'boxes' : key + 's';
  if (units.includes(key) && units.includes(plural)) return n === 1 ? key : plural;
  return name;
}

export function parseQuantity(text: string, catalogue: readonly CountUnit[]): SpokenCount | null {
  const words = text.toLowerCase().trim().split(/\s+/);
  const parts: Part[] = [];
  let start = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? '';
    if (!units.includes(word)) continue;
    const loose = words[i - 1] === 'loose';
    const count = spokenNumber(words.slice(start, loose ? i - 1 : i));
    if (count === null) return null;
    const matches = catalogue.filter(
      (u) =>
        quantityUnit(u.name) === quantityUnit(word) ||
        (u.name === 'Pack / box' && quantityUnit(word) === 'pack'),
    );
    const unit = matches[0];
    if (matches.length !== 1 || !unit || parts.some((p) => p.unit.level === unit.level))
      return null;
    if (loose && unit.baseQty !== 1) return null;
    if (unit.baseQty !== undefined && (!Number.isSafeInteger(unit.baseQty) || unit.baseQty <= 0))
      return null;
    parts.push({ unit, count });
    start = i + 1;
    if (words[start] === 'and' || words[start] === 'plus') {
      start++;
      if (start === words.length) return null;
    }
  }
  if (start !== words.length) return null;
  return counted(parts, catalogue);
}

/** A count typed in one of the product's own units. */
export function typedQuantity(raw: string, level: string, catalogue: readonly CountUnit[]) {
  const unit = catalogue.find((u) => u.level === level);
  return unit && /^\d{1,9}$/.test(raw.trim())
    ? counted([{ unit, count: Number(raw) }], catalogue)
    : null;
}

function counted(parts: readonly Part[], catalogue: readonly CountUnit[]): SpokenCount | null {
  const first = parts[0];
  if (!first) return null;
  const bases = catalogue.filter((u) => u.baseQty === 1);
  const base = bases.length === 1 ? bases[0] : undefined;
  const mixed = parts.length > 1;
  if (mixed && (!base || parts.some((p) => !p.unit.baseQty || p.count === 0))) return null;
  const total = parts.every((p) => p.unit.baseQty !== undefined)
    ? parts.reduce((sum, p) => sum + p.count * (p.unit.baseQty ?? 0), 0)
    : null;
  if (total !== null && (!Number.isSafeInteger(total) || total > 999999999)) return null;
  const packs = parts.filter((p) => (p.unit.baseQty ?? 0) > 1);
  const line = mixed && base && total !== null ? { unit: base, count: total } : first;
  const calculation = parts
    .map(
      (p) =>
        String(p.count) +
        (p.unit.baseQty && p.unit.baseQty > 1 ? ' × ' + String(p.unit.baseQty) : ''),
    )
    .join(' + ');
  return {
    line,
    packs: packs.length === 1 ? (packs[0] ?? null) : null,
    loose: parts.find((p) => p.unit.baseQty === 1)?.count ?? 0,
    total,
    calculation:
      base && total !== null && (mixed || packs.length > 0)
        ? calculation + ' = ' + String(total) + ' ' + formatUnit(total, base.name)
        : String(line.count) + ' ' + formatUnit(line.count, line.unit.name),
  };
}
