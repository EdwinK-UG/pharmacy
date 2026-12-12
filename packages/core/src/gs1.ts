export interface Gs1ParsedData {
  kind: 'gs1';
  raw: string;
  /** 14-digit GTIN from AI(01), if present. */
  gtin14: string | null;
  /** 13-digit EAN derived from GTIN-14 when leading digit is '0', if applicable. */
  ean13: string | null;
  /** Expiry date formatted as YYYY-MM-DD (AI(17) day "00" resolved to last day of month). */
  expiryDateIso: string | null;
  /** Batch / lot number from AI(10), if present. */
  batchNo: string | null;
  /** Serial number from AI(21), if present. */
  serialNo: string | null;
  /**
   * The scanner sent the code without its group separators, and an expiry glued onto a batch or
   * serial was split off by a guess (review R5-S6). The batch, serial and expiry should be checked
   * against the printing on the pack.
   */
  separatorsGuessed: boolean;
}

export interface PlainBarcodeData {
  kind: 'barcode';
  raw: string;
  code: string;
  symbology: 'EAN13' | 'EAN8' | 'UPCA' | 'CODE128';
}

export type ParsedScanInput = Gs1ParsedData | PlainBarcodeData;

const FNC1 = '\u001d';

/**
 * Resolves a GS1 AI(17) 6-digit expiry string (YYMMDD) into an ISO YYYY-MM-DD date.
 * Per GS1 General Specifications (and M00 review item 7), day "00" means the last day
 * of that calendar month (including leap years, e.g. 280200 -> 2028-02-29).
 */
export function parseGs1ExpiryDate(yymmdd: string): string {
  if (!/^\d{6}$/.test(yymmdd)) {
    throw new Error(`Invalid GS1 AI(17) expiry format (expected YYMMDD): "${yymmdd}"`);
  }
  const yy = Number(yymmdd.slice(0, 2));
  const mm = Number(yymmdd.slice(2, 4));
  const dd = Number(yymmdd.slice(4, 6));

  if (mm < 1 || mm > 12) {
    throw new Error(`Invalid GS1 AI(17) month "${String(mm)}" in "${yymmdd}"`);
  }

  // GS1 pivot: 00-99 mapped to 2000-2099 for pharmaceutical shelf-life dates
  const year = 2000 + yy;
  // Day 0 of next month in UTC gives the exact last day of `mm` (handles leap years)
  const lastDayOfMonth = new Date(Date.UTC(year, mm, 0)).getUTCDate();

  const resolvedDay = dd === 0 ? lastDayOfMonth : dd;
  if (resolvedDay < 1 || resolvedDay > lastDayOfMonth) {
    throw new Error(
      `Invalid GS1 AI(17) day "${String(dd)}" for ${String(year)}-${String(mm).padStart(2, '0')} in "${yymmdd}"`,
    );
  }

  return `${String(year)}-${String(mm).padStart(2, '0')}-${String(resolvedDay).padStart(2, '0')}`;
}

/**
 * Formats an ISO YYYY-MM-DD expiry date as MM/YYYY per PLAN §3.6 display convention.
 */
export function formatExpiryMmYyyy(expiryDateIso: string): string {
  if (expiryDateIso === '9999-12-31') return 'No expiry'; // NO_EXPIRY_DATE (product-kind.ts)
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(expiryDateIso);
  if (!m?.[1] || !m[2]) return expiryDateIso;
  return `${m[2]}/${m[1]}`;
}

function parseParenthesizedGs1(input: string): Gs1ParsedData | null {
  const re = /\((\d{2,4})\)([^()]*)/g;
  let match: RegExpExecArray | null = re.exec(input);
  if (!match) return null;

  let gtin14: string | null = null;
  let expiryDateIso: string | null = null;
  let batchNo: string | null = null;
  let serialNo: string | null = null;
  let foundKnownAi = false;

  while (match !== null) {
    const ai = match[1] ?? '';
    const val = (match[2] ?? '').trim();
    if (ai === '01' && /^\d{14}$/.test(val)) {
      gtin14 = val;
      foundKnownAi = true;
    } else if (ai === '17' && /^\d{6}$/.test(val)) {
      expiryDateIso = parseGs1ExpiryDate(val);
      foundKnownAi = true;
    } else if (ai === '10' && val.length > 0) {
      batchNo = val;
      foundKnownAi = true;
    } else if (ai === '21' && val.length > 0) {
      serialNo = val;
      foundKnownAi = true;
    }
    match = re.exec(input);
  }

  if (!foundKnownAi) return null;
  return {
    kind: 'gs1',
    raw: input,
    gtin14,
    ean13: gtin14?.startsWith('0') ? gtin14.slice(1) : null,
    expiryDateIso,
    batchNo,
    serialNo,
    separatorsGuessed: false,
  };
}

/**
 * GS1 General Specifications fixed-length Application Identifiers: the number of data
 * characters following the AI. Fixed-length elements are NOT terminated by FNC1, so the parser
 * must skip exactly this many characters.
 */
function fixedAiLength(s: string, pos: number): { aiLen: number; dataLen: number } | null {
  const ai2 = s.slice(pos, pos + 2);
  if (ai2 === '00') return { aiLen: 2, dataLen: 18 }; // SSCC
  if (ai2 === '01' || ai2 === '02') return { aiLen: 2, dataLen: 14 }; // GTIN / content GTIN
  if (/^1[1-7]$/.test(ai2)) return { aiLen: 2, dataLen: 6 }; // 11 prod, 12 due, 13 pack, 15 best-before, 16 sell-by, 17 expiry
  if (ai2 === '20') return { aiLen: 2, dataLen: 2 }; // variant
  if (/^3[1-6]$/.test(ai2)) return { aiLen: 4, dataLen: 6 }; // 31nn-36nn measures
  const ai3 = s.slice(pos, pos + 3);
  if (/^41[0-7]$/.test(ai3)) return { aiLen: 3, dataLen: 13 }; // GLNs
  const ai4 = s.slice(pos, pos + 4);
  if (ai4 === '7001') return { aiLen: 4, dataLen: 13 }; // NSN
  if (ai4 === '8001') return { aiLen: 4, dataLen: 14 }; // roll products
  if (ai4 === '8005') return { aiLen: 4, dataLen: 6 }; // price per unit
  if (/^80(?:06|17|18|26)$/.test(ai4)) return { aiLen: 4, dataLen: 18 };
  return null;
}

/** Known variable-length AIs (value runs to the next FNC1 or end of string). */
function variableAiLength(s: string, pos: number): number | null {
  const ai2 = s.slice(pos, pos + 2);
  if (/^(?:10|21|22|30|37|9\d)$/.test(ai2)) return 2;
  const ai3 = s.slice(pos, pos + 3);
  if (/^(?:24[0-3]|25[0-4]|40[0-3]|42\d)$/.test(ai3)) return 3;
  const ai4 = s.slice(pos, pos + 4);
  if (/^(?:39[0-3]\d|7\d{3}|8\d{3})$/.test(ai4)) return 4;
  return null;
}

/** A valid AI(17) date, or null. */
function expiryOrNull(yymmdd: string): string | null {
  try {
    return parseGs1ExpiryDate(yymmdd);
  } catch {
    return null;
  }
}

/**
 * Where a batch or serial value ends when the scanner dropped the separators: keyboard-wedge
 * scanners often leave out FNC1, so "21SER123" "17280630" "10LOT9" arrives as one run. Returns the
 * index (after `start`) of an AI(17) with a valid date that is followed by the end of the code or by
 * another batch or serial, or -1 when there is no such tail. The earliest one wins.
 */
function gluedExpiryAt(s: string, start: number): number {
  for (let i = s.indexOf('17', start + 1); i !== -1; i = s.indexOf('17', i + 1)) {
    const date = s.slice(i + 2, i + 8);
    if (!/^\d{6}$/.test(date) || expiryOrNull(date) === null) continue;
    const rest = s.slice(i + 8);
    if (rest === '' || /^(?:10|21)./.test(rest)) return i;
  }
  return -1;
}

function parseRawGs1(raw: string): Gs1ParsedData | null {
  // Strip optional GS1 AIM symbology identifier (e.g. ]d2 for DataMatrix, ]C1 for GS1-128)
  let s = raw.replace(/^\](?:d2|C1|e0|Q3)/, '');
  if (s.startsWith(FNC1)) s = s.slice(1);

  // Must start with a recognized GS1 AI and be longer than a plain EAN-13
  if (s.length <= 14 && !s.includes(FNC1)) {
    return null;
  }
  if (!/^(?:00\d{18}|0[12]\d{14}|1[1-7]\d{6}|10|21)/.test(s)) {
    return null;
  }

  let pos = 0;
  let gtin14: string | null = null;
  let expiryDateIso: string | null = null;
  let batchNo: string | null = null;
  let serialNo: string | null = null;
  let separatorsGuessed = false;
  const noSeparators = !s.includes(FNC1);

  while (pos < s.length) {
    if (s[pos] === FNC1) {
      pos += 1;
      continue;
    }
    const ai2 = s.slice(pos, pos + 2);
    if (ai2 === '10' || ai2 === '21') {
      pos += 2;
      const glued = noSeparators && expiryDateIso === null ? gluedExpiryAt(s, pos) : -1;
      if (glued !== -1) {
        // No separators: the value runs into an expiry. Split there and say it was a guess.
        const val = s.slice(pos, glued);
        if (ai2 === '10') batchNo = val || null;
        else serialNo = val || null;
        separatorsGuessed = true;
        pos = glued;
        continue;
      }
      const nextFnc1 = s.indexOf(FNC1, pos);
      const val = nextFnc1 === -1 ? s.slice(pos) : s.slice(pos, nextFnc1);
      if (ai2 === '10') batchNo = val || null;
      else serialNo = val || null;
      pos = nextFnc1 === -1 ? s.length : nextFnc1 + 1;
      continue;
    }
    const fixed = fixedAiLength(s, pos);
    if (fixed) {
      const dataStart = pos + fixed.aiLen;
      const data = s.slice(dataStart, dataStart + fixed.dataLen);
      if (data.length !== fixed.dataLen || !/^\d+$/.test(data)) break; // malformed: stop
      if (ai2 === '01') gtin14 = data;
      else if (ai2 === '17') expiryDateIso = parseGs1ExpiryDate(data);
      pos = dataStart + fixed.dataLen;
      continue;
    }
    const varLen = variableAiLength(s, pos);
    if (varLen !== null) {
      // Known variable-length AI we do not use: skip its value up to the next FNC1.
      const nextFnc1 = s.indexOf(FNC1, pos + varLen);
      pos = nextFnc1 === -1 ? s.length : nextFnc1 + 1;
      continue;
    }
    // Unknown AI encountered; stop parsing to avoid corrupting fields
    break;
  }

  if (!gtin14 && !expiryDateIso && !batchNo && !serialNo) {
    return null;
  }

  return {
    kind: 'gs1',
    raw,
    gtin14,
    ean13: gtin14?.startsWith('0') ? gtin14.slice(1) : null,
    expiryDateIso,
    batchNo,
    serialNo,
    separatorsGuessed,
  };
}

/**
 * Parses a raw HID scanner string or camera-decoded payload into either a structured
 * GS1 DataMatrix / GS1-128 object (GTIN, expiry, batch, serial) or a plain retail barcode.
 */
export function parseScanInput(rawInput: string): ParsedScanInput {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Cannot parse empty scan input');
  }

  if (trimmed.includes('(') && trimmed.includes(')')) {
    const parenthesized = parseParenthesizedGs1(trimmed);
    if (parenthesized) return parenthesized;
  }

  const gs1 = parseRawGs1(trimmed);
  if (gs1) return gs1;

  const symbology: PlainBarcodeData['symbology'] = /^\d{13}$/.test(trimmed)
    ? 'EAN13'
    : /^\d{8}$/.test(trimmed)
      ? 'EAN8'
      : /^\d{12}$/.test(trimmed)
        ? 'UPCA'
        : 'CODE128';

  return {
    kind: 'barcode',
    raw: trimmed,
    code: trimmed,
    symbology,
  };
}
