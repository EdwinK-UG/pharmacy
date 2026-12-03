/**
 * Batch and expiry from the text a photo of a pack gives (OCR lines). Pure: no model, no network.
 *
 * The rules, in the order they matter:
 *  - A date next to an MFG / MFD / Manufactured label is NEVER offered as the expiry.
 *  - A date next to an EXP / Expiry / Use before label is the expiry.
 *  - With no EXP label, two unlabelled dates: the later one is the expiry, the earlier the manufacture date.
 *    One lone unlabelled date is offered as the expiry with low confidence.
 *  - Batch: the value after B.No. / Batch / Lot / BN. When that field is blank and the number is on
 *    the date row, the unlabelled code on that row is offered, with lower confidence.
 *  - Everything is a suggestion with a confidence. The caller shows it; the clerk accepts or fixes it.
 */

export interface OcrLine {
  text: string;
  /** 0..1 */
  confidence: number;
  /** Top-left corner and size in image pixels (any consistent unit). */
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SuggestionSource = 'labelled' | 'unlabelled' | 'code_text';

export interface BatchSuggestion {
  value: string;
  /** 0..1 */
  confidence: number;
  source: SuggestionSource;
  /** The text it was read from. */
  raw: string;
}

export interface DateSuggestion {
  /** YYYY-MM-DD; a month-only date is the last day of that month. */
  iso: string;
  /** YYYY-MM */
  month: string;
  /** True when the pack shows a day (DD/MM/YYYY), false for a month-only date. */
  hasDay: boolean;
  /** What the count / receive field takes: DD/MM/YYYY when the day is printed, else MM/YYYY. */
  label: string;
  confidence: number;
  source: SuggestionSource;
  raw: string;
}

export interface PackExtraction {
  /** Best first. */
  batch: BatchSuggestion[];
  expiry: DateSuggestion[];
  /** Manufacture dates, kept so they are never confused with the expiry. */
  mfg: DateSuggestion[];
}

// ---- text helpers ---------------------------------------------------------------------------

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** Letters an OCR reads for a digit, applied only inside tokens that look like dates. */
const DIGIT_FIX: Record<string, string> = {
  O: '0',
  Q: '0',
  D: '0',
  I: '1',
  L: '1',
  '|': '1',
  Z: '2',
  S: '5',
  G: '6',
  B: '8',
};

function lastDay(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 2-digit years: 00..69 are 2000s (shelf lives never reach the 1970s). */
function fullYear(y: string): number {
  if (y.length === 4) return Number(y);
  return 2000 + Number(y);
}

const MIN_YEAR = 2015;
/** Stock that expired up to two years ago can still be on a shelf being counted. */
// Kampala is UTC+3 all year: the year turns there, not on the device's clock.
const plausibleStockYear = (): number => new Date(Date.now() + 3 * 3_600_000).getUTCFullYear() - 2;
const MAX_YEAR = 2045;

function makeDate(
  year: number,
  month: number,
  day: number | null,
  source: SuggestionSource,
  raw: string,
  confidence: number,
): DateSuggestion | null {
  if (month < 1 || month > 12 || year < MIN_YEAR || year > MAX_YEAR) return null;
  const last = lastDay(year, month);
  if (day !== null && (day < 1 || day > last)) return null;
  const d = day ?? last;
  const mm = pad2(month);
  return {
    iso: `${String(year)}-${mm}-${pad2(d)}`,
    month: `${String(year)}-${mm}`,
    hasDay: day !== null,
    label: day !== null ? `${pad2(day)}/${mm}/${String(year)}` : `${mm}/${String(year)}`,
    confidence,
    source,
    raw,
  };
}

/** Makes a copy where date-looking tokens have digit-lookalike letters turned into digits. */
function repairDigits(text: string): string {
  return text
    .split(/(\s+)/)
    .map((tok) => {
      if (!/[/\-.]/.test(tok)) return tok;
      if (!/^[0-9OQDILZSGB|/\-.]+$/.test(tok)) return tok;
      if ((tok.match(/[0-9]/g) ?? []).length < 2 && !/^[0-9OQDILZSGB|]{1,2}[/\-.]/.test(tok))
        return tok;
      return tok.replace(/[OQDILZSGB|]/g, (c) => DIGIT_FIX[c] ?? c);
    })
    .join('');
}

function monthFromWord(word: string): number | null {
  const w = word.replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S').slice(0, 3);
  if (w.length < 3) return null;
  let best = -1;
  let bestDist = 2;
  let tie = false;
  MONTHS.forEach((m, i) => {
    let d = 0;
    for (let k = 0; k < 3; k++) if (m[k] !== w[k]) d++;
    if (d < bestDist) {
      bestDist = d;
      best = i;
      tie = false;
    } else if (d === bestDist && d <= 1) tie = true;
  });
  if (best < 0 || bestDist > 1 || tie) return null;
  // A 1-letter slip is only accepted for a word that is plausibly a month (3 to 9 letters).
  return best + 1;
}

/** A real month name or abbreviation (JUN, JUNE, 0CT): only 0/1/5 read for O/I/S, no other slip. */
function monthFromWordStrict(word: string): number | null {
  const w = word.replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S');
  const i = MONTHS.indexOf(w.slice(0, 3));
  return i >= 0 ? i + 1 : null;
}

interface Found {
  start: number;
  end: number;
  date: { year: number; month: number; day: number | null };
  /** 2: explicit separators, 1: a month name, 0: digits separated by a space only. */
  priority?: number;
  /** An ambiguous reading that is the LATER of two: offered, but only as a low-confidence pick. */
  weak?: boolean;
}

/**
 * "JUN 27 30" reads two ways: A = 27 June 2030 (a day, then a 2-digit year) or B = June 2027 plus a
 * stray number (a pack count). Which one is offered is decided here, for BOTH date scans, so it never
 * depends on which pattern happened to match:
 *  - the number cannot be a day (above 31) or A is not a date at all (year out of range): B;
 *  - A has an impossible day (FEB 29 27): neither (nothing is offered);
 *  - otherwise the EARLIER of the two (the other would be later than printed), and only when that
 *    year is one a shelf can still hold; a long-expired date is not suggested at all.
 */
function preferReading(month: number, d1: string, d2: string): 'A' | 'B' | 'none' {
  const day = Number(d1);
  const yA = fullYear(d2);
  if (d1.length === 1) return 'A';
  if (day < 1 || day > 31) return 'B';
  if (yA < MIN_YEAR || yA > MAX_YEAR) return 'B';
  if (day > lastDay(yA, month)) return 'none';
  const yB = fullYear(d1);
  // The number cannot be a year, or would be a long-expired one: it is the day (JUN 15 27).
  if (yB < MIN_YEAR || yB > MAX_YEAR || yB < plausibleStockYear()) return 'A';
  const mm = String(month).padStart(2, '0');
  const isoA = `${String(yA)}-${mm}-${String(day).padStart(2, '0')}`;
  const isoB = `${String(yB)}-${mm}-${String(lastDay(yB, month)).padStart(2, '0')}`;
  // Never the later reading. The earlier one is offered only when it is a year a shelf can still
  // hold (stock that expired long ago is not suggested at all).
  const earlier = isoA <= isoB ? 'A' : 'B';
  const yEarlier = earlier === 'A' ? yA : yB;
  return yEarlier >= plausibleStockYear() ? earlier : 'none';
}

/** True when reading "MMM NN NN" as a day + year (A) is the LATER of the two readings. */
function dayReadingIsLater(month: number, d1: string, d2: string): boolean {
  if (d1.length !== 2) return false;
  const yA = fullYear(d2);
  const yB = fullYear(d1);
  if (yB < MIN_YEAR || yB > MAX_YEAR) return false;
  const mm = String(month).padStart(2, '0');
  const isoA = `${String(yA)}-${mm}-${d1}`;
  const isoB = `${String(yB)}-${mm}-${String(lastDay(yB, month)).padStart(2, '0')}`;
  return isoA > isoB;
}

/**
 * True on a pack where some date can only be month first (06/30/2027, JUN 30 2027): its other
 * ambiguous NN/NN/YYYY dates are then month first too, not day first.
 */
let monthFirstPack = false;
const MONTH_WORDS = new Set([
  ...MONTHS,
  'JANUARY',
  'FEBRUARY',
  'MARCH',
  'APRIL',
  'JUNE',
  'JULY',
  'AUGUST',
  'SEPT',
  'SEPTEMBER',
  'OCTOBER',
  'NOVEMBER',
  'DECEMBER',
]);
function hasMonthFirstEvidence(text: string): boolean {
  // Only a real date counts: a licence number or a strength ("JANUMET 50/1000") is not evidence.
  const t = repairDigits(noLicence(text.toUpperCase()));
  for (const m of t.matchAll(
    /(?<![0-9])(0?[1-9]|1[0-2])\s?[/\-.]\s?(1[3-9]|2\d|3[01])\s?[/\-.]\s?(\d{4}|\d{2})(?![0-9])/g,
  )) {
    const y = fullYear(m[3] ?? '');
    if (y >= MIN_YEAR && y <= MAX_YEAR) return true;
  }
  for (const m of t.matchAll(
    /(?<![A-Z0-9])([A-Z]{3,9})[\s\-./,']{0,3}(\d{1,2})([,\s\-./']{1,4})(\d{4}|\d{2})(?![0-9])/g,
  )) {
    const y = fullYear(m[4] ?? '');
    const month = monthFromWordStrict(m[1] ?? '');
    if (month !== null && MONTH_WORDS.has(m[1] ?? '') && y >= MIN_YEAR && y <= MAX_YEAR) {
      if (Number(m[2]) >= 1 && Number(m[2]) <= lastDay(y, month)) {
        // A 2-digit year is evidence only with punctuation after the day (MAR. 13, 24); "MAY 10 30
        // TABS" is a pack count.
        if ((m[4] ?? '').length === 2) {
          if (!/[,.\-/']/.test(m[3] ?? '')) continue;
          if (preferReading(month, m[2] ?? '', m[4] ?? '') !== 'A') continue;
        }
        return true;
      }
    }
  }
  return false;
}

/** Every date in the text, left to right, no overlaps. */
function findDates(text: string): Found[] {
  const t = repairDigits(text);
  const found: Found[] = [];
  const add = (
    m: RegExpExecArray,
    year: number,
    month: number,
    day: number | null,
    priority = 2,
    weak = false,
  ): void => {
    if (month < 1 || month > 12 || year < MIN_YEAR || year > MAX_YEAR) return;
    if (day !== null && (day < 1 || day > lastDay(year, month))) return;
    found.push({
      start: m.index,
      end: m.index + m[0].length,
      date: { year, month, day },
      priority,
      weak,
    });
  };
  /**
   * Every match of `re`, including ones that overlap a rejected earlier match: a rejected candidate
   * ("07 06" in "K07 06/27") must not hide the real date that starts inside it.
   */
  const scan = (re: RegExp, handle: (m: RegExpExecArray) => void): void => {
    const r = new RegExp(re.source, 'g');
    for (let m = r.exec(t); m !== null; m = r.exec(t)) {
      handle(m);
      r.lastIndex = m.index + 1;
    }
  };
  // DD/MM/YYYY, DD-MM-YY (Uganda writes day first)
  scan(/(?<![0-9])(\d{1,2})\s?[/\-.]\s?(\d{1,2})\s?[/\-.]\s?(\d{4}|\d{2})(?![0-9])/, (m) => {
    const a = Number(m[1]);
    const b = Number(m[2]);
    // Ambiguous on a pack that writes month first elsewhere: month first here too.
    if (monthFirstPack && a <= 12 && b <= 12) add(m, fullYear(m[3] ?? ''), a, b);
    else add(m, fullYear(m[3] ?? ''), b, a);
  });
  // US month-first MM/DD/YYYY, only when the middle part cannot be a month (06/30/2027)
  scan(
    /(?<![0-9])(0?[1-9]|1[0-2])\s?[/\-.]\s?(1[3-9]|2\d|3[01])\s?[/\-.]\s?(\d{4})(?![0-9])/,
    (m) => add(m, Number(m[3]), Number(m[1]), Number(m[2])),
  );
  // YYYY-MM(-DD)
  scan(/(?<![0-9])(20\d{2})\s?[/\-.]\s?(\d{1,2})(?:\s?[/\-.]\s?(\d{1,2}))?(?![0-9])/, (m) =>
    add(m, Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : null),
  );
  // MM/YYYY, MM/YY, MM-YYYY, MM.YY
  // A 2-digit "year" followed by another separator and digit is the day of a longer date (06/30/2027).
  scan(
    /(?<![A-Z0-9/-])(?<![0-9]\.)(0?[1-9]|1[0-2])\s?[/\-.]\s?(\d{4}|\d{2})(?![0-9])(?!\s?[/\-.]\s?\d)/,
    (m) => add(m, fullYear(m[2] ?? ''), Number(m[1]), null),
  );
  // "MM YYYY" with only a space: the year must be four digits (a 2-digit year would swallow the
  // end of a batch number such as "K07 06")
  scan(/(?<![A-Z0-9/-])(?<![0-9]\.)(?<![0-9]\s)(0?[1-9]|1[0-2])\s(\d{4})(?![0-9/.-])/, (m) =>
    add(m, Number(m[2]), Number(m[1]), null, 0),
  );
  // MMM YYYY, MMM-YY, MMMM.YYYY, "JUN'27"
  scan(/(?<![A-Z])([A-Z01]{3,9})[\s\-./,']{0,3}(\d{4}|\d{2})(?![0-9])/, (m) => {
    const month = monthFromWord(m[1] ?? '');
    if (month === null) return;
    // "JUN 30 2027": the 2-digit number is the day of a longer date, not the year.
    const after = t.slice(m.index + m[0].length);
    if ((m[2] ?? '').length === 2 && /^[\s,.\-/]+\d{4}(?![0-9])/.test(after)) return;
    // "JUN. 30 27", "DFC 31 26", "FEB 29 27": a day then a 2-digit year: B only if it wins.
    if ((m[2] ?? '').length === 2) {
      const trailing = /^[,\s\-./']{1,4}(\d{2})(?![0-9A-Z])/.exec(after);
      if (trailing) {
        const pref = preferReading(month, m[2] ?? '', trailing[1] ?? '');
        if (pref !== 'B') return;
      }
    }
    // "15 AUC 2027": a day sits right before the month word, so a month-only reading would be a
    // later date than the one printed. The day-keeping patterns read it, or nothing is offered.
    if (/(?<![A-Z0-9])\d{1,2}(?:ST|ND|RD|TH)?[\s\-./,']{0,3}$/.test(t.slice(0, m.index))) return;
    // ... and the same when the digits are glued to the month word after a label or anything else
    // (EXPDATE15MAR2027, EXF15MAR2027): never the month end.
    if (/\d{1,2}(?:ST|ND|RD|TH)?[-./,']{0,3}$/.test(t.slice(0, m.index))) return;
    add(m, fullYear(m[2] ?? ''), month, null, 1);
  });
  // 14-MAR-2027, 15JUN2027, 15/JUN/2027: the day is kept (a month-only reading would be later).
  scan(
    /(?<![0-9A-Z])(\d{1,2})(?:ST|ND|RD|TH)?[\s\-./,']{0,3}([A-Z01]{3,9})[\s\-./,']{0,3}(\d{4}|\d{2})(?![0-9])/,
    (m) => {
      const month = monthFromWordStrict(m[2] ?? '');
      if (month !== null) add(m, fullYear(m[3] ?? ''), month, Number(m[1]));
    },
  );
  // JUN 15, 2027 and JUN 15 2027
  scan(/(?<![A-Z])([A-Z01]{3,9})[\s\-./,']{0,3}(\d{1,2})[,\s\-./']{1,4}(\d{4})(?![0-9])/, (m) => {
    const month = monthFromWordStrict(m[1] ?? '');
    if (month !== null) add(m, Number(m[3]), month, Number(m[2]));
  });
  // JUN 30 27, JUN-30-27: the 2-digit number after the month is the day, then a 2-digit year
  scan(
    /(?<![A-Z])([A-Z01]{3,9})[\s\-./,']{0,3}(\d{1,2})[,\s\-./']{1,4}(\d{2})(?![0-9A-Z])/,
    (m) => {
      const month = monthFromWordStrict(m[1] ?? '');
      if (month === null) return;
      // "JUN 27 30 TABLETS" reads two ways; the shared decision picks the one that is never later.
      if (preferReading(month, m[2] ?? '', m[3] ?? '') !== 'A') return;
      add(
        m,
        fullYear(m[3] ?? ''),
        month,
        Number(m[2]),
        2,
        dayReadingIsLater(month, m[2] ?? '', m[3] ?? ''),
      );
    },
  );
  // 2027-JUN-15
  scan(/(?<![0-9])(20\d{2})[\s\-./]([A-Z01]{3,9})[\s\-./](\d{1,2})(?![0-9])/, (m) => {
    const month = monthFromWordStrict(m[2] ?? '');
    if (month !== null) add(m, Number(m[1]), month, Number(m[3]));
  });
  // "15 06 2027" with only spaces: day, month, year
  scan(/(?<![A-Z0-9/\-.])(\d{1,2})\s(\d{1,2})\s(\d{4})(?![0-9/.-])/, (m) =>
    add(m, Number(m[3]), Number(m[2]), Number(m[1]), 0),
  );
  // Best candidate first: explicit separators beat a bare space, then the longer, then the earlier.
  found.sort(
    (a, b) =>
      (b.priority ?? 2) - (a.priority ?? 2) ||
      b.end - b.start - (a.end - a.start) ||
      a.start - b.start,
  );
  const out: Found[] = [];
  for (const f of found) {
    if (!out.some((o) => f.start < o.end && o.start < f.end)) out.push(f);
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

// ---- labels ---------------------------------------------------------------------------------

type LabelKind = 'batch' | 'expiry' | 'mfg';

const LABEL_RE = new RegExp(
  [
    // expiry first: "EXP. DATE" must win over "EXP"
    String.raw`(?<k_exp>(?<![A-Z])(?:EXPIRY\s*DATE|EXPIRATION\s*DATE|EXP(?:IRY|IRES|IRATION|IRE)?\.?\s*(?:DATE|DT)?\.?|EXPI[A-Z]{0,4}\.?|EX[FRPODE]\.?|EXD|E\.\s?D\.|D\.\s?O\.\s?E\.?|DOE|USE\s*BEFORE|USE\s*BY|BEST\s*BEFORE)(?![A-Z]))`,
    String.raw`(?<k_mfg>(?<![A-Z])(?:DATE\s*OF\s*MANUFACTURE|MANUFACTUR(?:ED|ING|E)?(?:\s*DATE)?|MANUF\.?|PKD\.?\s*(?:DATE|DT)?|PACKED(?:\s*ON)?|[A-Z]?[MNHI]F[GD40O]\.?\s*(?:[D0O]ATE|DT)?|[A-Z]?F[GD40]\.?\s*[D0O]ATE|MF\.?\s*[D0O]ATE|MF\.?|D\.\s?O\.\s?M\.?|DOM\.?|MFD\.?\s*(?:DATE|DT)?\.?|MNF\.?|M\.\s?D\.|PROD(?:UCTION)?\.?\s*DATE)(?![A-Z]))`,
    String.raw`(?<k_batch>(?<![A-Z])(?:BATCH\s*(?:NO|NUMBER|NUM|NR)?\.?|B\s?[./]\s?NO\.?|B\.?\s?NO\.?|B\.\s?N\.?|BN|L[O0]T\s*(?:NO|NUMBER|NUM)?\.?|B\s?#|L[O0]T\s?#)(?![A-Z]))`,
  ].join('|'),
  'g',
);

interface Segment {
  kind: LabelKind;
  /** Text after the label, up to the next label. */
  value: string;
  /** Offset of `value` in the line text. */
  offset: number;
}

function splitSegments(text: string): { lead: string; segments: Segment[] } {
  const ms = [...text.matchAll(LABEL_RE)];
  const segments: Segment[] = [];
  ms.forEach((m, i) => {
    const kind: LabelKind = m.groups?.['k_exp'] ? 'expiry' : m.groups?.['k_mfg'] ? 'mfg' : 'batch';
    const start = m.index + m[0].length;
    const end = ms[i + 1]?.index ?? text.length;
    segments.push({ kind, value: text.slice(start, end), offset: start });
  });
  const lead = text.slice(0, ms[0]?.index ?? text.length);
  return { lead, segments };
}

// ---- batch value ----------------------------------------------------------------------------

const NOT_A_BATCH = new Set([
  'NO',
  'DATE',
  'MFG',
  'MFD',
  'EXP',
  'BATCH',
  'LOT',
  'UGX',
  'MRP',
  'PRICE',
  'RX',
  'ONLY',
  'TABLETS',
  'TABLET',
  'CAPSULES',
  'CAPSULE',
  'STORE',
  'BELOW',
  'ABOVE',
  'NDA',
  'MAL',
  'KEEP',
  'DRY',
  'PLACE',
  'USE',
  'BEFORE',
  'BY',
  'BN',
  'LTD',
  'MADE',
  'IN',
  'INDIA',
  'KENYA',
  'UGANDA',
]);

/** A code that could be a batch: letters and digits with at least one digit, 3..20 characters. */
function batchShaped(tok: string): boolean {
  if (tok.length < 3 || tok.length > 20) return false;
  if (!/[0-9]/.test(tok)) return false;
  if (!/^[A-Z0-9][A-Z0-9\-/.]*[A-Z0-9]$/.test(tok)) return false;
  if (NOT_A_BATCH.has(tok)) return false;
  if (/^[A-Z0-9]{3}[-./]\d{2}(\d{2})?$/.test(tok) && monthFromWord(tok.slice(0, 3)) !== null)
    return false;
  if (/^\d{8,}$/.test(tok)) return false; // a barcode, not a batch
  if (/^\d+(\.\d+)?(MG|ML|G|MCG|IU|KG|L|%)$/.test(tok)) return false; // a strength
  if (/^\d+X\d+(X\d+)?$/.test(tok)) return false; // a pack size
  if (/^(?:NDA|MAL|HDP)/.test(tok) && /\//.test(tok)) return false; // a registration number
  return true;
}

function cleanBatch(tok: string): string {
  return tok.replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/g, '');
}

/** Words in a value that could be a batch, with the dates blanked out first. */
function batchWords(value: string, dates: Found[], offset: number): string[] {
  let s = value;
  for (const d of dates) {
    const a = d.start - offset;
    const b = d.end - offset;
    if (b <= 0 || a >= s.length) continue;
    s =
      s.slice(0, Math.max(0, a)) + ' '.repeat(Math.min(s.length, b) - Math.max(0, a)) + s.slice(b);
  }
  return s
    .split(/[\s:;,|]+/)
    .map(cleanBatch)
    .filter((w) => w.length > 0 && batchShaped(w));
}

// ---- extraction -----------------------------------------------------------------------------

interface Row {
  text: string;
  confidence: number;
}

const LABEL_END = String.raw`(?:L[O0]T|BATCH|B\.?\s?NO\.?|BN|[MNHI][FE][GD40O]\.?|DATE|DT\.?|EXP\.?|EXPIRY)`;
const LABEL_START = String.raw`(?:[A-Z]?[MNHI][FE][GD40O]|MFD|EXP|L[O0]T|BATCH|B\.?\s?NO\b|BN\b|MANUF)`;
const GLUED_RE = new RegExp(`(${LABEL_END})(?=${LABEL_START})`, 'g');

/** OCR often runs two labels together ("LotMFG EXP:"): put the space back. */
export function unglue(text: string): string {
  let t = text;
  for (let i = 0; i < 3; i++) {
    const next = t.replace(GLUED_RE, '$1 ');
    if (next === t) break;
    t = next;
  }
  // "EXP15MAR2027", "Mfd03/2024", "LOT123", "B.NO.K12": a label glued to what follows it.
  t = t.replace(
    /(?<![A-Z])(EXPIRY|EXPIRES|EXP|MFG|MFD|MANUF|DATE|DT|BEFORE|BATCH|L[O0]T|B\.\s?NO\.?)(?=[0-9A-Z]*[0-9])(?=[0-9]|[A-Z]\d)/g,
    '$1 ',
  );
  // "2024EXP", "MAR2024MFG": a date glued to the label after it.
  t = t.replace(/([0-9])(?=(?:EXP|MFG|MFD|L[O0]T|BATCH)(?![A-Z]))/g, '$1 ');
  return t;
}

/** Joins OCR boxes that sit on one line of the pack, left to right. */
export function rowsFromLines(lines: readonly OcrLine[]): Row[] {
  const items = lines
    .map((l) => ({ ...l, text: unglue(l.text.trim().toUpperCase().replace(/\s+/g, ' ')) }))
    .filter((l) => l.text.length > 0);
  if (items.length === 0) return [];
  const heights = items.map((l) => l.height).sort((a, b) => a - b);
  const med = heights[Math.floor(heights.length / 2)] ?? 12;
  const rows: { yc: number; items: typeof items }[] = [];
  for (const it of [...items].sort((a, b) => a.y + a.height / 2 - (b.y + b.height / 2))) {
    const yc = it.y + it.height / 2;
    const row = rows.find((r) => Math.abs(r.yc - yc) <= Math.max(med, it.height) * 0.6);
    if (row) {
      row.items.push(it);
      row.yc = (row.yc * (row.items.length - 1) + yc) / row.items.length;
    } else rows.push({ yc, items: [it] });
  }
  return rows.map((r) => {
    const sorted = r.items.sort((a, b) => a.x - b.x);
    const confidence = sorted.reduce((s, i) => s + i.confidence, 0) / sorted.length;
    return { text: sorted.map((i) => i.text).join(' '), confidence };
  });
}

interface Acc {
  batch: Map<string, BatchSuggestion>;
  expiry: Map<string, DateSuggestion>;
  mfg: Map<string, DateSuggestion>;
  /** Unlabelled dates and codes, used only when nothing is labelled. */
  looseDates: DateSuggestion[];
  looseBatch: BatchSuggestion[];
  /** Dates that may be a manufacture date (an ambiguous label layout): never offered as expiry. */
  suspect: Set<string>;
  /** A MFG label was seen with no date of its own: one lone unlabelled date could be that one. */
  mfgOpen: boolean;
  /** An EXP label was seen (with or without a value). */
  expSeen: boolean;
  /** A MFG label was seen on the pack (with or without a value). */
  mfgSeen: boolean;
  /** Every month a date was read in, labelled or not. */
  allMonths: Set<string>;
  /** A stacked EXP + MFG label column with no values after it. */
  stackedEmpty: boolean;
}

function keep<T extends { confidence: number }>(map: Map<string, T>, key: string, v: T): void {
  const old = map.get(key);
  if (!old || old.confidence < v.confidence) map.set(key, v);
}

const W_LABELLED = 1;
const W_UNLABELLED_DATE = 0.4;
const W_UNLABELLED_BATCH = 0.4;
const W_CODE_TEXT = 1;

function readCodeText(text: string, conf: number, acc: Acc): void {
  // The code printed in words under a 2D code: (01)...(17)YYMMDD(10)BATCH
  const b = /\(10\)\s?([A-Z0-9\-/.]{1,20})/.exec(text);
  const e = /\(17\)\s?(\d{6})/.exec(text);
  if (b?.[1]) {
    keep(acc.batch, b[1], {
      value: b[1],
      confidence: conf * W_CODE_TEXT,
      source: 'code_text',
      raw: b[0],
    });
  }
  if (e?.[1]) {
    const yy = Number(e[1].slice(0, 2));
    const mm = Number(e[1].slice(2, 4));
    const dd = Number(e[1].slice(4, 6));
    const d = makeDate(2000 + yy, mm, dd === 0 ? null : dd, 'code_text', e[0], conf * W_CODE_TEXT);
    if (d) keep(acc.expiry, d.iso, d);
  }
}

/** "Mfg. Lic. No. 123/45/2019" is a licence number, not a batch: blank it out (same length). */
function noLicence(text: string): string {
  return text.replace(
    /\b(?:MFG\.?\s*)?(?:LIC(?:ENCE|ENSE)?|M\.\s?L\.)\.?\s*(?:NO\.?|NUMBER)?\s*[:.]?\s*[A-Z0-9][A-Z0-9/.-]*/g,
    (m) => ' '.repeat(m.length),
  );
}

function readText(rawText: string, conf: number, acc: Acc): void {
  // A licence number ("Mfg. Lic. No.: 1/12/2019") is neither a date nor a label: blank it first.
  const text = noLicence(rawText);
  readCodeText(text, conf, acc);
  const dates = findDates(text);
  for (const f of dates)
    acc.allMonths.add(`${String(f.date.year)}-${String(f.date.month).padStart(2, '0')}`);
  const { lead, segments } = splitSegments(text);
  const asSuggestion = (
    f: Found,
    source: SuggestionSource,
    weight: number,
  ): DateSuggestion | null =>
    makeDate(
      f.date.year,
      f.date.month,
      f.date.day,
      source,
      text.slice(f.start, f.end).trim(),
      conf * weight * (f.weak ? 0.4 : 1),
    );

  // Values after labels. A label with nothing after it takes the next values on the line, in order
  // ("MFG DATE  EXP DATE  03/2024  03/2027": the first date is the MFG, the second the EXP).
  const pending: LabelKind[] = [];
  const usedDates = new Set<Found>();
  const usedWords = new Set<string>();
  const putBatch = (w: string): void => {
    usedWords.add(w);
    keep(acc.batch, w, { value: w, confidence: conf * W_LABELLED, source: 'labelled', raw: w });
  };
  const putDate = (kind: 'expiry' | 'mfg', f: Found): void => {
    usedDates.add(f);
    const d = asSuggestion(f, 'labelled', W_LABELLED);
    if (d) keep(kind === 'expiry' ? acc.expiry : acc.mfg, d.iso, d);
  };
  for (const seg of segments) {
    if (seg.kind === 'expiry') acc.expSeen = true;
    if (seg.kind === 'mfg') acc.mfgSeen = true;
    pending.push(seg.kind);
    const segDates = dates.filter(
      (d) => d.start >= seg.offset && d.end <= seg.offset + seg.value.length,
    );
    const words = batchWords(noLicence(seg.value), segDates, seg.offset);
    if (segDates.length === 0 && words.length === 0) continue; // still waiting for its value
    const labels = pending.splice(0);
    const needDates = labels.filter((k) => k !== 'batch').length;
    if (segDates.length >= needDates) {
      // A header row of labels over a row of values: the values follow the labels in order.
      let di = 0;
      let wi = 0;
      for (const kind of labels) {
        if (kind === 'batch') {
          const w = words[wi++];
          if (w) putBatch(w);
        } else {
          const f = segDates[di++];
          if (f) putDate(kind, f);
        }
      }
    } else {
      // Fewer values than labels (a box the camera missed). The label right before the values keeps
      // its own; the earlier, empty labels get nothing. If an expiry label shares the row with a
      // manufacture label the date could be either: it is neither.
      const own = labels[labels.length - 1] ?? seg.kind;
      if (labels.slice(0, -1).includes('mfg')) acc.mfgOpen = true;
      if (own === 'mfg' && !segDates[0]) acc.mfgOpen = true;
      const f = segDates[0];
      if (own === 'batch') {
        const w = words[0];
        if (w) putBatch(w);
      } else if (f) {
        const mfgAmongLabels = labels.includes('mfg');
        if (own === 'expiry' && mfgAmongLabels) {
          usedDates.add(f);
          const d = asSuggestion(f, 'labelled', W_LABELLED);
          if (d) acc.suspect.add(d.iso);
        } else putDate(own, f);
      }
    }
  }

  if (pending.includes('mfg')) acc.mfgOpen = true;

  // Unlabelled dates and codes on this line.
  for (const f of dates) {
    if (usedDates.has(f)) continue;
    const s = asSuggestion(f, 'unlabelled', W_UNLABELLED_DATE);
    if (s) acc.looseDates.push(s);
  }
  if (dates.length > 0 || segments.length > 0) {
    const looseWordsFrom = noLicence(segments.length > 0 ? text : lead);
    for (const w of batchWords(looseWordsFrom, dates, 0)) {
      if (usedWords.has(w)) continue;
      if (segments.some((s) => s.kind === 'batch') && !usedWords.size) {
        // A blank batch field with the number on the date row: offered with lower confidence.
        acc.looseBatch.push({
          value: w,
          confidence: conf * W_UNLABELLED_BATCH,
          source: 'unlabelled',
          raw: w,
        });
      } else if (dates.length > 0) {
        acc.looseBatch.push({
          value: w,
          confidence: conf * W_UNLABELLED_BATCH,
          source: 'unlabelled',
          raw: w,
        });
      }
    }
  }
}

function ranked<T extends { confidence: number }>(items: Iterable<T>): T[] {
  return [...items].sort((a, b) => b.confidence - a.confidence);
}

/** Batch and expiry candidates from OCR lines. Never throws. */
export function extractPackFields(lines: readonly OcrLine[]): PackExtraction {
  monthFirstPack = lines.some((l) => hasMonthFirstEvidence(unglue(l.text.toUpperCase())));
  try {
    return extractWithContext(lines);
  } finally {
    monthFirstPack = false;
  }
}

/** A box that is only a year (27, 2027, ", 27"), nothing glued to it and no date continuing it. */
const BARE_YEAR = /^\s*[,./'-]?\s*(?:\d{2}|\d{4})(?![0-9A-Z]|\s?[/.-]\s?\d)/;

/**
 * A date the camera split in two boxes ("EXP: JUN 30" + "27", or "2027") is put back together first,
 * so neither half is ever read on its own. Deliberately narrow: the box must be the NEAREST one that
 * starts after the left box ends, close to it, and be nothing but a year. A full date, a code, or a
 * box beyond another label is never merged (that would let a MFG date slide into an EXP reading).
 */
/** Marks a box whose "MMM NN" tail was dropped: it is not a label-only row waiting for a value. */
const STRIPPED = '\u0001';

function mergeSplitDates(lines: readonly OcrLine[]): OcrLine[] {
  const out: OcrLine[] = [];
  const used = new Set<OcrLine>();
  for (const l of lines) {
    if (used.has(l)) continue;
    const text = l.text.trim().toUpperCase();
    const endsMonthDay = /[A-Z]{3,9}[\s\-./,']{0,3}\d{1,2}[\s\-./,']*$/.test(text);
    let o: OcrLine | undefined;
    let forceStrip = false;
    if (endsMonthDay) {
      const lEnd = l.x + l.width;
      const neighbours = lines
        .filter(
          (c) =>
            c !== l &&
            !used.has(c) &&
            c.x >= lEnd - l.width * 0.1 &&
            Math.abs(c.y + c.height / 2 - (l.y + l.height / 2)) <=
              Math.max(l.height, c.height) * 2.5,
        )
        .sort((a, b) => a.x - b.x);
      const cy = (b: OcrLine): number => b.y + b.height / 2;
      const onRowOfL = (c: OcrLine): boolean =>
        Math.abs(cy(c) - cy(l)) <= Math.max(l.height, c.height) * 0.6;
      // A neighbour on the SAME row always wins over a box on another row that starts further left.
      const nearest = neighbours.find(onRowOfL) ?? neighbours[0];
      // A year box with another box to its left on ITS OWN row ("MFG. DATE:" | "2024") belongs to
      // that row, not to the box above it.
      const belongsToOtherRow =
        nearest !== undefined &&
        lines.some(
          (d) =>
            d !== l &&
            d !== nearest &&
            d.x + d.width <= nearest.x + nearest.height * 0.5 &&
            Math.abs(cy(d) - cy(nearest)) <= Math.max(d.height, nearest.height) * 0.6 &&
            Math.abs(cy(d) - cy(nearest)) < Math.abs(cy(l) - cy(nearest)),
        );
      // Never-later tiebreak: when the box is on another row, or far to the right, it may be a batch,
      // a code or a fragment rather than the year. If the "NN" read alone is a plausible stock year
      // and the merged year would be LATER, do not merge: the earlier reading is the safe one.
      const yText = nearest?.text.trim().toUpperCase() ?? '';
      const nn = Number(/(\d{1,2})[\s\-./,']*$/.exec(text)?.[1] ?? '0');
      const yDigits = /\d+/.exec(yText)?.[0] ?? '';
      const yMerged = yDigits.length === 2 ? 2000 + Number(yDigits) : Number(yDigits);
      const gap = nearest ? nearest.x - lEnd : 0;
      const doubtful =
        nearest !== undefined &&
        (!onRowOfL(nearest) || gap > Math.max(l.height, nearest.height) * 1.5);
      const laterThanNN = 2000 + nn >= plausibleStockYear() && yMerged > 2000 + nn;
      const offRowBad =
        nearest !== undefined &&
        doubtful &&
        ((!onRowOfL(nearest) && !/^[,./'-]?\s*(?:\d{2}|\d{4})$/.test(yText)) || laterThanNN);
      // Two different bare years in reach (one on this row, one just below): which one belongs here
      // is a guess, so read neither. The earlier reading is the safe one.
      const rivalYear =
        nearest !== undefined &&
        BARE_YEAR.test(yText) &&
        neighbours.some(
          (c) =>
            c !== nearest &&
            BARE_YEAR.test(c.text.trim().toUpperCase()) &&
            !lines.some(
              (d) =>
                d !== c &&
                d !== l &&
                d.x + d.width <= c.x + c.height * 0.5 &&
                Math.abs(cy(d) - cy(c)) <= Math.max(d.height, c.height) * 0.6,
            ) &&
            c.text.trim().toUpperCase().replace(/\D/g, '').slice(-2) !==
              yText.replace(/\D/g, '').slice(-2),
        );
      const doubtfulLater = nearest !== undefined && !belongsToOtherRow && doubtful && laterThanNN;
      if (rivalYear || doubtfulLater) forceStrip = true;
      if (
        nearest &&
        !belongsToOtherRow &&
        !offRowBad &&
        !rivalYear &&
        nearest.x - lEnd <= Math.max(l.height, nearest.height) * 4 &&
        BARE_YEAR.test(nearest.text.trim().toUpperCase())
      )
        o = nearest;
    }
    if (!o && endsMonthDay) {
      // The box ends "MMM NN" and was not merged with a year. Read alone it would be a month and a
      // year, which is LATER than printed when NN is really the day: a trailing comma ("DEC 26,")
      // says a year follows, and so does a nearby year box that would make the day reading earlier
      // ("MAY 30" with "2026" close by). Drop the "MMM NN" tail and keep the label.
      const lEnd = l.x + l.width;
      const nn = Number(/(\d{1,2})[\s\-./,']*$/.exec(text)?.[1] ?? '0');
      const commaTail = /,\s*$/.test(text);
      const yearNearby = lines.some((c) => {
        if (c === l || used.has(c)) return false;
        const t = c.text.trim().toUpperCase();
        if (!BARE_YEAR.test(t)) return false;
        if (c.x < lEnd - l.width * 0.1) return false;
        if (
          Math.abs(c.y + c.height / 2 - (l.y + l.height / 2)) >
          Math.max(l.height, c.height) * 2.5
        )
          return false;
        // A year box that clearly sits on another row, level with a box of its own to its left
        // ("MFG. DATE:" | "2024"), is that row's value, not this box's year.
        const cyc = c.y + c.height / 2;
        const clearlyOtherRow =
          Math.abs(cyc - (l.y + l.height / 2)) > Math.max(l.height, c.height) * 0.6 &&
          lines.some(
            (d) =>
              d !== l &&
              d !== c &&
              d.x + d.width <= c.x + c.height * 0.5 &&
              Math.abs(d.y + d.height / 2 - cyc) <= Math.max(d.height, c.height) * 0.2,
          );
        if (clearlyOtherRow) return false;
        const d = /\d+/.exec(t)?.[0] ?? '';
        const y = d.length === 2 ? 2000 + Number(d) : Number(d);
        return y >= plausibleStockYear() && y < 2000 + nn;
      });
      if (commaTail || yearNearby || forceStrip) {
        out.push({
          ...l,
          // A placeholder keeps the stripped box from reading as a label-only row, whose value
          // would otherwise be taken from the row below.
          text: `${l.text.replace(/[A-Za-z]{3,9}[\s\-./,']{0,3}\d{1,2}[\s\-./,']*$/, '').trim()} ${STRIPPED}`,
        });
        continue;
      }
    }
    if (!o) {
      out.push(l);
      continue;
    }
    used.add(o);
    out.push({
      text: `${l.text.trim()} ${o.text.trim()}`,
      confidence: Math.min(l.confidence, o.confidence),
      x: l.x,
      y: Math.min(l.y, o.y),
      width: o.x + o.width - l.x,
      height: Math.max(l.height, o.height),
    });
  }
  return out;
}

function extractWithContext(rawLines: readonly OcrLine[]): PackExtraction {
  const lines = mergeSplitDates(rawLines);
  const acc: Acc = {
    batch: new Map(),
    expiry: new Map(),
    mfg: new Map(),
    looseDates: [],
    looseBatch: [],
    suspect: new Set(),
    mfgOpen: false,
    expSeen: false,
    mfgSeen: false,
    allMonths: new Set(),
    stackedEmpty: false,
  };
  const rows = rowsFromLines(lines);
  /** A row of labels only ("MFG. DATE:", "B.NO.  EXP."): their values come on later rows. */
  const labelOnly = (text: string): boolean => {
    if (text.includes(STRIPPED)) return false;
    const sg = splitSegments(text);
    return (
      sg.segments.length > 0 &&
      sg.lead.trim() === '' &&
      sg.segments.every(
        (g) =>
          findDates(g.value).length === 0 && batchWords(noLicence(g.value), [], 0).length === 0,
      )
    );
  };
  const hasLabel = (text: string): boolean => splitSegments(text).segments.length > 0;
  // Two or more label-only rows in a row, then rows of values: one header block, read in order
  // ("MFG. DATE:", "EXP. DATE:", "03/2024", "06/2027"). The rows are not also joined one by one,
  // which would pair the wrong label with the first value.
  const inBlock = new Set<number>();
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i];
    const b = rows[i + 1];
    if (!a || !b || !labelOnly(a.text) || !labelOnly(b.text) || inBlock.has(i)) continue;
    let end = i + 1;
    while (rows[end + 1] && labelOnly((rows[end + 1] as Row).text)) end++;
    const values: Row[] = [];
    for (let k = end + 1; k < rows.length && values.length < 3; k++) {
      const r = rows[k] as Row;
      if (hasLabel(r.text)) break;
      values.push(r);
    }
    for (let k = i; k <= end; k++) inBlock.add(k);
    const kinds = rows
      .slice(i, end + 1)
      .flatMap((r) => splitSegments(r.text).segments.map((g) => g.kind));
    if (
      kinds.includes('expiry') &&
      kinds.includes('mfg') &&
      values.every((r) => findDates(noLicence(r.text)).length === 0)
    )
      acc.stackedEmpty = true;
    if (values.length === 0) continue;
    const block = [...rows.slice(i, end + 1), ...values];
    readText(block.map((r) => r.text).join(' '), Math.min(...block.map((r) => r.confidence)), acc);
  }
  rows.forEach((row, i) => {
    readText(row.text, row.confidence, acc);
    if (inBlock.has(i)) return;
    // Label on this row, value on the next ("BATCH NO.  EXP.   /  AB123   06/2027").
    const next = rows[i + 1];
    if (next) {
      const joined = `${row.text} ${next.text}`;
      const conf = Math.min(row.confidence, next.confidence);
      const { segments } = splitSegments(row.text);
      const last = segments[segments.length - 1];
      const endsOpen =
        !row.text.includes(STRIPPED) &&
        last !== undefined &&
        findDates(last.value).length === 0 &&
        batchWords(last.value, [], 0).length === 0;
      // A next row that opens with its own label ("EXP. DATE: 06/2027") speaks for itself.
      const nextOpensWithLabel = (() => {
        const sg = splitSegments(next.text);
        return sg.segments.length > 0 && sg.lead.trim() === '';
      })();
      // A lone EXP label over two dates stacked under it ("Exp. Date", "16-FEB-2025", "14-DEC-2027"):
      // the first date may be the manufacture date, so it is not paired with the label alone. The
      // dates are read unlabelled and the later one is the expiry.
      const dateOnly = (t: string): boolean =>
        findDates(noLicence(t)).length > 0 && splitSegments(t).segments.length === 0;
      const afterNext = rows[i + 2];
      const loneExpOverTwoDates =
        segments.length === 1 &&
        last?.kind === 'expiry' &&
        dateOnly(next.text) &&
        afterNext !== undefined &&
        dateOnly(afterNext.text);
      if (endsOpen && !nextOpensWithLabel && !loneExpOverTwoDates) readText(joined, conf, acc);
    }
  });
  // Single OCR boxes too: a box can hold a whole "B.NO. X EXP Y" that row-joining reorders.
  for (const l of lines) {
    const text = unglue(l.text.trim().toUpperCase().replace(/\s+/g, ' '));
    if (text.length === 0) continue;
    readText(text, l.confidence, acc);
  }

  // Loose (unlabelled) dates: only when nothing is labelled as expiry.
  const mfgIso = new Set([...acc.mfg.values()].map((d) => d.iso));
  let expiry = ranked(acc.expiry.values());
  if (expiry.length === 0) {
    const loose = ranked(
      new Map(
        acc.looseDates
          .filter((d) => !mfgIso.has(d.iso) && !acc.suspect.has(d.iso))
          .map((d) => [d.iso, d] as const),
      ).values(),
    );
    if (loose.length >= 2) {
      // Two dates and no labels: the later is the expiry, the earlier the manufacture date.
      const byDate = [...loose].sort((a, b) => (a.iso < b.iso ? 1 : -1));
      const latest = byDate[0];
      const earliest = byDate[byDate.length - 1];
      if (latest) expiry = [latest];
      if (earliest && acc.mfg.size === 0) acc.mfg.set(earliest.iso, earliest);
    } else {
      // One lone date and a manufacture label that never got its value: it could be either.
      // ... and so is one lone date when an EXP label was seen but never got a date of its own.
      expiry =
        (acc.mfgOpen && acc.mfg.size === 0) || (acc.expSeen && acc.expiry.size === 0) ? [] : loose;
    }
  }
  // A date that ANY pass read as a manufacture date (or that sat ambiguously beside an MFG label)
  // is never an expiry. If two passes disagree, it is offered as neither.
  // Compared by month: a manufacture date and an expiry are never in the same month, and a day on
  // one reading (27 OCT) must not hide a month-only twin of it.
  const mfgMonths = new Set([
    ...[...acc.mfg.values()].map((d) => d.month),
    ...[...acc.suspect].map((iso) => iso.slice(0, 7)),
  ]);
  expiry = expiry.filter((d) => !mfgMonths.has(d.month));
  // Backstop for a date read in halves: a month-only reading B (June 2030) beside a day reading A of
  // the same month whose day equals B's 2-digit year (30 June 2027) is the same text read the wrong
  // way. B is later than printed, so it is dropped.
  expiry = expiry.filter(
    (b) =>
      b.hasDay ||
      !expiry.some(
        (a) =>
          a.hasDay &&
          a.iso < b.iso &&
          a.iso.slice(5, 7) === b.iso.slice(5, 7) &&
          a.iso.slice(8, 10) === String(Number(b.iso.slice(0, 4)) % 100).padStart(2, '0'),
      ),
  );
  // An MFG label that got no date, and a later date somewhere on the pack than the one an EXP label
  // took (from the next row): the expiry may really be that later date. Offer nothing.
  const top = expiry[0];
  if (top && acc.mfgOpen && acc.mfg.size === 0 && [...acc.allMonths].some((m) => m > top.month))
    expiry = [];

  // A stacked EXP + MFG label column with no values, and exactly one date on the whole pack: it is
  // shown (low confidence) for the clerk to say what it is, never filled in as the expiry.
  if (
    expiry.length === 0 &&
    acc.stackedEmpty &&
    acc.mfg.size === 0 &&
    acc.expiry.size === 0 &&
    acc.allMonths.size === 1 &&
    acc.looseDates.length >= 1
  ) {
    const only = acc.looseDates[0];
    if (only) expiry = [only];
  }

  const batch = ranked(acc.batch.values());
  const looseBatch = ranked(
    new Map(
      acc.looseBatch
        .filter((b) => ![...acc.batch.keys()].includes(b.value))
        .filter((b) => !expiry.some((e) => e.raw.replace(/\s/g, '') === b.value))
        .map((b) => [b.value, b] as const),
    ).values(),
  );
  return {
    batch: [...batch, ...(batch.length === 0 ? looseBatch : [])].slice(0, 3),
    expiry: expiry.slice(0, 3),
    mfg: ranked(acc.mfg.values()).slice(0, 2),
  };
}

/** How sure to sound. */
export function confidenceBand(c: number): 'high' | 'medium' | 'low' {
  if (c >= 0.75) return 'high';
  if (c >= 0.45) return 'medium';
  return 'low';
}

/**
 * Batch and expiry read from a GS1 DataMatrix in the same photo. They are exact (no OCR), so they
 * lead the suggestions and are marked as coming from the pack's 2D code.
 */
export function codeSuggestions(code: {
  batchNo: string | null;
  expiryIso: string | null;
  expiryField: string | null;
}): { batch: BatchSuggestion | null; expiry: DateSuggestion | null } {
  const batch: BatchSuggestion | null = code.batchNo
    ? { value: code.batchNo, confidence: 0.99, source: 'code_text', raw: code.batchNo }
    : null;
  let expiry: DateSuggestion | null = null;
  const m = code.expiryIso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(code.expiryIso) : null;
  if (m && code.expiryField) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const monthEnd = day === lastDay(year, month);
    expiry = makeDate(year, month, monthEnd ? null : day, 'code_text', code.expiryField, 0.99);
  }
  return { batch, expiry };
}

/** Puts the 2D code's batch and expiry first, ahead of what the OCR read. */
export function withCode(
  fields: PackExtraction,
  code: Parameters<typeof codeSuggestions>[0],
): PackExtraction {
  const c = codeSuggestions(code);
  return {
    batch: c.batch
      ? [c.batch, ...fields.batch.filter((b) => b.value !== c.batch?.value)].slice(0, 3)
      : fields.batch,
    expiry: c.expiry
      ? [c.expiry, ...fields.expiry.filter((d) => d.month !== c.expiry?.month)].slice(0, 3)
      : fields.expiry,
    mfg: fields.mfg,
  };
}
