export type Field = 'batch' | 'expiry';
export type Pair = Record<Field, string>;
export type InputSource = 'photo' | 'voice' | 'typed';
export type ConfirmedPair = Pair & { iso: string; source: Record<Field, InputSource> };

const months =
  'january february march april may june july august september october november december'.split(
    ' ',
  );
const digits = 'zero one two three four five six seven eight nine'.split(' ');
const teens =
  'ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const tens = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const letters =
  'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu'.split(
    ' ',
  );
export const grammar = (field: Field) => [
  ...digits,
  ...(field === 'batch'
    ? [...letters, 'dash', 'slash', 'x', 'ray']
    : [...months, ...teens, ...tens, 'thousand', 'and']),
  '[unk]',
];
const pad = (n: number) => String(n).padStart(2, '0');

export function parseDate(raw: string) {
  const text = raw.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const local = /^(?:(\d{1,2})\/)?(\d{1,2})\/(\d{2}|\d{4})$/.exec(text);
  if (!iso && !local) return null;
  const month = Number(iso?.[2] ?? local?.[2]);
  const printedDay = iso?.[3] ?? local?.[1];
  const y = iso?.[1] ?? local?.[3] ?? '';
  const year = Number(y.length === 2 ? '20' + y : y);
  if (year < 2000 || year > 2099 || month < 1 || month > 12) return null;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = printedDay ? Number(printedDay) : last;
  if (day < 1 || day > last) return null;
  const name = months[month - 1];
  if (!name) return null;
  return {
    iso: year + '-' + pad(month) + '-' + pad(day),
    label: (printedDay ? pad(day) + '/' : '') + pad(month) + '/' + year,
    display:
      (printedDay ? day + ' ' : '') + name.charAt(0).toUpperCase() + name.slice(1) + ' ' + year,
    hasDay: !!printedDay,
  };
}
export function batchOK(raw: string) {
  return (
    raw.length <= 100 &&
    /^[A-Za-z0-9]+(?:[./ _-][A-Za-z0-9]+)*$/.test(raw) &&
    !/^(?:LOT|BATCH|EXP|MFG|MFD|UNKNOWN|NONE|N\/A|NIL|NA|NULL)$/i.test(raw)
  );
}
function numberWords(words: string[]): number | null {
  if (words.length === 0) return null;
  if (words.every((w) => digits.includes(w)))
    return Number(words.map((w) => digits.indexOf(w)).join(''));
  if (words.length === 1 && teens.includes(words[0] ?? ''))
    return teens.indexOf(words[0] ?? '') + 10;
  const tensIndex = tens.indexOf(words[0] ?? '');
  if (tensIndex < 0 || words.length > 2) return null;
  const remainder = words.length === 2 ? digits.indexOf(words[1] ?? '') : 0;
  if (remainder < 0 || (words.length === 2 && remainder === 0)) return null;
  return (tensIndex + 2) * 10 + remainder;
}
export function parseSpeech(field: Field, raw: string): string | null {
  const words = raw
    .trim()
    .toLowerCase()
    .replace(/\bx ray\b/g, 'xray')
    .split(/\s+/);
  if (field === 'batch') {
    let out = '';
    for (const w of words) {
      if (digits.includes(w)) out += digits.indexOf(w);
      else if (letters.includes(w)) out += String.fromCharCode(65 + letters.indexOf(w));
      else if (w === 'dash' || w === 'slash') out += w === 'dash' ? '-' : '/';
      else return null;
    }
    return batchOK(out) ? out : null;
  }
  const mi = words.findIndex((w) => months.includes(w));
  if (mi === -1) return null;
  const day = mi ? numberWords(words.slice(0, mi)) : null;
  if (mi && (!day || mi > 2)) return null;
  const yearWords = words.slice(mi + 1);
  let yr: number | null;
  if (yearWords.length === 4 && yearWords.every((w) => digits.includes(w)))
    yr = numberWords(yearWords);
  else {
    let offset = 0;
    if (yearWords[0] === 'twenty') offset = 1;
    else if (yearWords[0] === 'two' && yearWords[1] === 'thousand')
      offset = yearWords[2] === 'and' ? 3 : 2;
    if (!offset || yearWords.length - offset > 2) return null;
    const tail = numberWords(yearWords.slice(offset));
    if (tail === null || tail < 10 || tail > 99) return null;
    yr = 2000 + tail;
  }
  if (!yr || yr < 2000 || yr > 2099) return null;
  const month = months.indexOf(words[mi] ?? '') + 1;
  return parseDate((day ? pad(day) + '/' : '') + pad(month) + '/' + yr)?.label ?? null;
}

// Only accept complete labelled rows. No date ordering guesses, character repairs,
// manufacturer dates, inferred batch IDs or substitutions from a nearby catalogue entry.
type Line = {
  text: string;
  confidence: number;
  x: number;
  y: number;
  width: number;
  height: number;
};
export function printedFields(lines: Line[]): Partial<Pair> {
  const rows: Line[][] = [];
  for (const line of [...lines].sort((a, b) => a.y - b.y)) {
    const group = rows.find(
      ([r]) =>
        r &&
        Math.abs(r.y + r.height / 2 - (line.y + line.height / 2)) <
          Math.min(line.height, r.height) * 0.45,
    );
    if (group) group.push(line);
    else rows.push([line]);
  }
  const out: Partial<Pair> = {};
  const seen = new Set<Field>();
  for (const group of rows) {
    group.sort((a, b) => a.x - b.x);
    const row = group.map((l) => l.text.trim()).join(' ');
    const prefix =
      /^(LOT(?:\s*NO\.?)?|BATCH(?:\s*NO\.?)?|B\.?\s*NO\.?|BN|EXP(?:IRY)?(?:\s*DATE)?\.?)\s*[:#]?\s+/i.exec(
        row,
      ) ?? /^(LOT|BATCH|EXP|B\.NO\.)[:#]/i.exec(row);
    if (!prefix?.[1]) continue;
    const field = prefix[1].toUpperCase().startsWith('EXP') ? 'expiry' : 'batch';
    if (seen.has(field)) {
      if (field === 'batch') delete out.batch;
      else delete out.expiry;
      continue;
    }
    seen.add(field);
    if (
      group.some((l, i) => {
        const previous = group[i - 1];
        return (
          !Number.isFinite(l.confidence) ||
          l.confidence < 0.8 ||
          (previous && l.x - previous.x - previous.width > l.height * 6)
        );
      })
    )
      continue;
    const value = row.slice(prefix[0].length).trim();
    if (field === 'batch') {
      if (batchOK(value) && !value.includes(' ') && /\d/.test(value) && value.length >= 2)
        out.batch = value;
    } else {
      const date = parseDate(value);
      if (date && (!date.hasDay || /^\d{4}-/.test(value) || Number(value.split('/')[0]) > 12))
        out.expiry = date.label;
    }
  }
  return out;
}
