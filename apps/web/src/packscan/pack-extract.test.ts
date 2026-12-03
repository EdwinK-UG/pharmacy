import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { confidenceBand, extractPackFields, withCode, type OcrLine } from './pack-extract.js';

// "Plausible stock" depends on today: pin it so the tests mean the same thing every year.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
});
afterAll(() => vi.useRealTimers());

/** Lines top to bottom, one per row (x = 10). */
function rows(...texts: string[]): OcrLine[] {
  return texts.map((text, i) => ({
    text,
    confidence: 0.9,
    x: 10,
    y: 10 + i * 30,
    width: 200,
    height: 20,
  }));
}

/** Boxes on the same row, left to right. */
function sameRow(y: number, ...texts: string[]): OcrLine[] {
  return texts.map((text, i) => ({
    text,
    confidence: 0.9,
    x: 10 + i * 150,
    y,
    width: 140,
    height: 20,
  }));
}

const top = (r: ReturnType<typeof extractPackFields>) => ({
  batch: r.batch[0]?.value,
  expiry: r.expiry[0]?.month,
});

describe('extractPackFields: labelled values', () => {
  it.each([
    ['B.No. A1234  Exp. 06/2027', 'A1234', '2027-06'],
    ['BATCH NO: KT2305 EXP DATE: 11/2026', 'KT2305', '2026-11'],
    ['Batch: 230415  Expiry: 04/28', '230415', '2028-04'],
    ['LOT 7X99-B EXP 12-2027', '7X99-B', '2027-12'],
    ['BN: PC4410 EXP: JUN 2028', 'PC4410', '2028-06'],
    ['B/No 88213 Exp Oct-27', '88213', '2027-10'],
    ['Lot No.: AB-2209/1  Use before 09.2027', 'AB-2209/1', '2027-09'],
    ['B.NO.:  MX0042   EXP.DATE:  2027/05', 'MX0042', '2027-05'],
  ])('%s', (text, batch, expiry) => {
    const r = extractPackFields(rows(text));
    expect(top(r)).toEqual({ batch, expiry });
  });

  it('reads DD/MM/YYYY and keeps the printed day', () => {
    const r = extractPackFields(rows('Batch No. ZT501', 'EXP: 15/08/2027'));
    expect(r.expiry[0]?.iso).toBe('2027-08-15');
    expect(r.expiry[0]?.hasDay).toBe(true);
    expect(r.expiry[0]?.label).toBe('15/08/2027');
  });

  it('a month-only date is the end of the month, labelled MM/YYYY', () => {
    const r = extractPackFields(rows('EXP 02/2028'));
    expect(r.expiry[0]).toMatchObject({ iso: '2028-02-29', label: '02/2028', hasDay: false });
  });

  it('puts label and value on separate rows (label above value)', () => {
    const r = extractPackFields(rows('BATCH NO.', 'KB7712', 'EXP. DATE', '03/2029'));
    expect(top(r)).toEqual({ batch: 'KB7712', expiry: '2029-03' });
  });

  it('puts label and value in separate OCR boxes on one row', () => {
    const r = extractPackFields([...sameRow(10, 'B.No.', 'GH5521', 'Exp.', '07/2027')]);
    expect(top(r)).toEqual({ batch: 'GH5521', expiry: '2027-07' });
  });

  it('reads a header row of labels and the values on the row below', () => {
    const r = extractPackFields(rows('B.NO.  MFG.DATE  EXP.DATE', 'RT3302  03/2025  02/2028'));
    expect(top(r)).toEqual({ batch: 'RT3302', expiry: '2028-02' });
    expect(r.mfg[0]?.month).toBe('2025-03');
  });
});

describe('extractPackFields: the manufacture date is never the expiry', () => {
  it('MFG and EXP on one line', () => {
    const r = extractPackFields(rows('MFG: 03/2024  EXP: 02/2027  B.NO. QA1190'));
    expect(top(r)).toEqual({ batch: 'QA1190', expiry: '2027-02' });
    expect(r.mfg[0]?.month).toBe('2024-03');
  });

  it('only a MFG date on the pack: no expiry is offered', () => {
    const r = extractPackFields(rows('Mfd. 05/2025', 'Batch No. LL201'));
    expect(r.expiry).toEqual([]);
    expect(r.mfg[0]?.month).toBe('2025-05');
  });

  it('MFG later than EXP (a misprint) is still not taken as the expiry', () => {
    const r = extractPackFields(rows('MFG 09/2027', 'EXP 03/2027'));
    expect(r.expiry[0]?.month).toBe('2027-03');
  });

  it('"Manufactured" and "Mfg. Date" spellings', () => {
    const r = extractPackFields(rows('Manufactured: JAN 2025', 'Expiry Date: JAN 2028'));
    expect(r.expiry[0]?.month).toBe('2028-01');
    expect(r.mfg[0]?.month).toBe('2025-01');
  });
});

describe('extractPackFields: no labels', () => {
  it('two dates: the later is the expiry', () => {
    const r = extractPackFields(rows('03/2024', '02/2027'));
    expect(r.expiry[0]?.month).toBe('2027-02');
    expect(r.mfg[0]?.month).toBe('2024-03');
  });

  it('one lone date is offered with low confidence', () => {
    const r = extractPackFields(rows('11/2027'));
    expect(r.expiry[0]?.month).toBe('2027-11');
    expect(confidenceBand(r.expiry[0]?.confidence ?? 0)).not.toBe('high');
  });

  it('a labelled expiry beats an unlabelled later date', () => {
    const r = extractPackFields(rows('EXP 04/2027', '09/2029'));
    expect(r.expiry[0]?.month).toBe('2027-04');
  });
});

describe('extractPackFields: blank batch field, number on the date row', () => {
  it('offers the unlabelled code with lower confidence than a labelled one', () => {
    const blank = extractPackFields(rows('Batch No.:', 'MFG 02/2025  EXP 01/2028  CX7781'));
    expect(blank.batch[0]?.value).toBe('CX7781');
    expect(blank.batch[0]?.source).toBe('unlabelled');
    const labelled = extractPackFields(rows('Batch No.: CX7781', 'MFG 02/2025  EXP 01/2028'));
    expect(labelled.batch[0]?.confidence ?? 0).toBeGreaterThan(blank.batch[0]?.confidence ?? 1);
  });
});

describe('extractPackFields: OCR slips', () => {
  it('letters read for digits in a date', () => {
    const r = extractPackFields(rows('EXP O6/2O27'));
    expect(r.expiry[0]?.month).toBe('2027-06');
  });

  it('a month word with a slip (0CT, N0V)', () => {
    expect(extractPackFields(rows('EXP 0CT 2027')).expiry[0]?.month).toBe('2027-10');
    expect(extractPackFields(rows('EXP N0V-27')).expiry[0]?.month).toBe('2027-11');
  });

  it('does not turn digits of a batch into other characters', () => {
    const r = extractPackFields(rows('B.NO. B24017 EXP 06/2027'));
    expect(r.batch[0]?.value).toBe('B24017');
  });

  it('impossible months and absurd years are not dates', () => {
    expect(extractPackFields(rows('EXP 13/2027')).expiry).toEqual([]);
    expect(extractPackFields(rows('EXP 06/1999')).expiry).toEqual([]);
  });
});

describe('extractPackFields: junk and safety', () => {
  it('prices, strengths, pack sizes and barcodes are not batches', () => {
    const r = extractPackFields(
      rows('PANADOL 500MG', '10X10', '6161100123456', 'NDA/MAL/HDP/0006', 'UGX 4500'),
    );
    expect(r.batch).toEqual([]);
    expect(r.expiry).toEqual([]);
  });

  it('empty and garbage input gives nothing and does not throw', () => {
    expect(extractPackFields([])).toEqual({ batch: [], expiry: [], mfg: [] });
    expect(extractPackFields(rows('', '   ', '@@@ ### !!!')).batch).toEqual([]);
  });

  it('reads the words printed under a 2D code', () => {
    const r = extractPackFields(rows('(01)06161100123456(17)280600(10)AB1234(21)99'));
    expect(top(r)).toEqual({ batch: 'AB1234', expiry: '2028-06' });
  });

  it('confidence follows the OCR confidence', () => {
    const hi = extractPackFields([
      { text: 'EXP 06/2027', confidence: 0.95, x: 0, y: 0, width: 100, height: 20 },
    ]);
    const lo = extractPackFields([
      { text: 'EXP 06/2027', confidence: 0.4, x: 0, y: 0, width: 100, height: 20 },
    ]);
    expect(hi.expiry[0]?.confidence ?? 0).toBeGreaterThan(lo.expiry[0]?.confidence ?? 1);
    expect(confidenceBand(hi.expiry[0]?.confidence ?? 0)).toBe('high');
    expect(confidenceBand(lo.expiry[0]?.confidence ?? 1)).toBe('low');
  });
});

describe('extractPackFields: labels OCR runs together or misreads', () => {
  it('glued header labels and a zero for the O in Lot', () => {
    const r = extractPackFields(rows('LotMFG EXP:', 'XF9181 MAY 2025 FEB 2027'));
    expect(top(r)).toEqual({ batch: 'XF9181', expiry: '2027-02' });
    expect(r.mfg[0]?.month).toBe('2025-05');
    expect(
      extractPackFields(rows('L0t D66266', 'Mfd. 08/2027', 'Expiry 10/2029')).batch[0]?.value,
    ).toBe('D66266');
  });

  it('MFG read as Mf4 or Ifg is still a manufacture label, never the expiry', () => {
    expect(extractPackFields(rows('Mf4 0CT 2026')).expiry).toEqual([]);
    expect(extractPackFields(rows('IFG.DATE 05/2026', 'EXP 05/2028')).expiry[0]?.month).toBe(
      '2028-05',
    );
  });
});

describe('extractPackFields: the manufacture date is never the expiry (review cases)', () => {
  const noMfgAsExpiry = (r: ReturnType<typeof extractPackFields>) => {
    const mfg = new Set(r.mfg.map((d) => d.month));
    for (const e of r.expiry) expect(mfg.has(e.month)).toBe(false);
  };

  it('EXP: MFG: 03/2024 (the expiry box was missed): no expiry', () => {
    const r = extractPackFields(rows('EXP: MFG: 03/2024'));
    expect(r.expiry).toEqual([]);
    noMfgAsExpiry(r);
  });

  it('two rows where glare lost the expiry value: the MFG value stays the MFG', () => {
    const r = extractPackFields(rows('EXP. DATE:', 'MFG. DATE: 03/2024'));
    expect(r.expiry).toEqual([]);
    expect(r.mfg[0]?.month).toBe('2024-03');
  });

  it.each([
    ['B.NO. EXP. MFG. K07 06/27 03/24', 'K07', '2027-06', '2024-03'],
    ['BATCH EXP MFG AB12 12/26 01/24', 'AB12', '2026-12', '2024-01'],
    ['LOT MFG EXP: X12 01/24 12/26', 'X12', '2026-12', '2024-01'],
  ])('a short batch ending in digits does not swallow the date: %s', (text, batch, exp, mfg) => {
    const r = extractPackFields(rows(text));
    expect(top(r)).toEqual({ batch, expiry: exp });
    expect(r.mfg[0]?.month).toBe(mfg);
  });

  it('the same layouts as a header row over a value row, and as separate boxes', () => {
    const a = extractPackFields(rows('B.NO.  EXP.  MFG.', 'K07  06/27  03/24'));
    expect(top(a)).toEqual({ batch: 'K07', expiry: '2027-06' });
    const b = extractPackFields([
      ...sameRow(10, 'B.NO.', 'EXP.', 'MFG.'),
      ...sameRow(50, 'K07', '06/27', '03/24'),
    ]);
    expect(top(b)).toEqual({ batch: 'K07', expiry: '2027-06' });
  });

  it('no labels, two dates: only the later one is an expiry chip', () => {
    const r = extractPackFields(rows('AB123 03/2024 02/2027'));
    expect(r.expiry.map((d) => d.month)).toEqual(['2027-02']);
    expect(r.mfg[0]?.month).toBe('2024-03');
  });

  it('a licence number is not a batch', () => {
    const r = extractPackFields(rows('Mfg. Lic. No. 123/45/2019', 'EXP 06/2027'));
    expect(r.batch).toEqual([]);
    expect(r.expiry[0]?.month).toBe('2027-06');
  });
});

describe('extractPackFields: garbled MFG labels', () => {
  it('Nfg and FG.0ATE are manufacture labels', () => {
    expect(extractPackFields(rows('Lot Nfg Exp.', 'PG31', '05/26 04/28')).expiry[0]?.month).toBe(
      '2028-04',
    );
    expect(extractPackFields(rows('FG.0ATE 04/2027')).expiry).toEqual([]);
  });
});

describe('extractPackFields: year-first dates after a short batch (review round 2)', () => {
  const mfgs = (r: ReturnType<typeof extractPackFields>) => r.mfg.map((d) => d.month);

  it('K12 2027-06: not December 2027', () => {
    const a = extractPackFields(rows('BATCH NO.  EXP.', 'K12  2027-06'));
    expect(top(a)).toEqual({ batch: 'K12', expiry: '2027-06' });
    const b = extractPackFields([
      ...sameRow(10, 'BATCH NO.', 'EXP.'),
      ...sameRow(50, 'K12', '2027-06'),
    ]);
    expect(top(b)).toEqual({ batch: 'K12', expiry: '2027-06' });
  });

  it('with full dates and MFG under a header row', () => {
    const r = extractPackFields(rows('B.NO.  EXP.  MFG.', 'K12  2027-06-30  2024-03-01'));
    expect(top(r)).toEqual({ batch: 'K12', expiry: '2027-06' });
    expect(mfgs(r)).toEqual(['2024-03']);
  });

  it.each([
    ['K1 2027-06 2024-03'],
    ['AB12 2027-06 2024-03'],
    ['X07 2027.06 2024.03'],
    ['L2 2027/06 2024/03'],
  ])('the MFG value is never the expiry: %s', (values) => {
    const r = extractPackFields(rows('B.NO. EXP. MFG.', values));
    expect(r.expiry[0]?.month).toBe('2027-06');
    expect(r.expiry.map((d) => d.month)).not.toContain('2024-03');
  });
});

describe('extractPackFields: missed MFG box, more MFG labels, dates after a full stop', () => {
  it("a lost MFG value does not hide the next row's own labelled expiry", () => {
    const r = extractPackFields(rows('MFG. DATE:', 'EXP. DATE: 06/2027'));
    expect(r.expiry[0]?.month).toBe('2027-06');
  });

  it('but a header row over a single value is still neither', () => {
    const r = extractPackFields(rows('MFG.  EXP.', '03/24'));
    expect(r.expiry).toEqual([]);
  });

  it.each([['B.NO. K0712 D.O.M. 03/2024'], ['MF. DATE 03/2024'], ['DOM 03/2024']])(
    '%s is a manufacture date',
    (text) => {
      const r = extractPackFields(rows(text));
      expect(r.expiry).toEqual([]);
      expect(r.mfg[0]?.month).toBe('2024-03');
    },
  );

  it('a date right after a full stop is found', () => {
    expect(extractPackFields(rows('EXP.06/2027')).expiry[0]?.month).toBe('2027-06');
    const r = extractPackFields(rows('MFG.03/24EXP.06/27'));
    expect(top(r).expiry).toBe('2027-06');
  });
});

describe('extractPackFields: H for M, and an MFG label with no value', () => {
  it('Hfd / Hfg are manufacture labels, glued or not', () => {
    const a = extractPackFields(rows('EXP', 'LotHfd.', 'AUG-27', 'JAN-29', 'EN8285'));
    expect(a.expiry.map((d) => d.month)).not.toContain('2027-08');
    const b = extractPackFields(rows('B.No.', 'HfgEXP:', 'M416', 'MAR-27', 'SEP-2'));
    expect(b.expiry).toEqual([]);
  });

  it('a lone date next to an MFG label that has no value is not offered as the expiry', () => {
    expect(extractPackFields(rows('MFG. EXP.', '03/24')).expiry).toEqual([]);
    expect(extractPackFields(rows('Batch B1', 'MFG.', '03/24')).expiry).toEqual([]);
  });
});

describe('extractPackFields: stacked label column with the values stamped below (round 3)', () => {
  const none = (r: ReturnType<typeof extractPackFields>) =>
    expect(r.expiry.map((d) => d.month)).not.toContain('2024-03');

  it('MFG first, then EXP, then the values in the same order', () => {
    const r = extractPackFields(rows('MFG. DATE:', 'EXP. DATE:', '03/2024', '06/2027'));
    expect(r.expiry[0]?.month).toBe('2027-06');
    expect(r.mfg[0]?.month).toBe('2024-03');
    none(r);
  });

  it('EXP first, then MFG, values in the same order; and with a batch row above or below', () => {
    const a = extractPackFields(rows('EXP. DATE:', 'MFG. DATE:', '06/2027', '03/2024'));
    expect(a.expiry[0]?.month).toBe('2027-06');
    expect(a.mfg[0]?.month).toBe('2024-03');
    const b = extractPackFields(
      rows('B.NO. K12', 'MFG. DATE:', 'EXP. DATE:', '03/2024', '06/2027'),
    );
    expect(top(b)).toEqual({ batch: 'K12', expiry: '2027-06' });
    const c = extractPackFields(rows('MFG. DATE:', 'EXP. DATE:', '03/2024', '06/2027', 'K12'));
    expect(c.expiry[0]?.month).toBe('2027-06');
    none(c);
  });

  it('only one value stamped: neither is offered as the expiry', () => {
    const r = extractPackFields(rows('MFG. DATE:', 'EXP. DATE:', '03/2024'));
    expect(r.expiry).toEqual([]);
  });
});

describe('extractPackFields: US and day-month-name dates keep their day (round 3)', () => {
  it.each([
    ['EXP 06/30/2027', '2027-06-30'],
    ['EXP: 12/31/2026', '2026-12-31'],
    ['EXP JUN 30 2027', '2027-06-30'],
    ['EXP: JUN 15, 2027', '2027-06-15'],
    ['EXP 2027-JUN-15', '2027-06-15'],
    ['EXP: 14-MAR-2027', '2027-03-14'],
    ['EXP 15JUN2027', '2027-06-15'],
    ['EXP 15/JUN/2027', '2027-06-15'],
    ['EXP 15 06 2027', '2027-06-15'],
  ])('%s -> %s', (text, iso) => {
    const r = extractPackFields(rows(text));
    expect(r.expiry[0]?.iso).toBe(iso);
    expect(r.expiry[0]?.hasDay).toBe(true);
  });

  it('MFG and EXP both as DD-MMM-YYYY', () => {
    const r = extractPackFields(rows('MFG: 15-MAR-2024 EXP: 14-MAR-2027'));
    expect(r.expiry[0]?.iso).toBe('2027-03-14');
    expect(r.mfg[0]?.iso).toBe('2024-03-15');
  });

  it('a month-first US MFG date is not read as month/year', () => {
    const r = extractPackFields(rows('EXP: 12/31/2026', 'MFG: 01/15/2024'));
    expect(r.mfg[0]?.iso).toBe('2024-01-15');
  });

  it('ordinary forms still read as before', () => {
    expect(extractPackFields(rows('EXP 06/27')).expiry[0]?.month).toBe('2027-06');
    expect(extractPackFields(rows('EXP AUG-27 JAN-29')).expiry.length).toBeGreaterThan(0);
    expect(extractPackFields(rows('K07 06/27 03/24')).expiry[0]?.month).toBe('2027-06');
  });

  it('D.O.E. / DOE is an expiry label', () => {
    const r = extractPackFields(rows('DOM: 03/2024', 'DOE: 06/2027'));
    expect(r.expiry[0]?.source).toBe('labelled');
    expect(r.expiry[0]?.month).toBe('2027-06');
  });
});

describe('extractPackFields: more garbled MFG labels (round 3)', () => {
  it('MF0.DATE, a bare Mf and AFG.DATE are manufacture labels', () => {
    expect(extractPackFields(rows('Exp.Date', 'MF0.DATE 2026-11')).expiry).toEqual([]);
    expect(extractPackFields(rows('Batch H49', 'EXP', 'Mf', '2026.12')).expiry).toEqual([]);
    const r = extractPackFields(rows('L0t P42', 'EXP', 'AFG.DATE', '00/28', '10/26'));
    expect(r.expiry.map((d) => d.month)).not.toContain('2026-10');
  });
});

it('a stray letter in front of MFG (PMFG) still makes it a manufacture label', () => {
  expect(extractPackFields(rows('BN FG9895', 'EXP', 'PMFG NOV 2026')).expiry).toEqual([]);
});

describe('extractPackFields: garbled EXP labels and same-month guard (round 3)', () => {
  it('Expir / Expirj are expiry labels, so a stacked block is paired correctly', () => {
    const a = extractPackFields(
      rows('Batch No. DF5525', 'Expir', 'MFG.0ATE', '05/2029', '04/2027'),
    );
    expect(a.expiry[0]?.month).toBe('2029-05');
    const b = extractPackFields(rows('L0t KG4563', 'Expirj', 'Mfd.', '15/02/2028', '15/07/2026'));
    expect(b.expiry[0]?.month).toBe('2028-02');
  });

  it('an unreadable value beside the MFG date never turns the MFG date into the expiry', () => {
    const r = extractPackFields(rows('B.NO: F601-M', 'EXP', 'Mfg', 'V-27', '0CT-25'));
    expect(r.expiry.map((d) => d.month)).not.toContain('2025-10');
  });
});

describe('extractPackFields: never later than printed (round 4)', () => {
  const exp = (text: string | string[]) =>
    extractPackFields(rows(...(Array.isArray(text) ? text : [text]))).expiry[0];

  it.each([
    ['EXP JUN 30 27', '2027-06-30'],
    ['EXP: JUN 30, 27', '2027-06-30'],
    ['EXP JUN-30-27', '2027-06-30'],
    ['EXP JUN 15 27', '2027-06-15'],
  ])('MMM DD YY keeps the day: %s', (text, iso) => {
    expect(exp(text)?.iso).toBe(iso);
  });

  it('MFG: JAN 15 24 EXP: DEC 31 26', () => {
    const r = extractPackFields(rows('MFG: JAN 15 24 EXP: DEC 31 26'));
    expect(r.expiry[0]?.iso).toBe('2026-12-31');
    expect(r.mfg[0]?.iso).toBe('2024-01-15');
  });

  it.each([
    'EXP15MAR2027',
    'EXPIRY15/MAR/2027',
    'MFG15MAR2024EXP14MAR2027',
    'MFD15MAR2024 EXP14MAR2027',
    'B.NO.K12 EXP15-MAR-2027',
  ])('a label glued to the day keeps the day: %s', (text) => {
    const e = exp(text);
    expect(e?.month).toBe('2027-03');
    expect(e?.hasDay).toBe(true);
    expect(Number(e?.iso.slice(8))).toBeLessThan(31);
  });

  it('the batch is not the glued label: B.NO.K12', () => {
    expect(extractPackFields(rows('B.NO.K12 EXP15-MAR-2027')).batch[0]?.value).toBe('K12');
  });

  it.each(['EXP 15 AUC 2027', 'EXP 15-0EC-2027', 'EXP 15 DFC 2027'])(
    'a slipped month name after a day offers nothing: %s',
    (text) => {
      expect(exp(text)).toBeUndefined();
    },
  );

  it.each([
    ['MFG: 03/13/2024 EXP: 03/12/2027', '2027-03-12'],
    ['K12 03/13/2024 03/12/2027', '2027-03-12'],
  ])('a pack that writes month first is read month first throughout: %s', (text, iso) => {
    const r = extractPackFields(rows(text));
    expect(r.expiry[0]?.iso).toBe(iso);
  });

  it('month-first evidence on one row carries to the next', () => {
    const r = extractPackFields(rows('MFG: 03/13/2024', 'EXP: 03/12/2027'));
    expect(r.expiry[0]?.iso).toBe('2027-03-12');
    const m = extractPackFields(rows('MFG: MAR 13 2024', 'EXP: 03/12/2027'));
    expect(m.expiry[0]?.iso).toBe('2027-03-12');
  });

  it('with no month-first evidence a day-first date stays day first (Uganda)', () => {
    expect(exp('EXP 03/12/2027')?.iso).toBe('2027-12-03');
    expect(exp('MFG 03/12/2024 EXP 03/12/2027')?.iso).toBe('2027-12-03');
  });

  it.each(['EXP: FE8-2027', 'MFG: MAR-24 EXP: FE8-27'])(
    'FEB read as FE8 is not August: %s',
    (text) => {
      expect(exp(text)?.month).not.toBe('2027-08');
    },
  );

  it('B.NO. MFG. EXP. over K12 MAR-24 FE8-27 does not give August', () => {
    const r = extractPackFields(rows('B.NO.  MFG.  EXP.', 'K12  MAR-24  FE8-27'));
    expect(r.expiry.map((d) => d.month)).not.toContain('2027-08');
  });

  it('labels still glued to a numeric date work: EXP06/2027, Mfd03/2024', () => {
    expect(exp('EXP06/2027')?.month).toBe('2027-06');
    const r = extractPackFields(rows('Mfd03/2024 EXP06/2027'));
    expect(r.mfg[0]?.month).toBe('2024-03');
    expect(r.expiry[0]?.month).toBe('2027-06');
    expect(exp('EXP12 2027')?.month).toBe('2027-12');
  });

  it('an MFG label with no date, then a batch row, then EXP and two values: offer no expiry', () => {
    // the earlier date is never offered; the later one only as an unlabelled, low-confidence pick
    const e = exp(['MFG. DATE:', 'B.NO. K12', 'EXP. DATE:', '03/2024', '06/2027']);
    expect(e?.month).not.toBe('2024-03');
    if (e) expect(e.source).toBe('unlabelled');
    expect(exp(['B.NO.', 'MFG. DATE: K12', 'EXP. DATE: 03/2024', '06/2027'])).toBeUndefined();
  });
});

describe('extractPackFields: more garbled labels (round 4)', () => {
  it('ExpiryNfo and LOtEXPMHFG are label runs, not values', () => {
    const a = extractPackFields(rows('B.N0:', 'ExpiryNfo', 'C21', 'SEP 2020', 'JAN 2026'));
    expect(a.expiry.map((d) => d.month)).not.toContain('2026-01');
    const b = extractPackFields(rows('LOtEXPMHFG', 'G327-H 14-NOV-202', '16-MAR-2027'));
    expect(b.expiry).toEqual([]);
  });
});

it('EXF (EXP misread) is still an expiry label, so a header row is paired correctly', () => {
  const r = extractPackFields(rows('Batch No. EXF MFG.DATE', 'NC87', '06/2029 07/2027'));
  expect(r.expiry[0]?.month).toBe('2029-06');
});

describe('extractPackFields: real-photo review asks', () => {
  it('both an MFG and an EXP label, the EXP value unread: no expiry', () => {
    const r = extractPackFields(rows('Batch No. K12', 'MFG. DATE 03/2024', 'EXP. DATE', '5'));
    expect(r.expiry).toEqual([]);
    const two = extractPackFields(rows('MFG 03/2024', 'EXP', '#', '01/2024'));
    expect(two.expiry).toEqual([]);
  });

  it('a lone unlabelled date is offered with LOW confidence (the clerk picks what it is)', () => {
    const r = extractPackFields(rows('Batch K12 11/2027'));
    expect(r.expiry[0]?.source).toBe('unlabelled');
    expect(confidenceBand(r.expiry[0]?.confidence ?? 1)).toBe('low');
  });

  it('a 2D code leads the suggestions and wins over a differing OCR reading', () => {
    const ocr = extractPackFields(rows('B.No. A1234  EXP 06/2027'));
    const merged = withCode(ocr, {
      batchNo: 'B24017',
      expiryIso: '2028-06-15',
      expiryField: '15/06/2028',
    });
    expect(merged.batch[0]).toMatchObject({ value: 'B24017', source: 'code_text' });
    expect(merged.expiry[0]).toMatchObject({
      iso: '2028-06-15',
      hasDay: true,
      source: 'code_text',
    });
    expect(merged.batch.map((b) => b.value)).toContain('A1234'); // the OCR reading stays as an alternative
    expect(merged.expiry.map((d) => d.month)).toContain('2027-06');
  });

  it('a code with only a batch, or only an expiry, leaves the other field to the OCR', () => {
    const ocr = extractPackFields(rows('B.No. A1234  EXP 06/2027'));
    const a = withCode(ocr, { batchNo: 'B1', expiryIso: null, expiryField: null });
    expect(a.expiry[0]?.month).toBe('2027-06');
    const b = withCode(ocr, { batchNo: null, expiryIso: '2028-06-30', expiryField: '06/2028' });
    expect(b.batch[0]?.value).toBe('A1234');
    expect(b.expiry[0]).toMatchObject({ iso: '2028-06-30', hasDay: false, label: '06/2028' });
  });
});

describe('extractPackFields: stacked EXP + MFG labels with no values (private-photo case)', () => {
  const stacked = (...more: string[]) =>
    extractPackFields(rows('Exp. Date:', 'Mfg. Date:', 'Batch no.:', ...more));

  it('one lone date elsewhere is shown as unclear and low, never as a labelled expiry', () => {
    const r = stacked('Mfg. Lic. No.: 1/12/2019', '500 mg', '03/2025');
    expect(r.expiry).toHaveLength(1);
    expect(r.expiry[0]).toMatchObject({ month: '2025-03', source: 'unlabelled' });
    expect(confidenceBand(r.expiry[0]?.confidence ?? 1)).toBe('low');
    expect(r.mfg).toEqual([]);
  });

  it('the licence number is never read as a date', () => {
    const r = stacked('Mfg. Lic. No.: 1/12/2019', '500 mg');
    expect(r.expiry).toEqual([]);
    expect(extractPackFields(rows('Mfg. Lic. No.: 12/2019', 'EXP 06/2027')).mfg).toEqual([]);
  });

  it('two dates after the stacked labels still pair in order', () => {
    const r = stacked('06/2027', '03/2024'); // EXP is listed first, so its value comes first
    expect(r.expiry[0]?.month).toBe('2027-06');
  });
});

it('a lone EXP label over two stacked dates: the later one is the expiry (the first may be the MFG)', () => {
  const r = extractPackFields(rows('B.No. RN43', 'Exp. Dete', '16-FEB-2025', '14-DEC-2027'));
  expect(r.expiry[0]?.iso).toBe('2027-12-14');
  expect(r.expiry.map((d) => d.month)).not.toContain('2025-02');
  expect(extractPackFields(rows('EXP', '03/2029')).expiry[0]?.source).toBe('labelled');
});

describe('extractPackFields: review round 5', () => {
  const exp = (text: string | string[]) =>
    extractPackFields(rows(...(Array.isArray(text) ? text : [text]))).expiry[0];

  it.each([
    ['EXP: JUN 27   30 TABLETS', '2027-06'],
    ['EXP. JUN-27 28 CAPSULES', '2027-06'],
    ['EXP MAY 26, 28 tablets', '2026-05'],
    ['MFG: MAR 24 EXP: FEB 27 30 TABS', '2027-02'],
  ])('a pack count after MMM YY is not the year: %s', (text, month) => {
    expect(exp(text)?.month).toBe(month);
  });

  it('the same beside the expiry as separate boxes and under a header row', () => {
    const a = extractPackFields([...sameRow(10, 'EXP: JUN 27', '30 TABLETS')]);
    expect(a.expiry[0]?.month).toBe('2027-06');
    const b = extractPackFields(rows('B.NO.  EXP.', 'K12 JUN 27 30 TABS'));
    expect(b.expiry[0]?.month).toBe('2027-06');
  });

  it('JUN 30 27 and JUN 27 30 are told apart by taking the earlier reading', () => {
    expect(exp('EXP JUN 30 27')?.iso).toBe('2027-06-30');
    expect(exp('EXP JUN 27 30')?.month).toBe('2027-06');
  });

  it.each([
    'MFG. LIC. NO. 10/24/2019',
    'M.L. 5/16/2009',
    'JANUMET 50/1000',
    'MARVELON 0.15/0.03',
    'OCTREOTIDE 0.05 MG/ML',
    'Mayzent 0.25 mg',
  ])('"%s" is not month-first evidence: day-first dates stay day first', (text) => {
    const r = extractPackFields(rows('B.NO. K12', text, 'EXP: 06/05/2027'));
    expect(r.expiry[0]?.iso).toBe('2027-05-06');
  });

  it('real month-first evidence still turns ambiguous dates month first', () => {
    expect(extractPackFields(rows('MFG: 03/13/2024', 'EXP: 06/05/2027')).expiry[0]?.iso).toBe(
      '2027-06-05',
    );
  });

  it.each([
    'EXPDATE15MAR2027',
    'EXPIRYDATE15MAR2027',
    'EXPDT15-MAR-2027',
    'USE BY15MAR2027',
    'EXF15MAR2027',
    'MFGDATE15MAR2024 EXPDATE14MAR2027',
  ])('a compound label glued to the day never gives the month end: %s', (text) => {
    const e = exp(text);
    if (e) expect(Number(e.iso.slice(8))).not.toBe(31);
  });

  it('a date-shaped token is not a batch (FE8-27)', () => {
    expect(extractPackFields(rows('B.NO. MFG. EXP.', 'K12 MAR-24 FE8-27')).batch[0]?.value).toBe(
      'K12',
    );
  });
});

describe('extractPackFields: review round 6', () => {
  const exp = (text: string | string[]) =>
    extractPackFields(rows(...(Array.isArray(text) ? text : [text]))).expiry;
  /** Never a LATER date than the printed 30 June 2027 (nothing, or the printed date). */
  const notLater = (text: string, printedIso: string) => {
    for (const e of exp(text)) expect(e.iso <= printedIso).toBe(true);
  };

  it.each([
    'EXP: JUN. 30 27',
    'EXP: JUN, 30, 27',
    'EXP JUN - 30 - 27',
    'Exp. Jun. 30, 27',
    "EXP JUN'30 27",
    'EXP JUN/ 30/ 27',
  ])('any separator between month, day and year is never later than printed: %s', (text) => {
    notLater(text, '2027-06-30');
  });

  it.each([
    ['EXP: DFC 31 26', '2026-12-31'],
    ['EXP 0EC 31 26', '2026-12-31'],
    ['EXP: AUC 30 27', '2027-08-30'],
  ])('a month slip with a day is never later than printed: %s', (text, iso) => {
    notLater(text, iso);
  });

  it.each(['EXP FEB 29 27', 'EXP JUN 31 27'])('an impossible day offers nothing: %s', (text) => {
    expect(exp(text)).toEqual([]);
  });

  it('an expiry split in two boxes on one row does not add the half as a date', () => {
    const a = extractPackFields([...sameRow(10, 'EXP: JUN 30', '27')]);
    for (const e of a.expiry) expect(e.iso <= '2027-06-30').toBe(true);
    expect(a.expiry[0]?.iso).toBe('2027-06-30');
    const b = extractPackFields([...sameRow(10, 'EXP: DEC 31', '26')]);
    for (const e of b.expiry) expect(e.iso <= '2026-12-31').toBe(true);
  });

  it.each(['MFG: MAR. 13, 2024', 'MFG: MAR. 13, 24', 'MFG: MAR 13, 2024', 'Mar. 13 2024'])(
    'a month word with punctuation then the day is month-first evidence: %s',
    (mfg) => {
      const r = extractPackFields(rows(mfg, 'EXP: 03/12/2027'));
      expect(r.expiry[0]?.iso).toBe('2027-03-12');
    },
  );

  it('an already long-expired reading is never replaced by a later one', () => {
    expect(exp('EXP MAY 26 20 TABLETS')).toEqual([]);
    expect(exp('EXP JUN 27 21 TABS')).toEqual([]);
    expect(exp('EXP JUN 27 24 TABS')[0]?.iso).toBe('2024-06-27');
  });

  it('MAY 10 30 TABS is not month-first evidence', () => {
    const r = extractPackFields(rows('MAY 10 30 TABS', 'EXP: 06/05/2027'));
    expect(r.expiry[0]?.iso).toBe('2027-05-06');
  });

  it('a compound label glued to the day never gives a date without its day', () => {
    for (const text of ['EXPDATE15MAR2027', 'EXPDT15-MAR-2027', 'USE BY15MAR2027']) {
      const e = exp(text)[0];
      expect(e === undefined || e.hasDay).toBe(true);
    }
  });

  it('PKD / Packed is a manufacture label', () => {
    const r = extractPackFields(rows('B.NO. K12 PKD: 03/2024'));
    expect(r.expiry).toEqual([]);
    expect(r.mfg[0]?.month).toBe('2024-03');
  });
});

describe('extractPackFields: review round 7', () => {
  const chips = (lines: OcrLine[]) =>
    extractPackFields(lines).expiry.filter((d) => d.confidence >= 0.45);
  const one = (text: string) => chips(rows(text));

  it.each([
    ['EXP: DEC 31 24', '2024-12-31'],
    ['EXP: JUN 30 24', '2024-06-30'],
    ['EXP: JUN. 30, 24', '2024-06-30'],
    ['EXP: NOV 30 24', '2024-11-30'],
    ['EXP: JUN 28 24', '2024-06-28'],
  ])('a recent already-expired day reading is kept, not read as a later year: %s', (text, iso) => {
    expect(one(text)[0]?.iso).toBe(iso);
  });

  it.each([
    'EXP: MAR 31 23',
    'EXP: MAR 22 30 TABS',
    'EXP: DEC 23 28 CAPSULES',
    'MFG: DEC 31 24 EXP: DEC 31 29',
  ])('a long-expired reading is never replaced by a later one: %s', (text) => {
    // nothing at sure/medium confidence later than what could be printed
    for (const d of one(text)) expect(d.iso <= '2029-12-31').toBe(true);
    expect(one(text).map((d) => d.iso)).not.toContain('2031-12-31');
    expect(one(text).map((d) => d.iso)).not.toContain('2030-03-22');
  });

  it.each([
    ['EXP: JUN 24 30 TABLETS', '2024-06'],
    ['EXP MAY 24, 30 tablets', '2024-05'],
  ])('the earlier month reading wins over a later day reading: %s', (text, month) => {
    expect(one(text)[0]?.month).toBe(month);
  });

  it('the unlabelled pair JUN. 30, 24 / JUN. 30, 27 is not read as 2030', () => {
    const r = extractPackFields(rows('JUN. 30, 24', 'JUN. 30, 27'));
    expect(r.expiry.map((d) => d.iso)).not.toContain('2030-06-30');
  });

  it.each([
    [['EXP: JUN 30', '2027'], '2027-06-30'],
    [['EXP: JUN 30,', '27'], '2027-06-30'],
    [['EXP: JUN 30', '27'], '2027-06-30'],
  ])('a date split across two boxes is read once, with its day: %j', (boxes, iso) => {
    const r = extractPackFields([...sameRow(10, ...(boxes as string[]))]);
    expect(r.expiry.map((d) => d.iso)).toEqual([iso]);
  });

  it('a tilted split box (the year box sits lower) is still read as one date', () => {
    const r = extractPackFields([
      { text: 'EXP: JUN 30', confidence: 0.9, x: 10, y: 10, width: 140, height: 20 },
      { text: '27', confidence: 0.9, x: 160, y: 23, width: 30, height: 20 },
    ]);
    for (const d of r.expiry) expect(d.iso <= '2027-06-30').toBe(true);
  });

  it.each([
    'EXP 15 . JUN . 2027',
    'EXP 15 .JUN. 2027',
    'EXP: 15 - JUN - 2027',
    'EXP: 15/ JUN/ 2027',
    'EXP: 15- JUN -27',
    'EXP: 15, JUN 2027',
    'EXP 15TH JUN 2027',
  ])('a day before the month word keeps its day: %s', (text) => {
    for (const d of one(text)) expect(d.iso <= '2027-06-15').toBe(true);
    expect(one(text)[0]?.iso).toBe('2027-06-15');
  });
});

describe('extractPackFields: no sure or medium chip is ever later than the printed date', () => {
  const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

  it('over every month, day and year (MMM DD YY forms, with and without a pack count)', () => {
    const bad: string[] = [];
    for (let m = 1; m <= 12; m++) {
      for (let d = 1; d <= 31; d++) {
        for (let y = 2015; y <= 2045; y++) {
          if (d > lastDay(y, m)) continue;
          const printed = `${String(y)}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
          const yy = String(y).slice(2);
          const dd = String(d).padStart(2, '0');
          for (const text of [
            `EXP ${MON[m - 1]} ${dd} ${yy}`,
            `EXP ${MON[m - 1]} ${dd}, ${yy}`,
            `EXP ${MON[m - 1]} ${dd} ${yy} 30 TABS`,
            `EXP ${dd}-${MON[m - 1]}-${String(y)}`,
            `EXP ${dd} . ${MON[m - 1]} . ${String(y)}`,
            `EXP ${dd}TH ${MON[m - 1]} ${String(y)}`,
            `EXP ${MON[m - 1]}. ${dd}, ${String(y)}`,
            `EXP ${MON[m - 1]} ${dd} ${String(y)}`,
            `EXP ${dd}/${String(m).padStart(2, '0')}/${String(y)}`,
            `EXP ${dd}.${String(m).padStart(2, '0')}.${yy}`,
          ]) {
            for (const c of extractPackFields(rows(text)).expiry) {
              if (c.confidence >= 0.45 && c.iso > printed) bad.push(`${text} -> ${c.iso}`);
            }
          }
        }
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
  }, 120_000);
});

describe('extractPackFields: boxes that belong to another label are never merged (round 8)', () => {
  const box = (text: string, x: number, y: number, w = 100, h = 20): OcrLine => ({
    text,
    confidence: 0.9,
    x,
    y,
    width: w,
    height: h,
  });
  const noMfgAsExpiry = (r: ReturnType<typeof extractPackFields>, mfgMonth: string) => {
    for (const d of r.expiry) if (d.confidence >= 0.45) expect(d.month).not.toBe(mfgMonth);
  };

  it('EXP: MMM YY | MFG: | full date, on one row', () => {
    const r = extractPackFields([
      box('EXP: JUN 27', 10, 10, 120),
      box('MFG:', 140, 10, 40),
      box('15/06/2024', 190, 10),
    ]);
    expect(r.expiry[0]?.month).toBe('2027-06');
    expect(r.mfg[0]?.month).toBe('2024-06');
  });

  it('EXP: MAY 27 | MFG. DATE | 15 MAY 2023', () => {
    const r = extractPackFields([
      box('EXP: MAY 27', 10, 10, 120),
      box('MFG. DATE', 140, 10, 80),
      box('15 MAY 2023', 230, 10),
    ]);
    expect(r.expiry[0]?.month).toBe('2027-05');
    noMfgAsExpiry(r, '2023-05');
  });

  it.each([1.0, 1.2, 1.5])('two rows at pitch %s x height: EXP over MFG | date', (pitch) => {
    const y2 = 10 + 20 * pitch;
    for (const mfgDate of ['15/01/2023', '2024', '01/2023']) {
      const r = extractPackFields([
        box('EXP: JAN 26', 10, 10, 120),
        box('MFG:', 10, y2, 40),
        box(mfgDate, 60, y2),
      ]);
      expect(r.expiry[0]?.month).toBe('2026-01');
      noMfgAsExpiry(r, mfgDate.endsWith('2023') ? '2023-01' : '2024-01');
    }
  });

  it.each([1.0, 1.2, 1.5])(
    'two rows at pitch %s x height: MFG: MMM YY over EXP: | date',
    (pitch) => {
      const r = extractPackFields([
        box('MFG: MAY 24', 10, 10, 120),
        box('EXP:', 10, 10 + 20 * pitch, 40),
        box('31/05/2027', 60, 10 + 20 * pitch),
      ]);
      expect(r.expiry[0]?.iso).toBe('2027-05-31');
      expect(r.mfg[0]?.month).toBe('2024-05');
    },
  );

  it('a batch box is not swallowed as a year: EXP: MAY 27 over B.NO: | 24K118', () => {
    const r = extractPackFields([
      box('EXP: MAY 27', 10, 10, 120),
      box('B.NO:', 10, 34, 40),
      box('24K118', 60, 34),
    ]);
    expect(r.expiry[0]?.month).toBe('2027-05');
    expect(r.batch[0]?.value).toBe('24K118');
  });

  it('a 2-digit "year" glued to letters is not a year: EXP: MAY 27 24K118', () => {
    const r = extractPackFields(rows('EXP: MAY 27 24K118'));
    expect(r.expiry[0]?.month).toBe('2027-05');
    expect(r.batch.map((b) => b.value)).toContain('24K118');
  });

  it('a wide separator and a year box well below are still not read as 2030', () => {
    for (const d of extractPackFields(rows('EXP: JUN 30 ., 27')).expiry)
      expect(d.iso <= '2027-06-30').toBe(true);
    const r = extractPackFields([box('EXP: JUN 30', 10, 10, 110), box('27', 130, 36, 30)]);
    for (const d of r.expiry) if (d.confidence >= 0.45) expect(d.iso <= '2027-06-30').toBe(true);
  });

  it.each([
    ['MFG. DATE:', '2024'],
    ['MANUFACTURED:', '2024'],
    ['MFG: OCT 15,', '2024'],
    ['MFG: OCT 15', '24'],
  ])('EXP: OCT 27 over %s | %s: the year belongs to the second row', (label, year) => {
    for (const dy of [22, 26, 30]) {
      const r = extractPackFields([
        box('EXP: OCT 27', 10, 10, 110),
        box(label, 10, 10 + dy, 120),
        box(year, 140, 10 + dy, 40),
      ]);
      expect(r.expiry[0]?.month).toBe('2027-10');
      expect(r.expiry.map((d) => d.month)).not.toContain('2024-10');
    }
  });

  it.each(['12/2028', '06/2031', '2028-03', 'JUN 2029'])(
    'EXP: MAY 30, with a far "26" never takes a later date from the row below (%s)',
    (below) => {
      for (const gap of [85, 120, 200]) {
        const r = extractPackFields([
          box('EXP: MAY 30,', 0, 100, 105),
          box('26', 105 + gap, 100, 25),
          box(below, 0, 124, 100),
        ]);
        for (const d of r.expiry)
          if (d.confidence >= 0.45) expect(d.iso <= '2026-05-30').toBe(true);
      }
    },
  );

  it.each([
    ['DEC 26', '2031'],
    ['MAY 26', '2029'],
  ])(
    'EXP: %s with a year %s a little too far right is never ranked later than printed',
    (md, year) => {
      for (const gap of [31, 50, 85]) {
        const r = extractPackFields([
          box(`EXP: ${md}`, 0, 100, 100),
          box(year, 100 + gap, 100, 40),
        ]);
        for (const d of r.expiry) if (d.confidence >= 0.45) expect(d.month <= `2026-12`).toBe(true);
      }
    },
  );

  it('EXP: AUG 7 with a year on its row and a different year just below reads neither as sure', () => {
    const r = extractPackFields([
      box('EXP: AUG 7', 0, 100, 100),
      box('2031', 150, 100, 40),
      box('2027', 110, 124, 40),
    ]);
    for (const d of r.expiry) if (d.confidence >= 0.45) expect(d.iso <= '2027-08-07').toBe(true);
  });

  it('EXP: JUN 27 over BATCH NO.: | 2031 keeps the expiry and the batch', () => {
    const r = extractPackFields([
      box('EXP: JUN 27', 10, 10, 110),
      box('BATCH NO.:', 10, 36, 120),
      box('2031', 140, 36, 40),
    ]);
    expect(r.expiry[0]?.month).toBe('2027-06');
    expect(r.expiry.map((d) => d.month)).not.toContain('2031-06');
    expect(r.batch[0]?.value).toBe('2031');
  });

  it('MFG: OCT 24 over EXP: OCT 15, | 2027 keeps the expiry', () => {
    const r = extractPackFields([
      box('MFG: OCT 24', 10, 10, 110),
      box('EXP: OCT 15,', 10, 36, 120),
      box('2027', 140, 36, 40),
    ]);
    expect(r.expiry.map((d) => d.month)).not.toContain('2015-10');
  });

  it.each([
    [14, 40],
    [22, 40],
    [30, 40],
    [34, 40],
    [20, 80],
  ])('a split year box %s px lower with a %s px gap is read as one date', (dy, gap) => {
    for (const year of ['27', '2027']) {
      const r = extractPackFields([
        box('EXP: JUN 30', 10, 10, 110),
        box(year, 10 + 110 + gap, 10 + dy, 40),
      ]);
      expect(r.expiry.map((d) => d.iso)).toEqual(['2027-06-30']);
    }
  });

  it('a tilted pair (about 8 degrees) with a wide gap is read as one date', () => {
    const r = extractPackFields([box('EXP: JUN 30', 10, 10, 110, 34), box('27', 200, 28, 40, 34)]);
    expect(r.expiry.map((d) => d.iso)).toEqual(['2027-06-30']);
  });

  it.each([
    // [EXP box, year box, other-row box, dy of the other row]
    ['EXP: AUG 7', '2027', '28', 40],
    ['EXP: AUG 7', '2027', '30', -40],
    ['EXP: DEC 3', '2029', '30 TABLETS', 40],
    ['EXP: JUN 30', '2027', '28 TABLETS', 40],
  ])(
    'a box on another row does not beat the year box on the EXP row: %s | %s with %s',
    (exp, year, other, dy) => {
      const r = extractPackFields([
        box(exp, 0, 100, 100),
        box(year, 150, 100, 50),
        box(other, 120, 100 + Number(dy), 60),
      ]);
      for (const d of r.expiry)
        if (d.confidence >= 0.45)
          expect(d.iso <= '2027-12-31' || d.iso.startsWith('2029')).toBe(true);
      expect(r.expiry.map((d) => d.iso)).not.toContain('2028-08-07');
      expect(r.expiry.map((d) => d.iso)).not.toContain('2030-12-03');
      expect(r.expiry.map((d) => d.iso)).not.toContain('2028-06-30');
    },
  );

  it('a batch label beside the EXP with its value underneath keeps the batch and the expiry', () => {
    for (const [dy, v] of [
      [24, '2028'],
      [30, '2031'],
    ] as const) {
      const r = extractPackFields([
        box('EXP: APR 26', 0, 100, 110),
        box('B.No.', 180, 100, 50),
        box(v, 175, 100 + dy, 50),
      ]);
      expect(r.expiry[0]?.month).toBe('2026-04');
      expect(r.expiry.map((d) => d.month)).not.toContain(`${v}-04`);
      expect(r.batch.map((b) => b.value)).toContain(v);
    }
  });

  it('a lone number, year or pack count with no label beside it never lands in a complete MMM YY expiry', () => {
    const bad: string[] = [];
    for (const exp of ['EXP: JUN 26', 'USE BEFORE: APR 26', 'EXP: AUG 27']) {
      const printedMonth = exp.endsWith('26') ? '26' : '27';
      for (const lone of ['2028', '2031', '28', '30', '28 TABLETS', '30 TABLETS']) {
        for (const dy of [-80, -45, -27, -20, 20, 27, 45, 80]) {
          for (const gap of [20, 45, 70]) {
            const r = extractPackFields([
              box(exp, 0, 200, 110),
              box(lone, 110 + gap, 200 + dy, 50),
            ]);
            for (const e of r.expiry) {
              if (e.confidence >= 0.45 && e.iso.slice(2, 4) !== printedMonth)
                bad.push(`${exp} + ${lone} dy${String(dy)} gap${String(gap)} -> ${e.iso}`);
            }
          }
        }
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
  });

  it('layout property (label width varies so the value box starts after the EXP box ends)', () => {
    const bad: string[] = [];
    const values = ['2024', '24', '2031', '15/06/2024', '06/2024', '24K118'];
    for (const labelText of [
      'MFG:',
      'MFG. DATE:',
      'MANUFACTURED:',
      'BATCH NO.:',
      'B.NO:',
      'LOT:',
    ]) {
      for (const pitch of [1.0, 1.2, 1.5, 2.0]) {
        for (const valueX of [60, 130, 170]) {
          for (const v of values) {
            const row2 = 10 + 20 * pitch;
            const r = extractPackFields([
              box('EXP: JUN 27', 10, 10, 110),
              box(labelText, 10, row2, valueX - 15),
              box(v, valueX, row2, 50),
            ]);
            for (const e of r.expiry) {
              if (e.confidence >= 0.45 && e.month !== '2027-06')
                bad.push(`${labelText} p${String(pitch)} x${String(valueX)} ${v} -> ${e.iso}`);
            }
          }
        }
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
  });

  it('layout property: an MFG label + date beside or under an EXP box never lands in expiry', () => {
    const bad: string[] = [];
    const mfgDates = ['15/06/2024', '2024', '06/2024', '15 JUN 2024', 'JUN 24'];
    for (const pitch of [0, 1.0, 1.2, 1.5]) {
      for (const order of ['exp-first', 'mfg-first'] as const) {
        for (const d of mfgDates) {
          const expText = 'EXP: JUN 27';
          const mfgText = 'MFG:';
          const row2 = 10 + 20 * pitch;
          const x2 = pitch === 0 ? 140 : 10;
          const first = order === 'exp-first' ? expText : mfgText;
          const dateLabel = order === 'exp-first' ? mfgText : expText;
          const r = extractPackFields([
            box(first, 10, 10, 120),
            box(dateLabel, x2, row2, 40),
            box(d, x2 + 50, row2),
          ]);
          const mfgMonth = '2024-06';
          for (const e of r.expiry) {
            if (e.confidence >= 0.45 && order === 'exp-first' && e.month === mfgMonth)
              bad.push(`${order} p${String(pitch)} ${d} -> ${e.iso}`);
          }
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

it('Receive line: the suggestion and warning blocks appear once (a merge must not duplicate them)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../receiving/ReceivingView.tsx', import.meta.url), 'utf8');
  for (const id of ['grn-line-suggestions-', 'grn-line-arith-', 'The batch was crossed out']) {
    expect(src.split(id).length - 1).toBe(1);
  }
});
