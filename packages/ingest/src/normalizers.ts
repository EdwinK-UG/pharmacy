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
  m = /^(\d{1,2})[-/.\s]+([A-Z]{3,4})[-/.\s]+(\d{2,4})$/.exec(cleaned);
  if (m?.[1] && m[2] && m[3]) {
    const day = Number(m[1]);
    const month = MONTH_ABBR[m[2]];
    if (!month) return null;
    const year = m[3].length === 2 ? expandTwoDigitYear(Number(m[3])) : Number(m[3]);
    return formatIsoDate(year, month, day);
  }

  // 6. MMM-YY / MMM-YYYY / MMM YY / MMM.YYYY -> month-end
  m = /^([A-Z]{3,4})[-/.\s]+(\d{2,4})$/.exec(cleaned);
  if (m?.[1] && m[2]) {
    const month = MONTH_ABBR[m[1]];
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

  m = /^(\d{1,2})[-/.\s]+([A-Z]{3,4})[-/.\s]+(\d{2,4})$/.exec(cleaned);
  if (m?.[1] && m[2] && m[3]) {
    const d = Number(m[1]);
    const mo = MONTH_ABBR[m[2]];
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
export function normalizePack(raw: string): NormalizedPack {
  const s = raw.trim().toUpperCase();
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
    .replace(/\/=-?$/g, '')
    .replace(/\/=$/g, '')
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

/**
 * Matches an invoice label prefix in front of a batch number. A prefix is stripped only when it
 * is unambiguous, so a real batch that merely starts with the letters (`BN2301`, `LOT42`,
 * `BATCH7`) is never mangled:
 *  - an explicit "No" form (`Batch No`, `Lot No.`, `B.No`, `B No`, `B/N`), or
 *  - a bare `BN` / `Batch` / `Lot` followed by at least one separator (space, `.`, `:`, `#`, `-`).
 */
const BATCH_PREFIX_RE =
  /^(?:(?:BATCH|LOT)\s*NO(?![A-Z])|B[.\s]\s*NO(?![A-Z])|B\/N)\.?[\s:#-]*|^(?:BATCH|LOT|BN)[\s.:#-]+/i;

/**
 * Normalises batch / lot numbers: strips an unambiguous invoice label (`B.No`, `Batch No.`, `Lot `,
 * `BN:`, `Batch #`), removes whitespace and upper-cases. A bare leading `BN` / `LOT` / `BATCH`
 * that is part of the real number (`BN2301`) is kept.
 */
export function normalizeBatchNo(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(BATCH_PREFIX_RE, '');
  // A label with nothing after it ("BN:") is not a batch number; fall back to the literal text.
  const base = stripped.trim() === '' ? trimmed : stripped;
  return base.replace(/\s+/g, '').toUpperCase();
}

/**
 * Comparison key for batch numbers: `normalizeBatchNo` plus removal of every non-alphanumeric
 * character, so case, spacing and dash/dot/slash differences (`ab-12`, `AB 12`, `AB12`) compare
 * equal. Use this on BOTH sides of every batch comparison (scanned vs. typed vs. stored).
 */
export function batchNoKey(raw: string | null | undefined): string {
  if (raw == null) return '';
  return normalizeBatchNo(raw).replace(/[^A-Z0-9]/g, '');
}

/** True when both batch numbers are non-empty and equal under `batchNoKey`. */
export function batchNosEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = batchNoKey(a);
  return ka !== '' && ka === batchNoKey(b);
}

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
