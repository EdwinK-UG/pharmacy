import { DOSAGE_FORMS, SEED_GENERICS } from './catalogue-seeds.js';

/**
 * The offline drug dictionary built from the NDA register of human medicines (Onboarding P1).
 *
 * It is a REFERENCE for autocomplete, never the catalogue: nothing here creates a product or any
 * stock. A person picks an entry, the form is prefilled, and they confirm or change every field
 * (the price is always theirs). Only data from the register is used: no clinical text is invented
 * (HANDOFF §4 rule 8).
 *
 * This file is pure (no I/O). `scripts/build-nda-dictionary.mjs` reads the spreadsheet and calls
 * `buildNdaDictionary`; the app loads the compact file with `decodeNdaDictionary`.
 */

/** Bump when the compact file layout changes (the app refuses a layout it does not know). */
export const NDA_DICTIONARY_FORMAT = 2;

// ---------------------------------------------------------------------------------------------
// Text cleaning
// ---------------------------------------------------------------------------------------------

/** Trims and collapses every run of whitespace (the register has tabs and newlines inside cells). */
export function cleanWhitespace(s: unknown): string {
  return fixMojibake(String(s ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Text that was UTF-8, read once as Windows-1252 and saved again ("Â€™" for an apostrophe). Only the
 * sequences the NDA files really contain are repaired; nothing else is touched.
 */
const MOJIBAKE: ReadonlyArray<readonly [string, string]> = [
  ['Â€™', '’'],
  ['Â€˜', '‘'],
  ['Â€œ', '“'],
  ['Â€\u009d', '”'],
  ['Â€“', '–'],
  ['Â€”', '—'],
  ['â€™', '’'],
  ['â€˜', '‘'],
  ['â€œ', '“'],
  ['â€“', '–'],
  ['â€”', '—'],
  ['Â\u00a0', ' '],
];

/** Removes a leading byte-order mark and repairs the known mojibake sequences. */
export function fixMojibake(text: string): string {
  let out = text.replace(/^\uFEFF/, '');
  if (!/[Ââ]/.test(out)) return out;
  for (const [bad, good] of MOJIBAKE) out = out.split(bad).join(good);
  return out;
}

/** "INDIA | " -> "India"; "IRELAND | INDIA" -> "Ireland / India": the register ends each country with a pipe. */
export function cleanCountry(s: unknown): string | null {
  const parts = cleanWhitespace(s)
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean)
    .map(smartCase);
  return parts.length > 0 ? parts.join(' / ') : null;
}

/**
 * ALL-CAPS register text to readable case. A word that holds a digit, or is a short acronym of
 * up to three letters (SR, XL, HCL, DT, IV), keeps its capitals; "ORS", "PCM" style words and
 * company suffixes are handled by the same rule.
 */
export function smartCase(s: string): string {
  const text = cleanWhitespace(s);
  if (text !== text.toUpperCase()) return text; // mixed case already: someone typed it on purpose
  return text.replace(/[A-Za-z][A-Za-z'’-]*/g, (word) => {
    if (word.length <= 3 && !/^(and|of|the|for|with|in|on|a)$/i.test(word)) {
      return word.toUpperCase();
    }
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  });
}

// ---------------------------------------------------------------------------------------------
// Pack size
// ---------------------------------------------------------------------------------------------

/** One unit level of a pack, smallest first. `baseQty` counts the smallest sellable unit. */
export interface NdaPackLevel {
  /** "tablet", "strip", "box", "bottle" ... (a plain word, the user can rename it). */
  name: string;
  baseQty: number;
}

export interface NdaPack {
  /** Whole-number base units in the largest level (what one pack holds). */
  totalBase: number;
  /** The smallest sellable unit: "tablet", "capsule", "bottle", "vial", "tube" ... */
  baseUnit: string;
  /** A liquid or cream container's content, e.g. "100 ml" or "15 g"; null for counted units. */
  content: string | null;
  /** Smallest first; the first level always has baseQty 1. */
  levels: NdaPackLevel[];
}

/** Units counted one by one: the pack holds N of them. */
const COUNTED_UNITS: ReadonlyMap<string, string> = new Map([
  ['TABLET', 'tablet'],
  ['CAPSULE', 'capsule'],
  ['SUPPOSITORY', 'suppository'],
  ['PESSARY', 'pessary'],
  ['LOZENGE', 'lozenge'],
  ['SACHET', 'sachet'],
  ['VIAL', 'vial'],
  ['AMPOULE', 'ampoule'],
  ['IMPLANT', 'implant'],
  ['CARTRIDGE', 'cartridge'],
  ['SYRINGE', 'syringe'],
  ['PEN', 'pen'],
  ['DOSE', 'dose'],
  ['PATCH', 'patch'],
]);

/** Volume/weight units: the number is the size of ONE container (a bottle of 100 ml). */
const MEASURE_UNITS: ReadonlyMap<string, string> = new Map([
  ['ML', 'ml'],
  ['MLS', 'ml'],
  ['G', 'g'],
  ['GM', 'g'],
  ['GMS', 'g'],
  ['GRAM', 'g'],
  ['GRAMS', 'g'],
  ['MG', 'mg'],
  ['L', 'l'],
  ['LTR', 'l'],
  ['LITRE', 'l'],
  ['MU', 'MU'],
  ['IU', 'IU'],
]);

/** Containers that read better as the middle level of a counted pack. */
const CONTAINER_LEVEL_NAMES: ReadonlyMap<string, string> = new Map([
  // The register says BLISTER; at the counter it is a strip (Ed, 2026-12-13).
  ['BLISTER', 'strip'],
  ['STRIP', 'strip'],
  ['BOTTLE', 'bottle'],
  ['CONTAINER', 'container'],
  ['JAR', 'jar'],
  ['TIN', 'tin'],
  ['CARTON', 'carton'],
  ['PACK', 'pack'],
]);

/** Looks a container up by any word of its text, last word first ("PRE- FILLED SYRINGE"). */
function lookupContainer(map: ReadonlyMap<string, string>, text: string): string | null {
  const words = text.split(' ').filter(Boolean);
  for (let i = words.length - 1; i >= 0; i -= 1) {
    const hit = map.get(words[i] ?? '');
    if (hit) return hit;
  }
  return null;
}

const MEASURE_CONTAINERS: ReadonlyMap<string, string> = new Map([
  ['BOTTLE', 'bottle'],
  ['TUBE', 'tube'],
  ['VIAL', 'vial'],
  ['AMPOULE', 'ampoule'],
  ['SACHET', 'sachet'],
  ['CARTRIDGE', 'cartridge'],
  ['CANNISTER', 'canister'],
  ['CANISTER', 'canister'],
  ['CONTAINER', 'container'],
  ['BAG', 'bag'],
  ['JERRYCAN', 'jerrycan'],
  ['SYRINGE', 'syringe'],
  ['PEN', 'pen'],
  ['IMPLANT', 'implant'],
]);

function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3)));
}

function wholeProduct(nums: readonly number[]): number | null {
  let p = 1;
  for (const n of nums) {
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) return null;
    p *= n;
    if (!Number.isSafeInteger(p)) return null;
  }
  return p;
}

/**
 * Parses ONE pack of the register's text, e.g. "1.0X10.0X12.0 TABLET BLISTER".
 *
 * Reading of the numbers (checked against the register: Exforge 5/160 is "1X2X14" = 28 tablets
 * as 2 blisters of 14, atorvastatin "1X3X10" = 3 blisters of 10): the LAST number is the content
 * of the innermost unit (tablets in a blister, ml in a bottle), the numbers before it count the
 * units (blisters, bottles), and a leading 1 is the outer carton. So `1x10x12 tablet blister`
 * holds 120 tablets: 10 blisters of 12. Whatever the reading, the TOTAL is the same; only the
 * inner level's size depends on it, which is why the screens show it as a suggestion to confirm.
 *
 * Returns null for text it cannot read (the entry is still kept, without that pack).
 */
export function parsePackSize(text: string): NdaPack | null {
  const raw = cleanWhitespace(text).replace(ROMAN_PREFIX, '');
  const m = /^(\d+(?:\.\d+)?(?:\s*[Xx*]\s*\d+(?:\.\d+)?)*)\s*(.*)$/.exec(raw);
  if (!m?.[1]) return null;
  const nums = m[1].split(/[Xx*]/).map((s) => Number(s.trim()));
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return null;
  const tail = cleanWhitespace(m[2])
    .toUpperCase()
    .replace(/\(.*$/, '')
    .replace(/[.,;:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!tail) return null;
  const words = tail.split(' ').filter(Boolean);
  const unitWord = words[0] ?? '';
  const containerWord = words.slice(1).join(' ');
  const size = nums[nums.length - 1] ?? 0;
  const counts = nums.slice(0, -1);

  // "120 METERED DOSE CANNISTER": an inhaler is sold whole; the doses are its content.
  const metered = unitWord === 'METERED' && words[1] === 'DOSE';
  const measure = metered ? 'doses' : MEASURE_UNITS.get(unitWord);
  if (measure) {
    // A bottle of 100 ml: the container is what is sold. "10 x 2 ml ampoule" is a box of 10.
    const container =
      lookupContainer(MEASURE_CONTAINERS, metered ? words.slice(2).join(' ') : containerWord) ??
      'piece';
    const perPack = wholeProduct(counts.length > 0 ? counts : [1]);
    if (perPack === null) return null;
    const content = `${formatNumber(size)} ${measure}`;
    const levels: NdaPackLevel[] = [{ name: container, baseQty: 1 }];
    if (perPack > 1) levels.push({ name: 'box', baseQty: perPack });
    return { totalBase: perPack, baseUnit: container, content, levels };
  }

  const counted = COUNTED_UNITS.get(unitWord);
  if (!counted) return null;
  const containerName = lookupContainer(CONTAINER_LEVEL_NAMES, containerWord);
  const perUnit = wholeProduct([size]);
  if (perUnit === null) return null;

  const levels: NdaPackLevel[] = [{ name: counted, baseQty: 1 }];
  if (counts.length === 0) {
    // "100 TABLET CONTAINER": one container of 100.
    if (perUnit > 1) levels.push({ name: containerName ?? 'pack', baseQty: perUnit });
    return { totalBase: perUnit, baseUnit: counted, content: null, levels };
  }
  // The last count is how many inner units (blisters) there are; anything before it is cartons.
  const inner = counts[counts.length - 1] ?? 1;
  const outer = wholeProduct(counts.slice(0, -1)) ?? 1;
  if (!Number.isInteger(inner) || inner <= 0) return null;
  const total = perUnit * inner * outer;
  if (!Number.isSafeInteger(total)) return null;
  if (inner > 1 && perUnit > 1) {
    levels.push({ name: containerName ?? 'strip', baseQty: perUnit });
    levels.push({ name: 'box', baseQty: perUnit * inner });
    if (outer > 1) levels.push({ name: 'carton', baseQty: total });
  } else if (perUnit > 1 && inner === 1) {
    levels.push({ name: containerName ?? 'pack', baseQty: perUnit * outer });
  } else if (total > 1) {
    levels.push({ name: 'box', baseQty: total });
  }
  return { totalBase: total, baseUnit: counted, content: null, levels: dedupeLevels(levels) };
}

function dedupeLevels(levels: NdaPackLevel[]): NdaPackLevel[] {
  const out: NdaPackLevel[] = [];
  for (const l of levels) {
    const prev = out[out.length - 1];
    if (prev && prev.baseQty === l.baseQty) continue;
    out.push(l);
  }
  return out;
}

/** "I.", "II." or "IV." before a pack: the register numbers alternative packs. */
const ROMAN_PREFIX = /^\s*(?:IV|V|I{1,3})\.?\s*(?=\d)/i;
const STARTS_A_PACK = /^\s*(?:(?:IV|V|I{1,3})\.?\s*)?\d/i;

/**
 * Splits the register's pack cell into one text per pack. Packs are separated by commas, "&" or a
 * new line that starts with a number (optionally "I." / "II."); a new line that does not (the cell
 * wrapped "AMBER PET" and "BOTTLE") continues the pack before it.
 */
export function splitPackText(text: unknown): string[] {
  const lines = fixMojibake(String(text ?? '')).split(/\r?\n/);
  const packs: string[] = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    const last = packs.length - 1;
    if (last >= 0 && !STARTS_A_PACK.test(line)) packs[last] = `${packs[last] ?? ''} ${line}`;
    else packs.push(line);
  }
  return packs
    .flatMap((p) => p.split(/\s*(?:,\s*&|[,&])\s*(?=(?:(?:IV|V|I{1,3})\.?\s*)?\d)/i))
    .map((p) => cleanWhitespace(p))
    .filter((p) => p.length > 0);
}

/**
 * Splits the register's pack text into packs and parses each ("1X100 ML BOTTLE,1X200 ML BOTTLE"
 * is two). Packs it cannot read are dropped; repeats are kept once.
 */
export function parsePackSizes(text: unknown): NdaPack[] {
  const out: NdaPack[] = [];
  const seen = new Set<string>();
  for (const part of splitPackText(text)) {
    const pack = parsePackSize(part);
    if (!pack) continue;
    const key = `${pack.baseUnit}|${pack.content ?? ''}|${pack.levels.map((l) => `${l.name}:${String(l.baseQty)}`).join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pack);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Dosage form
// ---------------------------------------------------------------------------------------------

/**
 * Maps the register's dosage form ("ORAL SOLID ORDINARY FILM-COATED TABLETS") to one of the app's
 * forms (`DOSAGE_FORMS` codes), or null when none fits (the screen then keeps what the user has).
 */
export function mapDosageForm(raw: unknown): string | null {
  const f = cleanWhitespace(raw).toUpperCase();
  if (!f) return null;
  const has = (re: RegExp) => re.test(f);
  if (has(/INHAL/)) return 'inhaler';
  if (has(/TRANSDERMAL|PATCH/)) return 'patch';
  if (has(/SUPPOSITOR|PESSAR/)) return 'suppository';
  if (has(/PARENTERAL/)) {
    return has(/INFUSION (BAGS|BOTTLE)|INFUSION VIALS\/BOTTLES|BAGS/) ? 'solution' : 'injection';
  }
  if (has(/LOZENGE|TABLET/)) return 'tablet';
  if (has(/CAPSULE/)) return 'capsule';
  if (has(/OINTMENT/)) return 'ointment';
  if (has(/CREAM|LOTION|EMULSION(?! GEL)/)) return 'cream';
  if (has(/GEL/)) return 'gel';
  if (has(/DRY SUSPENSION|SUSPENSION/)) return 'suspension';
  if (has(/SYRUP/)) return 'syrup';
  if (has(/DROPS/)) return 'drops';
  if (has(/POWDER|SACHET|GRANULE/)) return 'sachet';
  if (has(/SPRAY|LIQUID|SOLUTION|SOL/)) return 'solution';
  return null;
}

// ---------------------------------------------------------------------------------------------
// Generic name
// ---------------------------------------------------------------------------------------------

const SALT_WORDS = new Set([
  'hydrochloride',
  'hcl',
  'hydrochlorid',
  'sodium',
  'potassium',
  'calcium',
  'magnesium',
  'sulphate',
  'sulfate',
  'maleate',
  'besilate',
  'besylate',
  'tartrate',
  'citrate',
  'phosphate',
  'acetate',
  'fumarate',
  'succinate',
  'mesylate',
  'trihydrate',
  'dihydrate',
  'monohydrate',
  'sesquihydrate',
  'anhydrous',
  'bromide',
  'nitrate',
  'dipropionate',
  'valerate',
  'sr',
  'xr',
  'er',
  'cr',
  'sodium',
  'salt',
  'ip',
  'bp',
  'usp',
]);

function componentKey(part: string): string {
  return part
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !SALT_WORDS.has(w))
    .join(' ');
}

/** Normal form of a generic name for matching: salts and release codes dropped, parts sorted. */
export function genericMatchKey(name: string): string {
  return name.split('+').map(componentKey).filter(Boolean).sort().join('+');
}

export interface GenericRef {
  id: string;
  innName: string;
}

/** A matcher from the register's generic text to an existing generic id (null when unsure). */
export function makeGenericMatcher(
  generics: readonly GenericRef[] = SEED_GENERICS,
): (name: string) => string | null {
  const byKey = new Map<string, string | null>();
  for (const g of generics) {
    const key = genericMatchKey(g.innName.replace(/\(.*?\)/g, ''));
    if (!key) continue;
    // Two generics with one key would be a guess: leave both unmatched.
    byKey.set(key, byKey.has(key) ? null : g.id);
  }
  return (name) => byKey.get(genericMatchKey(name)) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Strength
// ---------------------------------------------------------------------------------------------

/**
 * Splits a register strength ("500MG", "125MG/5ML", "5MG + 500MG") into the app's value and unit
 * fields. A single amount gives a number and a unit; anything compound goes whole into the value
 * with no unit, exactly as the person would type it. "MULTI-INGREDIENT" and "N/A" give nothing.
 */
export function parseStrength(raw: unknown): { value: string | null; unit: string | null } {
  const s = cleanWhitespace(raw);
  if (!s || /^(n\/?a|multi-?\s*ingredient|-|nil)$/i.test(s)) return { value: null, unit: null };
  const single =
    /^(\d+(?:\.\d+)?)\s*(mg|g|mcg|µg|ug|iu|ml|mu|%(?:\s*w\/[wv])?|[a-z]+(?:\/\d*\s*[a-z]+)?)$/i.exec(
      s,
    );
  if (single?.[1] && single[2]) {
    return { value: single[1], unit: single[2].toLowerCase().replace(/\s+/g, '') };
  }
  return { value: s.toLowerCase().replace(/\s*\+\s*/g, ' + '), unit: null };
}

// ---------------------------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------------------------

/** Excel serial day number to `YYYY-MM-DD` (1900 date system, with Excel's leap-year quirk). */
export function excelSerialToIsoDate(serial: unknown): string | null {
  const n = typeof serial === 'number' ? serial : Number(String(serial ?? '').trim());
  if (!Number.isFinite(n) || n < 1 || n > 80_000) return null;
  const ms = Date.UTC(1899, 11, 30) + Math.floor(n) * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export type DateOrder = 'mdy' | 'dmy';

function realIso(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/**
 * A registration date in any of the forms the NDA files use: an Excel serial number (the 2024
 * spreadsheet), an ISO date, or `a/b/YYYY` text. For the slash form `order` says which of the two is
 * the month (the 2026 human and herbal registers are month first; the local traditional register is
 * day first), but a part above 12 can only be the day, so "29/08/2017" reads right in either file.
 * Returns null for anything else, or a date that does not exist.
 */
export function parseRegistrationDate(value: unknown, order: DateOrder = 'mdy'): string | null {
  if (typeof value === 'number') return excelSerialToIsoDate(value);
  const t = cleanWhitespace(value);
  if (!t) return null;
  if (/^\d{4,5}$/.test(t)) return excelSerialToIsoDate(Number(t));
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(t);
  if (iso) return realIso(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const slash = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
  if (slash) {
    const a = Number(slash[1]);
    const b = Number(slash[2]);
    const y = Number(slash[3]);
    if (a > 12) return realIso(y, b, a);
    if (b > 12) return realIso(y, a, b);
    return order === 'dmy' ? realIso(y, b, a) : realIso(y, a, b);
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The dictionary
// ---------------------------------------------------------------------------------------------

/**
 * Which NDA list an entry comes from. The human register is the medicines list; the two herbal
 * lists carry no generic name or strength (and the local traditional one a different number format).
 */
export type NdaSource = 'nda_human' | 'nda_herbal' | 'nda_local_herbal';
export const NDA_SOURCES: readonly NdaSource[] = ['nda_human', 'nda_herbal', 'nda_local_herbal'];

export const NDA_SOURCE_LABELS: Record<NdaSource, string> = {
  nda_human: 'NDA register',
  nda_herbal: 'NDA herbal register',
  nda_local_herbal: 'NDA local traditional herbal',
};

/** An NDA number as a key: spaces collapsed, upper case ("THA 1020", "HDA094"). */
export function normalizeNdaNumber(v: unknown): string {
  return cleanWhitespace(v).toUpperCase();
}

/** One register entry as the app uses it. */
export interface NdaEntry {
  /** NDA registration number, e.g. "NDA/MAL/HDP/0006". */
  nda: string;
  brand: string;
  generic: string;
  /** An existing generic (`SEED_GENERICS` id) when the name matches one, else null. */
  genericId: string | null;
  strengthValue: string | null;
  strengthUnit: string | null;
  /** The register's own strength text, for display. */
  strengthText: string;
  /** A `DOSAGE_FORMS` code, or null when the register's form has no equivalent. */
  form: string | null;
  /** The manufacturer's name (the register's "manufacturing site" up to the address). */
  manufacturer: string | null;
  licenceHolder: string | null;
  country: string | null;
  /** `YYYY-MM-DD` or null. */
  registeredOn: string | null;
  packs: NdaPack[];
  /** Which NDA list it is from. */
  source: NdaSource;
  /**
   * False when it is in an OLDER snapshot only (a registration not in the newest list of its kind).
   * Pharmacies still hold such stock, so it is kept and shown with a note, never hidden.
   */
  inCurrentRegister: boolean;
}

export interface NdaRegisterRow {
  nda: unknown;
  licenceHolder: unknown;
  brand: unknown;
  generic: unknown;
  strength: unknown;
  site: unknown;
  country: unknown;
  form: unknown;
  pack: unknown;
  registeredSerial: unknown;
  /** The list this row is from (default: the human register). */
  source?: NdaSource;
  /** True when the row is in the newest snapshot of its list (default true). */
  current?: boolean;
  /** Month or day first in a `a/b/YYYY` date (default month first). */
  dateOrder?: DateOrder;
  /** Names the file, so a repeat inside one file is told apart from the same number in two files. */
  origin?: string;
}

export interface NdaBuildReport {
  rows: number;
  entries: number;
  skipped: Array<{ row: number; reason: string }>;
  genericMatched: number;
  formMapped: number;
  formUnmapped: Record<string, number>;
  packsParsed: number;
  packsUnreadable: string[];
  noPack: number;
  /** Entries per source, and how many are not in the newest list of their kind. */
  bySource: Record<string, { entries: number; notCurrent: number }>;
  /** Rows dropped because the same number is in a newer snapshot or an earlier list. */
  superseded: number;
}

const MAX_MANUFACTURER = 70;

function cap(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`;
}

/**
 * The manufacturer's name from the register's "manufacturing site", which is the name followed
 * (often with no space) by a street address: "HOVID BHDLOT 56442, ..." and "ABACUS PARENTERAL
 * DRUGS LTD.PLOT NO. 114, ..." read "Hovid Bhd" and "Abacus Parenteral Drugs Ltd". The name ends
 * at its company word (Ltd, Limited, Bhd, Pvt, GmbH ...) when there is one, else at the first
 * comma or digit.
 */
export function manufacturerName(site: unknown): string | null {
  const text = cleanWhitespace(site);
  if (!text) return null;
  const company =
    /\b(?:LTD|LIMITED|BHD|BERHAD|PVT|GMBH|LLC|PLC|INC|CORP|CO)\b\.?|\b(?:LTD|LIMITED|BHD|BERHAD|PVT|GMBH)(?=[A-Z]{3})/i.exec(
      text,
    );
  let name: string;
  if (company && company.index + company[0].length <= 70) {
    name = text.slice(0, company.index + company[0].replace(/\.$/, '').length);
  } else {
    name = text.split(',')[0]?.split(/\d/)[0] ?? '';
  }
  name = name.replace(/[\s,.-]+$/, '').trim();
  return name ? cap(smartCase(name), MAX_MANUFACTURER) : null;
}

/**
 * Turns register rows into entries. Pure and deterministic: the same rows always give the same
 * entries in the same order (sorted by NDA number), so a rebuild with an unchanged register
 * changes nothing. `report` says what was skipped or could not be mapped.
 *
 * Rows are a UNION keyed by NDA number, in the order given: the FIRST row for a number wins, so
 * pass the newest snapshot first and an older one only fills in numbers the newer one lacks.
 * The same number twice inside ONE file is a mistake in the file and is skipped and reported.
 */
export function buildNdaEntries(
  rows: readonly NdaRegisterRow[],
  generics: readonly GenericRef[] = SEED_GENERICS,
): { entries: NdaEntry[]; report: NdaBuildReport } {
  const matchGeneric = makeGenericMatcher(generics);
  const report: NdaBuildReport = {
    rows: rows.length,
    entries: 0,
    skipped: [],
    genericMatched: 0,
    formMapped: 0,
    formUnmapped: {},
    packsParsed: 0,
    packsUnreadable: [],
    noPack: 0,
    bySource: {},
    superseded: 0,
  };
  const entries: NdaEntry[] = [];
  const seen = new Map<string, string | undefined>();
  rows.forEach((r, i) => {
    const nda = normalizeNdaNumber(r.nda);
    const brand = smartCase(cleanWhitespace(r.brand));
    const generic = smartCase(cleanWhitespace(r.generic));
    if (!nda || !brand) {
      report.skipped.push({ row: i + 2, reason: 'missing NDA number or brand name' });
      return;
    }
    if (seen.has(nda)) {
      if (seen.get(nda) === r.origin) {
        report.skipped.push({ row: i + 2, reason: `duplicate NDA number ${nda}` });
      } else {
        report.superseded += 1;
      }
      return;
    }
    seen.set(nda, r.origin);

    const source = r.source ?? 'nda_human';
    const current = r.current !== false;
    const genericId = generic ? matchGeneric(generic) : null;
    if (genericId) report.genericMatched += 1;

    const rawForm = cleanWhitespace(r.form);
    const form = mapDosageForm(rawForm);
    if (form) report.formMapped += 1;
    else
      report.formUnmapped[rawForm || '(blank)'] =
        (report.formUnmapped[rawForm || '(blank)'] ?? 0) + 1;

    const packs = parsePackSizes(r.pack);
    report.packsParsed += packs.length;
    if (packs.length === 0) report.noPack += 1;
    for (const part of splitPackText(r.pack)) {
      if (!parsePackSize(part)) report.packsUnreadable.push(part);
    }

    const strengthText = cleanWhitespace(r.strength);
    const { value, unit } = parseStrength(strengthText);
    entries.push({
      nda,
      brand,
      generic,
      genericId,
      strengthValue: value,
      strengthUnit: unit,
      strengthText: /^(n\/?a|multi-?\s*ingredient)$/i.test(strengthText) ? '' : strengthText,
      form,
      manufacturer: manufacturerName(r.site),
      licenceHolder: cleanWhitespace(r.licenceHolder)
        ? smartCase(cleanWhitespace(r.licenceHolder))
        : null,
      country: cleanCountry(r.country),
      registeredOn: parseRegistrationDate(r.registeredSerial, r.dateOrder ?? 'mdy'),
      packs,
      source,
      inCurrentRegister: current,
    });
    const per = (report.bySource[source] ??= { entries: 0, notCurrent: 0 });
    per.entries += 1;
    if (!current) per.notCurrent += 1;
  });
  entries.sort((a, b) => (a.nda < b.nda ? -1 : a.nda > b.nda ? 1 : 0));
  report.entries = entries.length;
  return { entries, report };
}

// ---------------------------------------------------------------------------------------------
// Compact file
// ---------------------------------------------------------------------------------------------

/**
 * The file the app bundles. One tuple per entry (no repeated keys) and shared string tables for
 * the values that repeat (manufacturers, countries, licence holders, generics, forms), so a
 * register of about 4,000 entries stays a few hundred KB before compression.
 */
export interface NdaDictionaryFile {
  format: typeof NDA_DICTIONARY_FORMAT;
  /** Identifies the register this was built from; shown in the app ("NDA register Feb 2024"). */
  version: string;
  /** The files it was built from, newest first. */
  source: {
    files: Array<{
      file: string;
      list: NdaSource;
      registerDate: string;
      rows: number;
      current: boolean;
    }>;
  };
  strings: string[];
  /** Per entry: see `decodeNdaDictionary` for the order. */
  entries: unknown[][];
}

type Tuple = [
  nda: string,
  brand: number,
  generic: number,
  genericId: number,
  strengthValue: number,
  strengthUnit: number,
  strengthText: number,
  form: number,
  manufacturer: number,
  licenceHolder: number,
  country: number,
  registeredOn: string,
  /** Index into `NDA_SOURCES`. */
  source: number,
  /** 1 when in the newest list of its kind. */
  current: number,
  packs: Array<[totalBase: number, baseUnit: number, content: number, levels: number[]]>,
];

export function encodeNdaDictionary(
  entries: readonly NdaEntry[],
  meta: { version: string; files: NdaDictionaryFile['source']['files'] },
): NdaDictionaryFile {
  const strings: string[] = [''];
  const index = new Map<string, number>([['', 0]]);
  const s = (v: string | null): number => {
    if (v === null || v === '') return 0;
    const found = index.get(v);
    if (found !== undefined) return found;
    strings.push(v);
    index.set(v, strings.length - 1);
    return strings.length - 1;
  };
  const tuples = entries.map(
    (e): Tuple => [
      e.nda,
      s(e.brand),
      s(e.generic),
      s(e.genericId),
      s(e.strengthValue),
      s(e.strengthUnit),
      s(e.strengthText),
      s(e.form),
      s(e.manufacturer),
      s(e.licenceHolder),
      s(e.country),
      e.registeredOn ?? '',
      Math.max(0, NDA_SOURCES.indexOf(e.source)),
      e.inCurrentRegister ? 1 : 0,
      e.packs.map((p) => [
        p.totalBase,
        s(p.baseUnit),
        s(p.content),
        p.levels.flatMap((l) => [s(l.name), l.baseQty]),
      ]),
    ],
  );
  return {
    format: NDA_DICTIONARY_FORMAT,
    version: meta.version,
    source: { files: meta.files },
    strings,
    entries: tuples,
  };
}

export function decodeNdaDictionary(file: NdaDictionaryFile): NdaEntry[] {
  if (file.format !== NDA_DICTIONARY_FORMAT) {
    throw new Error(`Unknown NDA dictionary format ${String(file.format)}`);
  }
  const str = (i: number): string | null => (i === 0 ? null : (file.strings[i] ?? null));
  return (file.entries as Tuple[]).map((t) => ({
    nda: t[0],
    brand: str(t[1]) ?? '',
    generic: str(t[2]) ?? '',
    genericId: str(t[3]),
    strengthValue: str(t[4]),
    strengthUnit: str(t[5]),
    strengthText: str(t[6]) ?? '',
    form: str(t[7]),
    manufacturer: str(t[8]),
    licenceHolder: str(t[9]),
    country: str(t[10]),
    registeredOn: t[11] || null,
    source: NDA_SOURCES[t[12]] ?? 'nda_human',
    inCurrentRegister: t[13] === 1,
    packs: t[14].map(([totalBase, baseUnit, content, flat]) => {
      const levels: NdaPackLevel[] = [];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        levels.push({ name: str(flat[i] ?? 0) ?? '', baseQty: flat[i + 1] ?? 1 });
      }
      return {
        totalBase,
        baseUnit: str(baseUnit) ?? 'unit',
        content: str(content),
        levels,
      };
    }),
  }));
}

// ---------------------------------------------------------------------------------------------
// Using an entry
// ---------------------------------------------------------------------------------------------

/** The form's default unit name for a dosage form code (falls back to "unit"). */
export function defaultBaseUnitName(form: string | null): string {
  return DOSAGE_FORMS.find((f) => f.code === form)?.defaultBaseUnitName ?? 'unit';
}

/** "10 per strip, 120 per box" style summary of a pack for a drop-down. */
export function describePack(p: NdaPack): string {
  const parts = p.levels.slice(1).map((l) => `${String(l.baseQty)} per ${l.name}`);
  const lead = p.content ? `${p.baseUnit} of ${p.content}` : p.baseUnit;
  return parts.length > 0 ? `${lead}: ${parts.join(', ')}` : lead;
}

/** The name the dictionary entry would be listed under in a drop-down. */
export function ndaEntryLabel(e: NdaEntry): string {
  const strength = e.strengthText ? ` ${e.strengthText.toLowerCase()}` : '';
  return `${e.brand}${strength}`;
}

/** A short second line: generic, form and where it is made. */
export function ndaEntryDetail(e: NdaEntry): string {
  return [e.generic, e.form, e.country].filter((x): x is string => Boolean(x)).join(' · ');
}

/**
 * The id a generic taken from the dictionary gets when no existing generic matches it. It comes
 * from the matching key, so the same generic reached from two register entries is one generic.
 */
export function ndaGenericId(name: string): string {
  const slug = genericMatchKey(name)
    .replace(/\+/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return `gen-nda-${slug || 'unknown'}`;
}
