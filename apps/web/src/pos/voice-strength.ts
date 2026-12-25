/** Offline transcription and catalogue labels. No dose calculations or inferred unit conversions. */
type StrengthProduct = {
  brandName: string;
  genericName: string;
  strengthValue: string;
  strengthUnit: string;
  dosageForm?: string;
};
const small =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const tens = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const words = [...small, ...tens, 'hundred', 'thousand', 'point', 'and'].join('|');
const aloud = (n: number): string => {
  if (n < 20) return small[n] ?? '';
  const [step, word] = n < 100 ? [10, ''] : n < 1000 ? [100, 'hundred'] : [1000, 'thousand'];
  const first = Math.floor(n / step);
  const start = step === 10 ? (tens[first - 2] ?? '') : aloud(first) + ' ' + word;
  return n % step ? start + ' ' + aloud(n % step) : start;
};
/** The words of a text as they are said: "6.25 mg" is "six point two five milligrams". */
export const asSpoken = (text: string) =>
  text
    .toLowerCase()
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, '')
    .replace(/(?<=\d)\s*mg(?![a-z])/g, ' milligrams')
    .replace(/(?<=\d)\s*mcg(?![a-z])/g, ' micrograms')
    .replace(/(?<=\d)\s*ml(?![a-z])/g, ' millilitres')
    .replace(/(?<=\d)\s*g(?![a-z])/g, ' grams')
    .replace(/%/g, ' percent ')
    .replace(/\/(?=\d)/g, ' per ')
    .replace(/(\d+)(?:\.(\d+))?/g, (_, whole: string, part?: string) => {
      const digits = (n: string) => Array.from(n, (d) => small[Number(d)]).join(' ');
      const start = whole.length > 5 ? digits(whole) : aloud(Number(whole));
      return ` ${start}${part ? ' point ' + digits(part) : ''} `;
    })
    .replace(/\s+/g, ' ')
    .trim();
const spoken = new RegExp('\\b(?:' + words + ')(?:[ -]+(?:' + words + '))*\\b', 'gi');
function numeric(phrase: string) {
  // Do not swallow "and" between separate medicines or measurements.
  const value = phrase.toLowerCase().split(/[ -]+/);
  const prefix = value[0] === 'and' ? value.shift() + ' ' : '';
  const suffix = value.at(-1) === 'and' ? ' ' + value.pop() : '';
  if (!value.length) return phrase;
  let n = 0,
    thousands = 0,
    prev = '',
    decimal: string | undefined;
  for (const word of value) {
    const digit = small.indexOf(word),
      ten = tens.indexOf(word);
    if (decimal !== undefined) {
      if (digit < 0 || digit > 9) return phrase;
      decimal += String(digit);
    } else if (word === 'point') decimal = '';
    else if (word === 'and') {
      if (!['hundred', 'thousand'].includes(prev)) return phrase;
    } else if (word === 'hundred') {
      if (n < 1 || n > 9) return phrase;
      n *= 100;
    } else if (word === 'thousand') {
      if (!n || thousands) return phrase;
      thousands = n * 1000;
      n = 0;
    } else {
      if (
        prev &&
        !['hundred', 'thousand', 'and'].includes(prev) &&
        !(tens.includes(prev) && digit > 0 && digit < 10)
      )
        return phrase;
      n += digit >= 0 ? digit : (ten + 2) * 10;
    }
    prev = word;
  }
  if (decimal === '') return phrase;
  return prefix + String(n + thousands) + (decimal ? '.' + decimal : '') + suffix;
}

const number = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
const measure = String.raw`(?:mcg|mg|g|kg|ml|l|iu|mmol|meq|units?)\b|%(?:\s*(?:w\/w|w\/v|v\/v))?`;
const portion = new RegExp(
  String.raw`(?<![\d.])(${number})\s*(${measure})\s*(?:\/\s*(${number})?\s*(ml|l|g|kg|dose|actuation|hour|hr)\b)?`,
  'gi',
);
const sharedUnit = new RegExp(
  String.raw`(\d+(?:\.\d+)?)\s*([/+])\s*(${number})\s*(mg|mcg|g|iu|%)`,
  'gi',
);
function normalize(text: string) {
  return (
    text
      .replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
      .replace(
        /\b(?:zero|one|two|three|four|five|six|seven|eight|nine)\s+point\s+\d+\b/gi,
        (s) => small.indexOf(s.split(/\s/)[0]?.toLowerCase() ?? '') + '.' + s.split(/\s/).at(-1),
      )
      .replace(spoken, numeric)
      .replace(/(\d+)\s+point\s+(\d+)/gi, '$1.$2')
      .replace(/(\d)\s*-\s*(?=(?:mg|ml|milligram|millilit|microgram|mcg|percent))/gi, '$1 ')
      .replace(/(?<![a-z])(?:milligrams?|mgs?|m g)\b/gi, 'mg')
      .replace(/(?<![a-z])(?:micrograms?|µg|μg|mcgs?|ug)\b/gi, 'mcg')
      .replace(/(?<![a-z])(?:kilograms?|kgs?)\b/gi, 'kg')
      .replace(/(?<![a-z])(?:grams?|gms?)\b/gi, 'g')
      .replace(/(?<![a-z])(?:millilit(?:er|re)s?|mls?|m l|mils?)\b/gi, 'ml')
      .replace(/(?<![a-z])lit(?:er|re)s?\b/gi, 'l')
      .replace(/(?<![a-z])(?:international units?|i\.?\s*u\.?)\b/gi, 'iu')
      .replace(/(?<![a-z])per\s*cent\b/gi, '%')
      .replace(
        /\b(weight|volume)\s*(?:by|for|over|\/)\s*(weight|volume)\b/gi,
        (_, a: string, b: string) => a[0] + '/' + b[0],
      )
      .replace(/\b([wv])\s*(?:by|over|\/)\s*([wv])\b/gi, '$1/$2')
      // "457 mg per 5 mg" is a misheard "5 ml". A label such as "40mg/5mg" is two medicines.
      .replace(/(mg\s+per\s+\d+(?:\.\d+)?\s*)mg\b/gi, '$1ml')
      .replace(/\b(?:per|slash|over)\b/gi, '/')
      // "Four hundred" and "two hundred" are often written as "for 100" and "to 100".
      .replace(/(?<![a-z])(for|to)\s+100(?=\s*(?:mg|mcg)\b)/gi, (_, w: string) =>
        /^f/i.test(w) ? '400' : '200',
      )
      .replace(
        /(\d+)\s+and\s+(?:a\s+)?(half|quarter|three\s+quarters)(?=\s*(?:mg|mcg|g|ml)\b)/gi,
        (_, n, part) => n + (/^h/i.test(part) ? '.5' : /^q/i.test(part) ? '.25' : '.75'),
      )
      // Between two strengths. In "Maalox Plus 350 ml" it belongs to the name.
      .replace(/(?<=\d\s*(?:mg|mcg|g|ml|iu|%)?\s+)plus(?=\s*\d)/gi, '+')
      .replace(sharedUnit, '$1$4 + $3$4')
  );
}
function format(n: string, u: string) {
  const canonical = u
    .toLowerCase()
    .replace(/^units$/, 'unit')
    .replace(/^hr$/, 'hour')
    .replace(/^%\s*(?=[wv])/, '% ');
  return String(Number(n)) + (canonical.startsWith('%') ? '' : ' ') + canonical;
}

export function extractStrength(text: string): {
  name: string;
  strength: string;
  uncertain: boolean;
} {
  const parts: string[] = [];
  const normalized = normalize(text);
  const rest = normalized.replace(
    portion,
    (_, n: string, u: string, d: string | undefined, du: string | undefined) => {
      parts.push(format(n, u) + (du ? '/' + format(d || '1', du) : ''));
      return ' ';
    },
  );
  const uncertain =
    /\d|%|\b(?:mg|mcg|ml|iu|mmol|meq|hundred|thousand|point)\b/i.test(rest) ||
    parts.some((p) => /^0(?:\s|%)|\/0\s/.test(p));
  // Leave an ordinary label untouched when no explicit measurement was heard.
  const name = parts.length
    ? rest
        // Only next to a strength, which left a gap here.
        .replace(/(?:^|\s{2}|[^a-z\s])\s*plus(?=\s|$)/gi, ' ')
        .replace(/(?:^|\s)(?:and|of|at)(?=\s|$)/gi, ' ')
        .replace(/[+,/]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : text.trim();
  return { name, strength: parts.join(' + '), uncertain };
}

/**
 * A strength from a stock label. Labels often leave out units, as in "Losartan 50mg/12.5" and
 * "Coartem 80/480": two medicines in one tablet. "30/70" on insulin is a share, not a dose.
 */
export function labelStrength(label: string) {
  return extractStrength(
    label.replace(
      /(?<![\d./])(\d+(?:\.\d+)?)\s*(?:mg)?\s*\/\s*(\d+\.\d+|\d{2,})(?![\d.]*\s*(?:m[lcg]|k?g(?![a-z])|l(?![a-z])|iu|dose|yr|[%/]|'?s(?![a-z])|x\s*\d))/gi,
      (all, a: string, b: string) => (Number(a) + Number(b) === 100 ? all : `${a} mg + ${b} mg `),
    ),
  ).strength;
}

// Compare equivalent metric labels without rounding. Never convert a pack weight,
// concentration, percentage, or international unit into a single dose.
function massKey(s: string) {
  const parts = /^(\d+)(?:\.(\d+))? (g|mg|mcg)$/.exec(s);
  if (!parts) return s;
  const decimals = parts[2] ?? '';
  const power = (parts[3] === 'g' ? 6 : parts[3] === 'mg' ? 3 : 0) - decimals.length;
  const digits = ((parts[1] ?? '') + decimals).replace(/^0+/, '');
  if (!digits) return s;
  const value = digits.replace(/0+$/, '');
  return value + 'e' + String(power + digits.length - value.length);
}
const labels = new WeakMap<StrengthProduct, string[]>();
// "Azifam 500" and "Telvas 40 10x10". Not a pack ("Caps 20", "20s"), an age ("50+") or a tablet with
// a second medicine ("Telmisartan H 80").
const bare =
  /[a-z)-]\s(?<!(?<![a-z])(?:tabs?|tablets?|caps?|capsules?|x|h|hs|hct|am|m|d|plus|no|size)[\s-]*)(\d+(?:\.\d+)?)(?![\w.,/*%+-]|\s*(?:'?s(?![a-z])|x\s*\d|[*&+%]|(?:tab|cap|pack|pck|pcs|piece|year|month|amp|vial)|(?:ml|g|gm|mg|mcg|iu|cm|mm|in|by)(?![a-z])))/i;
/** The figure on a label of tablets that names no unit and no other strength. */
function bareStrength(product: StrengthProduct) {
  const solid =
    /tablet|capsule/i.test(product.dosageForm ?? '') && !/\d\s*m?c?g/i.test(product.brandName);
  const figure = solid && bare.exec(product.brandName)?.[1];
  return figure ? figure + ' mg' : '';
}
/** Only a figure on the label fits, without a unit. A label that says "mg" goes before it. */
export const loosely = (product: StrengthProduct, strength: string) =>
  !!strength && !measured(product).length && bareStrength(product) === strength;
function measured(product: StrengthProduct) {
  let available = labels.get(product);
  if (!available) {
    const structured = extractStrength(
      (product.strengthValue ?? '') + ' ' + (product.strengthUnit ?? ''),
    ).strength;
    const brand = labelStrength(product.brandName);
    const generic = extractStrength(product.genericName ?? '').strength;
    available = [
      ...new Set([structured, brand, generic].filter(Boolean).flatMap((s) => s.split(' + '))),
    ];
    labels.set(product, available);
  }
  return available;
}
export function matchesStrength(product: StrengthProduct, strength: string): boolean {
  if (!strength) return true;
  const available = measured(product);
  if (!available.length) return bareStrength(product) === strength;
  const requested = strength.split(' + ');
  if (requested.length === 1 && available.length && !available.some((v) => v.includes('%'))) {
    const key = massKey(strength);
    const gram = [strength, ...available].some((v) => v.endsWith(' g'));
    const solid = /\b(?:tabs?|tablets?|caps?|capsules?)\b/i.test(product.brandName);
    if ((!gram || solid) && key !== strength && available.every((v) => massKey(v) === key))
      return true;
  }
  // An undifferentiated percent cannot establish an explicitly requested w/w or w/v basis.
  // Treat pack volume as an independent constraint, never as a concentration denominator.
  const isVolume = (v: string) => /^\d+(?:\.\d+)? (?:ml|l)$/.test(v);
  const isFill = (v: string) =>
    /^\d+(?:\.\d+)? g$/.test(v) && available.some((x) => x.includes('%'));
  const wanted = requested.filter((v) => !isVolume(v) && !isFill(v));
  const active = available.filter((v) => !isVolume(v) && !isFill(v));
  return (
    requested.every((v) => available.includes(v)) &&
    (!wanted.length || (wanted.length === active.length && wanted.every((v, i) => v === active[i])))
  );
}
