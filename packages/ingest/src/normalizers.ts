const MONTH_ABBR: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  SEPT: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

/**
 * Month number of a printed month token: exact (`SEP`), or read through OCR slips: a digit for a
 * letter (`0CT`, `5EP`, `N0V`), or ONE wrong letter when only one month fits (`OET`, `NOU`).
 */
function lookupMonth(token: string): number | null {
  const t = token.toUpperCase();
  const exact = MONTH_ABBR[t];
  if (exact) return exact;
  const swapped = t.replace(/0/g, 'O').replace(/5/g, 'S').replace(/8/g, 'B');
  const viaDigits =
    MONTH_ABBR[swapped] ?? MONTH_ABBR[t.replace(/1/g, 'I')] ?? MONTH_ABBR[t.replace(/1/g, 'L')];
  if (viaDigits) return viaDigits;
  // Common letter slips that would otherwise make two months equally close (`JUI` -> JUL not JUN,
  // `MAV` -> MAY not MAR): try them as exact readings before the one-letter fuzzy match.
  for (const alt of [
    swapped.replace(/I/g, 'L'),
    swapped.replace(/[VU]/g, 'Y'),
    swapped.replace(/U/g, 'N'),
    swapped.replace(/[DO]/g, 'C'),
  ]) {
    if (alt !== swapped && MONTH_ABBR[alt]) return MONTH_ABBR[alt] ?? null;
  }
  if (swapped.length === 3) {
    const hits = new Set<number>();
    for (const [name, num] of Object.entries(MONTH_ABBR)) {
      if (name.length !== 3) continue;
      let diff = 0;
      for (let i = 0; i < 3; i++) if (name[i] !== swapped[i]) diff++;
      if (diff <= 1) hits.add(num);
    }
    if (hits.size === 1) return [...hits][0] ?? null;
  }
  return null;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatIsoDate(year: number, month: number, day: number): string | null {
  if (year < 2000 || year > 2199 || month < 1 || month > 12) return null;
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function expandTwoDigitYear(yy: number): number {
  return yy >= 0 && yy <= 99 ? 2000 + yy : yy;
}

/**
 * Normalises Ugandan supplier invoice expiry strings to canonical ISO `YYYY-MM-DD`.
 * Supports: `03/28`, `03/2028`, `MAR-28`, `MAR 2028`, `2028-03`, `EXP 03.2028`,
 * `31/12/2028`, `2028-03-31`. When day is omitted, resolves to the last day of that month
 * (including leap years) per PLAN §5.2.
 */
export function normalizeExpiry(raw: string): string | null {
  return normalizeExpiryStrict(raw) ?? normalizeExpiryStrict(repairExpiryText(raw));
}

/**
 * True when `normalizeExpiry` could read the cell only through its forgiving second pass (an OCR
 * slip repaired: `0ct`, `SEP27`, stray marks). Such a value is a guess: show it amber.
 */
export function expiryNeededRepair(raw: string): boolean {
  if (normalizeExpiry(raw) === null) return false;
  if (normalizeExpiryStrict(raw) === null) return true;
  // Read strictly, but through a guessed month (`0CT`, `OET`): still a guess.
  const tokens = raw
    .toUpperCase()
    .replace(/^\s*(EXP(?:IRY)?|BEST\s+BEFORE|BB|USE\s+BY)[:.\s-]*/i, '')
    .split(/[-/.\s]+/)
    .filter((t) => /[A-Z]/.test(t) && t.length >= 3 && t.length <= 4);
  if (tokens.some((t) => MONTH_ABBR[t] === undefined)) return true;
  // A printed day past the month's end was clamped to the month's last day: a guess.
  const dm = /^\s*(\d{1,2})[-/.\s]+([A-Z]{3,4})[-/.\s]+(\d{2,4})\s*$/.exec(
    raw.toUpperCase().replace(/^\s*(EXP(?:IRY)?|BEST\s+BEFORE|BB|USE\s+BY)[:.\s-]*/i, ''),
  );
  const mon = dm?.[2] ? lookupMonth(dm[2]) : null;
  if (dm?.[1] && dm[3] && mon) {
    const yy = dm[3].length === 2 ? expandTwoDigitYear(Number(dm[3])) : Number(dm[3]);
    if (Number(dm[1]) > daysInMonth(yy, mon)) return true;
  }
  return false;
}

const MONTH_NAMES: Record<string, string> = {
  JANUARY: 'JAN',
  FEBRUARY: 'FEB',
  MARCH: 'MAR',
  APRIL: 'APR',
  JUNE: 'JUN',
  JULY: 'JUL',
  AUGUST: 'AUG',
  SEPTEMBER: 'SEP',
  OCTOBER: 'OCT',
  NOVEMBER: 'NOV',
  DECEMBER: 'DEC',
};

/** OCR look-alikes inside a mostly-numeric token ("O9" -> "09", "2O27" -> "2027"). */
function fixDigitLookalikes(token: string): string {
  if (!/\d/.test(token) || token.length > 4) return token;
  const mapped = token.replace(/[OQD]/g, '0').replace(/[IL|]/g, '1').replace(/B/g, '8');
  return /^\d+$/.test(mapped) ? mapped : token;
}

/**
 * A second, more forgiving reading of an expiry cell for text the strict parser refused: a full
 * month name, an apostrophe year (`Sep'27`), glued month and year (`SEP27`), spaces around the
 * separators (`30 - Sep - 27`), stray strike-through or tick marks, and O/0 or I/1 slips.
 */
function repairExpiryText(raw: string): string {
  let t = raw
    .toUpperCase()
    .replace(/^(EXP(?:IRY)?|BEST\s+BEFORE|BB|USE\s+BY)[:.\s-]*/i, '')
    .replace(/[\u2010-\u2015_~=*]+/g, '-')
    .replace(/[’'`´]/g, '')
    .replace(/[^A-Z0-9/.\-\s|]/g, ' ');
  t = t
    .replace(/\s*([-/.])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/^[-/.\s]+|[-/.\s]+$/g, '');
  for (const [full, abbr] of Object.entries(MONTH_NAMES)) t = t.replace(full, abbr);
  t = t.replace(/\bSEPT\b/g, 'SEP');
  // Glued month and year: SEP27 / SEP2027.
  t = t
    .replace(/^([A-Z]{3})(\d{2,4})$/, '$1-$2')
    .replace(/^(\d{1,2})([A-Z]{3})(\d{2,4})$/, '$1-$2-$3');
  t = t
    .split(/([-/.\s])/)
    .map((part) => fixDigitLookalikes(part))
    .join('');
  return t;
}

/** `YYYY-MM` of an expiry cell (any format `normalizeExpiry` reads), or null. */
export function normalizeExpiryYearMonth(raw: string): string | null {
  const iso = normalizeExpiry(raw);
  return iso ? iso.slice(0, 7) : null;
}

function normalizeExpiryStrict(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/^(EXP(?:IRY)?|BEST\s+BEFORE|BB|USE\s+BY)[:.\s-]*/i, '')
    .trim();
  if (!cleaned) return null;

  // 1. YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(cleaned);
  if (m?.[1] && m[2] && m[3]) {
    return formatIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // 2. YYYY-MM or YYYY/MM or YYYY.MM -> month-end
  m = /^(\d{4})[-/.](\d{1,2})$/.exec(cleaned);
  if (m?.[1] && m[2]) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    if (month < 1 || month > 12) return null;
    return formatIsoDate(year, month, daysInMonth(year, month));
  }

  // 3. DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY (Ugandan standard D/M/Y)
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(cleaned);
  if (m?.[1] && m[2] && m[3]) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    const year = m[3].length === 2 ? expandTwoDigitYear(Number(m[3])) : Number(m[3]);
    return formatIsoDate(year, month, day);
  }

  // 4. MM/YY or MM/YYYY or MM-YY or MM.YYYY -> month-end
  m = /^(\d{1,2})[-/.](\d{2,4})$/.exec(cleaned);
  if (m?.[1] && m[2]) {
    const month = Number(m[1]);
    const year = m[2].length === 2 ? expandTwoDigitYear(Number(m[2])) : Number(m[2]);
    if (month < 1 || month > 12) return null;
    return formatIsoDate(year, month, daysInMonth(year, month));
  }

  // 5. DD-MMM-YY / DD MMM YYYY
  m = /^(\d{1,2})[-/.\s]+((?=[A-Z0-9]*[A-Z])[A-Z0-9]{3,4})[-/.\s]+(\d{2,4})$/.exec(cleaned);
  if (m?.[1] && m[2] && m[3]) {
    const day = Number(m[1]);
    const month = lookupMonth(m[2]);
    if (!month) return null;
    const year = m[3].length === 2 ? expandTwoDigitYear(Number(m[3])) : Number(m[3]);
    // A printed day past the month's end (`31-Sep-28`) is a slip in the day: the expiry is the
    // month's last day.
    const last = year >= 2000 && year <= 2199 ? daysInMonth(year, month) : day;
    return formatIsoDate(year, month, day > last && day <= 31 ? last : day);
  }

  // 6. MMM-YY / MMM-YYYY / MMM YY / MMM.YYYY -> month-end
  m = /^((?=[A-Z0-9]*[A-Z])[A-Z0-9]{3,4})[-/.\s]+(\d{2,4})$/.exec(cleaned);
  if (m?.[1] && m[2]) {
    const month = lookupMonth(m[1]);
    if (!month) return null;
    const year = m[2].length === 2 ? expandTwoDigitYear(Number(m[2])) : Number(m[2]);
    return formatIsoDate(year, month, daysInMonth(year, month));
  }

  return null;
}

/**
 * Normalises full invoice header dates (`DD/MM/YYYY`, `YYYY-MM-DD`, `DD-MMM-YYYY`)
 * without coercing month-only strings (`MM/YYYY`) to month-end.
 */
export function normalizeInvoiceDate(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned) return null;

  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(cleaned);
  if (m?.[1] && m[2] && m[3]) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (y < 1900 || y > 2199 || mo < 1 || mo > 12) return null;
    if (d < 1 || d > daysInMonth(y, mo)) return null;
    return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(cleaned);
  if (m?.[1] && m[2] && m[3]) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const y = m[3].length === 2 ? expandTwoDigitYear(Number(m[3])) : Number(m[3]);
    if (y < 1900 || y > 2199 || mo < 1 || mo > 12) return null;
    if (d < 1 || d > daysInMonth(y, mo)) return null;
    return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  m = /^(\d{1,2})[-/.\s]+((?=[A-Z0-9]*[A-Z])[A-Z0-9]{3,4})[-/.\s]+(\d{2,4})$/.exec(cleaned);
  if (m?.[1] && m[2] && m[3]) {
    const d = Number(m[1]);
    const mo = lookupMonth(m[2]);
    if (!mo) return null;
    const y = m[3].length === 2 ? expandTwoDigitYear(Number(m[3])) : Number(m[3]);
    if (y < 1900 || y > 2199 || d < 1 || d > daysInMonth(y, mo)) return null;
    return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  return null;
}

export interface NormalizedPack {
  baseQty: number;
  unitHint: 'box' | 'strip' | 'bottle' | 'pack' | 'unit';
  raw: string;
}

/**
 * Normalises Ugandan wholesale pack notation: `10x10`, `100's`, `1x100`, `30ML`, `Bottle 100ml`,
 * `BOX/100`, `STRIP 10`, `24'S` into integer base-unit count + unit hint (PLAN §5.2).
 */
/**
 * Turns the apostrophes that invoices, phones and word processors print (’ ‘ ` ´ ′ ʼ) into ', so
 * "30’s" reads as "30's": a number followed by 's is that many per pack.
 */
export function straightenApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019\u201B\u2032\u02BC`\u00B4]/g, "'");
}

export function normalizePack(raw: string): NormalizedPack {
  const s = straightenApostrophes(raw).trim().toUpperCase();
  if (!s) return { baseQty: 1, unitHint: 'unit', raw };

  // 10x10, 1x100, 10 X 10
  let m = /(\d+)\s*[X*×]\s*(\d+)/.exec(s);
  if (m?.[1] && m[2]) {
    const a = Number.parseInt(m[1], 10);
    const b = Number.parseInt(m[2], 10);
    const product = a * b;
    if (Number.isSafeInteger(product) && product > 0) {
      return {
        baseQty: product,
        unitHint: a > 1 ? 'box' : b > 1 ? 'pack' : 'unit',
        raw,
      };
    }
  }

  // 30ML, 100 ML, Bottle 100ml (liquid bottles sold as 1 sealed bottle)
  m = /\b(\d+)\s*ML\b/.exec(s);
  if (m?.[1]) {
    const vol = Number.parseInt(m[1], 10);
    if (Number.isSafeInteger(vol) && vol > 0) {
      return { baseQty: 1, unitHint: 'bottle', raw };
    }
  }

  // BOX/100, BOX 100, STRIP 10, PACK/24
  m = /\b(BOX|STRIP|PACK|TIN|JAR|BOTTLE|BTL)\s*[/:\-\s]\s*(\d+)\b/.exec(s);
  if (m?.[1] && m[2]) {
    const qty = Number.parseInt(m[2], 10);
    const word = m[1];
    const unitHint: NormalizedPack['unitHint'] =
      word === 'BOX' || word === 'TIN' || word === 'JAR'
        ? 'box'
        : word === 'STRIP'
          ? 'strip'
          : word === 'BOTTLE' || word === 'BTL'
            ? 'bottle'
            : 'pack';
    if (Number.isSafeInteger(qty) && qty > 0) {
      return { baseQty: qty, unitHint, raw };
    }
  }

  // 100's, 100S, 24'S
  m = /\b(\d+)\s*'?S\b/.exec(s);
  if (m?.[1]) {
    const qty = Number.parseInt(m[1], 10);
    if (Number.isSafeInteger(qty) && qty > 0) {
      return { baseQty: qty, unitHint: qty >= 50 ? 'box' : 'pack', raw };
    }
  }

  // Plain integer e.g. "100"
  m = /^(\d+)$/.exec(s);
  if (m?.[1]) {
    const qty = Number.parseInt(m[1], 10);
    if (Number.isSafeInteger(qty) && qty > 0) {
      return { baseQty: qty, unitHint: qty >= 50 ? 'box' : 'pack', raw };
    }
  }

  return { baseQty: 1, unitHint: 'unit', raw };
}

/**
 * Normalises pharmaceutical strength strings to a canonical comparable token:
 * `500mg`, `500 MG`, `0.5g` -> `500mg`; `250mg/5ml` -> `250mg/5ml`;
 * `80/480`, `20/120mg`, `20mg/120mg` -> `20/120`; `Vitamin B12 1000mcg` -> `1000mcg` (PLAN §5.2).
 */
export function normalizeStrength(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;

  // 1. Ratio with units on both sides: e.g. 250mg/5ml, 20mg/120mg
  let m =
    /\b(\d+(?:\.\d+)?)\s*(mg|mcg|ug|g|iu|ml)\s*\/\s*(\d+(?:\.\d+)?)\s*(ml|l|g|mg|mcg|ug)\b/.exec(s);
  if (m?.[1] && m[2] && m[3] && m[4]) {
    const u1 = m[2] === 'ug' ? 'mcg' : m[2];
    const u2 = m[4] === 'ug' ? 'mcg' : m[4];
    // Combination solid ratios like 20mg/120mg normalize to 20/120 to match 20/120mg
    if (u1 === u2 && (u1 === 'mg' || u1 === 'mcg')) {
      return `${m[1]}/${m[3]}`;
    }
    return `${m[1]}${u1}/${m[3]}${u2}`;
  }

  // 2. Combination ratio e.g. 80/480, 20/120mg, 500/125
  m = /\b(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*(?:mg|mcg|ug)?\b/.exec(s);
  if (m?.[1] && m[2]) {
    return `${m[1]}/${m[2]}`;
  }

  // 3. Single strength with unit (word boundary before digits prevents B12 + 1000mcg -> 121000mcg)
  m = /\b(\d+(?:\.\d+)?)\s*(mg|mcg|ug|g|iu|ml|%)(?=\b|\s|$)/.exec(s);
  if (m?.[1] && m[2]) {
    const val = Number.parseFloat(m[1]);
    const unit = m[2];
    if (unit === 'g' && val > 0 && val < 10) {
      const mg = Math.round(val * 1000);
      return `${String(mg)}mg`;
    }
    if (unit === 'ug') {
      return `${m[1]}mcg`;
    }
    return `${m[1]}${unit}`;
  }

  return null;
}

/**
 * Normalises Ugandan currency strings (`UGX 18,500`, `18,500/=`, `Shs 4,500`, `18500.00`)
 * to non-negative integer UGX (never floating-point money).
 */
export function normalizeUgx(raw: string | number): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Math.round(raw);
  }
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/^(?:UGX|USH|SHS?\.?)\s*/g, '')
    // "/=", "/-" and "/=-" after a price all mean "shillings, no cents" (review R5-S2).
    .replace(/\/[=-]+$/, '')
    .replace(/,/g, '')
    .replace(/\s+/g, '');
  if (!cleaned) return null;

  // Handle exact ".00" decimal suffix from accounting exports
  const m = /^(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!m?.[1]) return null;
  const intPart = Number.parseInt(m[1], 10);
  if (!Number.isSafeInteger(intPart) || intPart < 0) return null;
  if (m[2]) {
    const frac = Number.parseFloat(`0.${m[2]}`);
    return intPart + Math.round(frac);
  }
  return intPart;
}

// The batch-number rules live in @dawa/core (the receiving guard needs them too); re-exported so
// every existing import keeps working.
import { normalizeBatchNo } from '@dawa/core';
export { batchNoKey, batchNosEqual, normalizeBatchNo } from '@dawa/core';

/**
 * Canonical key for supplier description alias lookups.
 */
export function normalizeDescriptionKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface CleanBatchCell {
  /** The batch as far as it can be read; '' when the cell is only strike-through/tick marks. */
  value: string;
  /** A pen line (---, ~~~, ===) crossed the cell: the text is suspect even when something remains. */
  struck: boolean;
  /** The cell had no readable batch at all. */
  empty: boolean;
  /** An OCR look-alike inside the batch was corrected: a guess, show it amber. */
  repaired?: boolean;
}

/**
 * Cleans a batch cell read from a PHOTO. A ballpoint strike-through or tick across the column comes
 * out of OCR as runs of `-`, `_`, `~`, `=`, lone `|` `/` `\\` `V` `v` `I`, or as dashes glued to
 * the real batch (`--B1234--`). Drops those artefacts, keeps a real alphanumeric batch (letters and
 * digits, at least 3 characters with a digit), and reports `struck` so the clerk is asked to check it.
 */
/**
 * Pack text ("10x10", "100ml", "15gm", "1000s", "10TAB", "30CAP", "1x10x10", "60mlx1") is not a batch.
 * Only numbers of up to 4 digits: "230045T" is a batch, no pack holds that many units.
 */
export function looksLikePackText(text: string): boolean {
  const t = straightenApostrophes(text);
  return (
    /^\d{1,3}(?:\.\d+)?\s*[xX×*]\s*\d+/.test(t) ||
    /^\d{1,4}(?:\.\d+)?\s*(?:ml|mls|mg|mcg|gm|gms|kg|lt|ltr|ltrs|iu|s|'s|%|tab|tabs|cap|caps|amp|amps|vial|vials)(?:\s*[xX×*]\s*\d+)?$/i.test(
      t,
    ) ||
    // A single-letter unit (g, l, t) only after up to three digits: "1234T" is more likely a batch.
    /^\d{1,3}(?:\.\d+)?\s*[glt]$/i.test(t)
  );
}

export function cleanBatchCell(raw: string): CleanBatchCell {
  return cleanBatchCellBase(raw);
}

/**
 * Repairs OCR look-alikes inside ONE batch token, only where the pattern is clear: a letter that
 * looks like a digit inside a run of digits (`99O99` -> `99099`). Never touches the ends of the
 * token, letters in a prefix or suffix, or anything ambiguous.
 */
export function repairBatchToken(token: string): { value: string; repaired: boolean } {
  const chars = [...token.toUpperCase()];
  let repaired = false;
  const toDigit: Record<string, string> = {
    O: '0',
    Q: '0',
    D: '0',
    I: '1',
    L: '1',
    S: '5',
    B: '8',
    Z: '2',
  };
  const isDigit = (c: string | undefined) => c !== undefined && /\d/.test(c);
  for (let i = 1; i < chars.length - 1; i++) {
    const c = chars[i] as string;
    // two digits on each side (a run of digits): a look-alike letter in the middle is a digit
    if (toDigit[c] && isDigit(chars[i - 1]) && isDigit(chars[i + 1])) {
      const left = isDigit(chars[i - 2]);
      const right = isDigit(chars[i + 2]);
      if (left && right) {
        chars[i] = toDigit[c] as string;
        repaired = true;
      }
    }
  }
  return { value: chars.join(''), repaired };
}

function cleanBatchCellBase(raw: string): CleanBatchCell {
  const original = raw.trim();
  if (!original) return { value: '', struck: false, empty: true };
  const struck = /[-_~=\u2010-\u2015]{3,}|(?:^|\s)[-_~=]{2,}(?:\s|$)/.test(original);
  const tokens = original
    .replace(/[\u2010-\u2015]/g, '-')
    .split(/\s+/)
    .map((t) => t.replace(/^[-_~=|/\\.,:;*'"`]+|[-_~=|/\\.,:;*'"`]+$/g, ''))
    .filter((t) => t.length > 0)
    // lone tick-like marks
    .filter((t) => !/^[|/\\IiVvlXx✓✔]$/.test(t));
  // "RV 07.41": a short letter prefix printed apart from a dotted number is one batch. A dotted
  // number alone ("07.41") stays out: it reads as a date.
  const joined =
    tokens.length === 2 &&
    /^[A-Za-z]{1,3}$/.test(tokens[0] ?? '') &&
    /^\d+(?:\.\d+)+$/.test(tokens[1] ?? '')
      ? [`${tokens[0] ?? ''}${tokens[1] ?? ''}`]
      : null;
  let didRepair = false;
  const candidates = (joined ?? tokens)
    .map((t) => {
      const fixed = repairBatchToken(t.toUpperCase().replace(/[^A-Z0-9/-]/g, ''));
      if (fixed.repaired) didRepair = true;
      return normalizeBatchNo(fixed.repaired ? fixed.value : t);
    })
    .filter(
      (t) =>
        (/^[A-Z0-9][A-Z0-9/-]*$/.test(t) ||
          (joined !== null && /^[A-Z]{1,3}\d+(?:\.\d+)+$/.test(t))) &&
        /\d/.test(t) &&
        t.replace(/[^A-Z0-9]/g, '').length >= 3 &&
        !looksLikePackText(t),
    );
  const value = candidates.sort((a, b) => b.length - a.length)[0] ?? '';
  return { value, struck, empty: value === '', ...(didRepair && value ? { repaired: true } : {}) };
}

/**
 * Amount cell as whole UGX, reading through OCR slips in the separators and digits:
 * `92,000.00`, `92.000.00`, `92'000.00`, `9O,OOO.OO`. The LAST separator followed by exactly one or
 * two digits is the decimal point (dropped); every other separator is a thousands separator.
 * Returns null when the cell is not a clean number after these repairs.
 */
export function normalizeUgxCell(raw: string): number | null {
  let t = raw
    .trim()
    .toUpperCase()
    .replace(/^(?:UGX|USH|SHS?\.?)\s*/, '')
    // "/=", "/-" and "/=-" after a price all mean "shillings, no cents" (review R5-S2).
    .replace(/\/[=-]+$/, '')
    .replace(/\s+/g, '');
  if (!t) return null;
  // Table borders and tick marks at the ends of the cell are not digits.
  t = t.replace(/^[|'’`:;]+(?=[\dIL])/, '').replace(/(?<=\d)[|IL.,'’`:;-]+$/, '');
  // Letters that stand for digits, only in a cell that is otherwise numeric.
  if (/^[0-9OQDIL|SB.,'’`:;-]+$/.test(t) && /\d/.test(t)) {
    t = t.replace(/[OQD]/g, '0').replace(/[IL|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');
  }
  t = t.replace(/[,'’`:;]/g, ',');
  if (!/^\d[\d.,]*$/.test(t)) return null;
  const dec = /^(.*\d)[.,](\d{1,2})$/.exec(t);
  const intText = (dec ? (dec[1] ?? '') : t).replace(/[.,]/g, '');
  if (!intText) return null;
  const n = Number.parseInt(intText, 10);
  if (!Number.isSafeInteger(n)) return null;
  if (dec?.[2]) return n + Math.round(Number(`0.${dec[2]}`));
  return n;
}

// A row number the reader left at the front of the description: 1-3 digits, optionally followed by
// '.', ')' or '-', then a space and the name.
const LEADING_SERIAL = /^(\d{1,3})([.)-]?)\s+(\S.*)$/;
// What follows the number when it is a strength or a pack ("500 mg", "10 x 10", "5 % Dextrose",
// "2 in 1 ..."), never a row number.
const SERIAL_NOT_ROW =
  /^(?:(?:mg|mcg|µg|ug|g|gm|gms|kg|ml|l|iu|x|tabs?|caps?|nos|s|in|way|step|ply|layer|lit(?:re|er)s?|ltrs?|bottles?|vials?|amps?|ampoules?|strips?|tubes?|sachets?|rolls?|pairs?|boxe?s?|pkts?|pack(?:et)?s?|cm|mm|inch(?:es)?|fr|ch|ft|doz(?:en)?|pcs?|pieces?|units?|ctns?|cartons?|tins?|tablets?|capsules?|sheets?|days?|months?|hours?|weeks?|star)(?![a-z])|%|×)/i;

function leadingSerial(description: string): { n: number; rest: string; punct: boolean } | null {
  const m = LEADING_SERIAL.exec(description.trim());
  if (!m?.[1] || !m[3]) return null;
  if (SERIAL_NOT_ROW.test(m[3])) return null;
  return { n: Number(m[1]), rest: m[3].trim(), punct: m[2] !== '' };
}

/**
 * Removes invoice row numbers ("13 Curamol Tabs" -> "Curamol Tabs") from the descriptions of ONE
 * invoice. A leading number is stripped only with evidence the invoice numbers its rows: the
 * numbers across the lines form an increasing run (gaps allowed for missed rows) of at least 3
 * lines (2 when every leading number has a '.', ')' or '-' after it) covering at least 60 % of
 * the lines. Only then is a line whose number equals its position stripped as well (a misread
 * number inside a numbered invoice). Without such a run nothing changes ("2 Way Foley Catheter").
 */
export function stripRowSerials(descriptions: readonly string[]): string[] {
  return stripRowSerialsDetailed(descriptions).map((r) => r.text);
}

/** Like `stripRowSerials`, saying which lines were changed (they are shown for confirmation). */
export function stripRowSerialsDetailed(
  descriptions: readonly string[],
): Array<{ text: string; stripped: boolean }> {
  const keep = descriptions.map((d) => ({ text: d, stripped: false }));
  const cand = descriptions.map(leadingSerial);
  const idx: number[] = [];
  cand.forEach((c, i) => {
    if (c) idx.push(i);
  });
  if (idx.length < 2) return keep;
  // longest strictly increasing run of the candidates, in line order
  const nums = idx.map((i) => cand[i]?.n ?? 0);
  const len: number[] = [];
  const prev: number[] = [];
  let best = 0;
  for (let a = 0; a < nums.length; a++) {
    len[a] = 1;
    prev[a] = -1;
    for (let b = 0; b < a; b++) {
      if ((nums[b] ?? 0) < (nums[a] ?? 0) && (len[b] ?? 0) + 1 > (len[a] ?? 0)) {
        len[a] = (len[b] ?? 0) + 1;
        prev[a] = b;
      }
    }
    if ((len[a] ?? 0) > (len[best] ?? 0)) best = a;
  }
  const inSeq = new Set<number>();
  const named = descriptions.filter((d) => d.trim() !== '').length;
  const runLen = len[best] ?? 0;
  if (runLen >= Math.max(2, Math.ceil(named * 0.6))) {
    for (let a = best; a >= 0; a = prev[a] ?? -1) inSeq.add(idx[a] ?? -1);
    const allPunct = [...inSeq].every((i) => cand[i]?.punct === true);
    if (runLen < 3 && !allPunct) inSeq.clear();
  }
  if (inSeq.size === 0) return keep;
  return descriptions.map((d, i) => {
    const c = cand[i];
    if (!c) return { text: d, stripped: false };
    return inSeq.has(i) || c.n === i + 1
      ? { text: c.rest, stripped: true }
      : { text: d, stripped: false };
  });
}

/**
 * The text as read, when `description` is `raw` with a row number taken off the front (what the
 * receiving grid shows as "was: ..."); null otherwise (also once the name was edited).
 */
export function rowNumberRemovedFrom(raw: string | undefined, description: string): string | null {
  if (!raw || raw === description) return null;
  const m = LEADING_SERIAL.exec(raw.trim());
  return m?.[3] && m[3].trim() === description.trim() ? raw : null;
}
