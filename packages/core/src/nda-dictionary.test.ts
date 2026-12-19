import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DOSAGE_FORMS, SEED_GENERICS } from './catalogue-seeds.js';
import {
  buildNdaEntries,
  cleanCountry,
  decodeNdaDictionary,
  describePack,
  encodeNdaDictionary,
  cleanWhitespace,
  excelSerialToIsoDate,
  fixMojibake,
  genericMatchKey,
  makeGenericMatcher,
  manufacturerName,
  mapDosageForm,
  parsePackSize,
  parsePackSizes,
  parseRegistrationDate,
  splitPackText,
  parseStrength,
  smartCase,
  type NdaDictionaryFile,
  type NdaRegisterRow,
} from './nda-dictionary.js';

describe('NDA dictionary: pack size parser', () => {
  it('reads 1x10x12 tablet blister as 10 strips of 12 (120 tablets)', () => {
    // The last number is what one blister holds; the numbers before it count the blisters. The
    // register is consistent about this (Exforge 5/160 "1X2X14" = 28 tablets as 2 blisters of 14).
    // The register's BLISTER is called a strip in the app, as at the counter.
    const p = parsePackSize('1.0X10.0X12.0 TABLET BLISTER');
    expect(p).toEqual({
      totalBase: 120,
      baseUnit: 'tablet',
      content: null,
      levels: [
        { name: 'tablet', baseQty: 1 },
        { name: 'strip', baseQty: 12 },
        { name: 'box', baseQty: 120 },
      ],
    });
  });

  it('reads the common counted packs', () => {
    expect(parsePackSize('1.0X3.0X10.0 TABLET BLISTER')?.levels.map((l) => l.baseQty)).toEqual([
      1, 10, 30,
    ]);
    expect(parsePackSize('1X3X10 TABLET BLISTER')?.totalBase).toBe(30);
    expect(parsePackSize('1.0X10.0 TABLET BLISTER')).toMatchObject({
      totalBase: 10,
      levels: [
        { name: 'tablet', baseQty: 1 },
        { name: 'strip', baseQty: 10 },
      ],
    });
    // A tub of 1000 tablets: no strip level.
    expect(parsePackSize('1.0X1000.0 TABLET CONTAINER')).toMatchObject({
      totalBase: 1000,
      levels: [
        { name: 'tablet', baseQty: 1 },
        { name: 'container', baseQty: 1000 },
      ],
    });
    expect(parsePackSize('1.0X10.0X10.0 CAPSULE BLISTER')?.baseUnit).toBe('capsule');
    expect(parsePackSize('1.0X10.0X10.0 TABLET STRIP')?.levels[1]?.name).toBe('strip');
  });

  it('reads a liquid or cream container by its size, and a box of ampoules by the count', () => {
    expect(parsePackSize('1.0X100.0 ML BOTTLE')).toEqual({
      totalBase: 1,
      baseUnit: 'bottle',
      content: '100 ml',
      levels: [{ name: 'bottle', baseQty: 1 }],
    });
    expect(parsePackSize('1.0X15.0 G TUBE')).toMatchObject({ baseUnit: 'tube', content: '15 g' });
    expect(parsePackSize('1.0X10.0X2.0 ML AMPOULE')).toEqual({
      totalBase: 10,
      baseUnit: 'ampoule',
      content: '2 ml',
      levels: [
        { name: 'ampoule', baseQty: 1 },
        { name: 'box', baseQty: 10 },
      ],
    });
    expect(parsePackSize('1.0X120.0 METERED DOSE CANNISTER')).toMatchObject({
      baseUnit: 'canister',
      content: '120 doses',
    });
  });

  it('splits several packs and keeps each once', () => {
    const packs = parsePackSizes('1.0X100.0 ML BOTTLE,1.0X200.0 ML BOTTLE');
    expect(packs.map((p) => p.content)).toEqual(['100 ml', '200 ml']);
    expect(
      parsePackSizes('1.0X10.0X10.0 TABLET BLISTER,1.0X10.0X10.0 TABLET BLISTER'),
    ).toHaveLength(1);
    expect(parsePackSizes(',  1X60 ML BOTTLE')).toHaveLength(1);
  });

  it('returns nothing for text it cannot read, and never a fractional or zero pack', () => {
    expect(parsePackSize('')).toBeNull();
    expect(parsePackSize('N/A')).toBeNull();
    expect(parsePackSize('1.0X3.0X0.01 TABLET BLISTER')).toBeNull();
    expect(parsePackSize('0X10 TABLET BLISTER')).toBeNull();
    expect(parsePackSizes(undefined)).toEqual([]);
  });

  it('describes a pack in words', () => {
    const p = parsePackSize('1.0X3.0X10.0 TABLET BLISTER');
    expect(p && describePack(p)).toBe('tablet: 10 per strip, 30 per box');
    const q = parsePackSize('1.0X100.0 ML BOTTLE');
    expect(q && describePack(q)).toBe('bottle of 100 ml');
  });
});

describe('NDA dictionary: forms, generics, strength, text', () => {
  it('maps the register forms to the app forms, and every code is a real app form', () => {
    const cases: Array<[string, string | null]> = [
      ['ORAL SOLID ORDINARY FILM-COATED TABLETS   ', 'tablet'],
      ['ORAL SOLID ORDINARY CAPSULES', 'capsule'],
      ['ORAL LIQUID ORDINARY SYRUPS', 'syrup'],
      ['ORAL LIQUID ORDINARY DRY SUSPENSIONS/SYRUPS/DROPS', 'suspension'],
      ['PARENTERAL ORDINARY AMPOULES', 'injection'],
      ['PARENTERAL ORDINARY INFUSION VIALS/BOTTLES', 'solution'],
      ['TOPICAL EXTERNAL CREAMS', 'cream'],
      ['TOPICAL EXTERNAL OINTMENTS', 'ointment'],
      ['TOPICAL EXTERNAL GELS AND SOLS', 'gel'],
      ['OPHTHALMIC DROPS', 'drops'],
      ['LUNG ADMINISTRATION METERED-DOSE INHALER', 'inhaler'],
      ['RECTAL SYSTEMIC SUPPOSITORIES', 'suppository'],
      ['TRANSDERMAL PATCHES', 'patch'],
      ['ORAL LIQUID ORDINARY SOLUBLE POWDERS', 'sachet'],
      ['ORAL LIQUID ORDINARY LIQUIDS', 'solution'],
      ['TOPICAL EXTERNAL PASTES', null],
      ['', null],
    ];
    for (const [raw, form] of cases) expect(mapDosageForm(raw), raw).toBe(form);
    const codes = new Set(DOSAGE_FORMS.map((f) => f.code));
    for (const [, form] of cases) if (form) expect(codes.has(form)).toBe(true);
  });

  it('maps a generic to an existing one ignoring salts, case and order', () => {
    const match = makeGenericMatcher(SEED_GENERICS);
    expect(match('PARACETAMOL')).toBe('gen-paracetamol');
    expect(match('Tramadol Hydrochloride SR')).toBe('gen-tramadol');
    expect(match('CLAVULANIC ACID + AMOXICILLIN')).toBe('gen-amox-clav');
    expect(match('ARTEMETHER + LUMEFANTRINE')).toBeDefined();
    expect(match('Paracetamol + Caffeine')).toBeNull();
    expect(match('')).toBeNull();
    expect(genericMatchKey('B + A Sodium')).toBe('a+b');
  });

  it('never guesses when two existing generics share a key', () => {
    const match = makeGenericMatcher([
      { id: 'g1', innName: 'Foo Sodium' },
      { id: 'g2', innName: 'Foo Hydrochloride' },
      { id: 'g3', innName: 'Bar' },
    ]);
    expect(match('Foo')).toBeNull();
    expect(match('bar')).toBe('g3');
  });

  it('splits strength into value and unit, or keeps a compound one whole', () => {
    expect(parseStrength('500MG')).toEqual({ value: '500', unit: 'mg' });
    expect(parseStrength('500 MG')).toEqual({ value: '500', unit: 'mg' });
    expect(parseStrength('125MG/5ML')).toEqual({ value: '125', unit: 'mg/5ml' });
    expect(parseStrength('1%W/W')).toEqual({ value: '1', unit: '%w/w' });
    expect(parseStrength('5MG + 500MG')).toEqual({ value: '5mg + 500mg', unit: null });
    expect(parseStrength('MULTI-INGREDIENT')).toEqual({ value: null, unit: null });
    expect(parseStrength('N/A')).toEqual({ value: null, unit: null });
  });

  it('cleans whitespace, the trailing pipe on the country, and the manufacturer', () => {
    expect(cleanCountry('INDIA | ')).toBe('India');
    expect(cleanCountry('IRELAND | INDIA | ')).toBe('Ireland / India');
    expect(cleanCountry(' | ')).toBeNull();
    expect(smartCase('  PANADOL   EXTRA ')).toBe('Panadol Extra');
    expect(smartCase('PENGESIC SR')).toBe('Pengesic SR');
    expect(smartCase('Already Mixed')).toBe('Already Mixed');
    expect(manufacturerName('HOVID BHDLOT 56442, 7 1/2 MILES JALAN IPOH')).toBe('Hovid BHD');
    expect(
      manufacturerName('ABACUS PARENTERAL DRUGS LTD.PLOT NO. 114, BLOCK 191,\n\t MUKONO'),
    ).toBe('Abacus Parenteral Drugs LTD');
    expect(manufacturerName('')).toBeNull();
  });

  it('converts Excel serial dates', () => {
    expect(excelSerialToIsoDate(40725)).toBe('2011-07-01');
    expect(excelSerialToIsoDate('x')).toBeNull();
    expect(excelSerialToIsoDate(0)).toBeNull();
  });
});

const ROW: NdaRegisterRow = {
  nda: 'NDA/MAL/HDP/0006',
  licenceHolder: 'HOVID BHD ',
  brand: ' DIAMIDE ',
  generic: 'GLIBENCLAMIDE + METFORMIN HYDROCHLORIDE',
  strength: '5MG + 500MG',
  site: 'HOVID BERHAD,LOT 56442, 7 1/2 MILES JALAN IPOH',
  country: 'MALAYSIA | ',
  form: 'ORAL SOLID ORDINARY FILM-COATED TABLETS   ',
  pack: '1.0X10.0X12.0 TABLET BLISTER',
  registeredSerial: 41821,
};

describe('NDA dictionary: build and compact file', () => {
  it('builds entries: cleaned, mapped, deterministic, sorted by NDA number', () => {
    const rows: NdaRegisterRow[] = [
      { ...ROW, nda: 'NDA/MAL/HDP/0100', brand: 'PARACETAMOL TABS', generic: 'PARACETAMOL' },
      ROW,
    ];
    const a = buildNdaEntries(rows);
    const b = buildNdaEntries([...rows].reverse());
    expect(a.entries).toEqual(b.entries);
    expect(a.entries.map((e) => e.nda)).toEqual(['NDA/MAL/HDP/0006', 'NDA/MAL/HDP/0100']);
    const [diamide, pcm] = a.entries;
    expect(diamide).toMatchObject({
      brand: 'Diamide',
      generic: 'Glibenclamide + Metformin Hydrochloride',
      genericId: null,
      strengthValue: '5mg + 500mg',
      form: 'tablet',
      manufacturer: 'Hovid Berhad',
      licenceHolder: 'Hovid BHD',
      country: 'Malaysia',
      registeredOn: '2014-07-01',
    });
    expect(diamide?.packs).toHaveLength(1);
    expect(pcm?.genericId).toBe('gen-paracetamol');
    expect(a.report).toMatchObject({ rows: 2, entries: 2, genericMatched: 1, formMapped: 2 });
  });

  it('skips rows with no NDA number or brand and repeated NDA numbers, and says so', () => {
    const { entries, report } = buildNdaEntries([
      ROW,
      { ...ROW, nda: '' },
      { ...ROW, brand: '  ' },
      ROW,
    ]);
    expect(entries).toHaveLength(1);
    expect(report.skipped.map((s) => s.row)).toEqual([3, 4, 5]);
    expect(report.skipped[2]?.reason).toContain('duplicate');
  });

  it('counts what it could not read (no guessing, no failure)', () => {
    const { entries, report } = buildNdaEntries([
      { ...ROW, pack: 'see leaflet', form: 'TOPICAL EXTERNAL PASTES' },
    ]);
    expect(entries[0]).toMatchObject({ form: null, packs: [] });
    expect(report.noPack).toBe(1);
    expect(report.packsUnreadable).toEqual(['see leaflet']);
    expect(report.formUnmapped).toEqual({ 'TOPICAL EXTERNAL PASTES': 1 });
  });

  it('round-trips through the compact file and refuses an unknown layout', () => {
    const { entries } = buildNdaEntries([ROW, { ...ROW, nda: 'NDA/MAL/HDP/0007', pack: '' }]);
    const file = encodeNdaDictionary(entries, {
      version: 'nda-test',
      files: [
        { file: 'x.xlsx', list: 'nda_human', registerDate: '2024-02', rows: 2, current: true },
      ],
    });
    expect(JSON.parse(JSON.stringify(file))).toEqual(file);
    expect(decodeNdaDictionary(file)).toEqual(entries);
    expect(() =>
      decodeNdaDictionary({ ...file, format: 99 } as unknown as NdaDictionaryFile),
    ).toThrow(/format/);
  });
});

describe('NDA dictionary: the November 2026 files (robust reading)', () => {
  it('drops a byte-order mark and repairs the mojibake the herbal file carries', () => {
    expect(fixMojibake('\uFEFFNDA REGISTRATION NUMBER')).toBe('NDA REGISTRATION NUMBER');
    expect(fixMojibake('KING\u00C2\u20AC\u2122S HERBAL')).toBe('KING\u2019S HERBAL');
    expect(fixMojibake('A \u00C2\u20AC\u201D B')).toBe('A \u2014 B');
    expect(fixMojibake('5 \u00C2\u20AC\u201C 10 MG')).toBe('5 \u2013 10 MG');
    // The real text of the file: the three-byte sequences read as Windows-1252.
    expect(fixMojibake('KING\u00C3\u00A2\u00E2\u201A\u00AC\u00E2\u201E\u00A2S')).toContain('KING');
    // Honest text with an accent is left alone.
    expect(fixMojibake('Z\u00E9ro')).toBe('Z\u00E9ro');
    expect(cleanWhitespace('\uFEFF  X \u00C2\u20AC\u2122 Y  ')).toBe('X \u2019 Y');
  });

  it('reads multi-line pack sizes, with "I." / "II." prefixes and "*" separators', () => {
    const text = '1*50*2 LOZENGE BLISTER\n1*10*2 LOZENGE BLISTER';
    expect(splitPackText(text)).toEqual(['1*50*2 LOZENGE BLISTER', '1*10*2 LOZENGE BLISTER']);
    const packs = parsePackSizes(text);
    expect(packs.map((p) => p.totalBase)).toEqual([100, 20]);
    expect(packs[0]).toMatchObject({ baseUnit: 'lozenge' });
    const roman = parsePackSizes('I. 1*10*10 TABLET BLISTER\nII. 1*3*10 TABLET BLISTER');
    expect(roman.map((p) => p.totalBase)).toEqual([100, 30]);
    // A line that carries on the previous pack is not a pack of its own.
    expect(splitPackText('1.0X10.0 TABLET BLISTER\nIN A CARTON')).toEqual([
      '1.0X10.0 TABLET BLISTER IN A CARTON',
    ]);
    // Windows line ends, as in the file.
    expect(parsePackSizes('1*10*2 TABLET BLISTER\r\n1*5*2 TABLET BLISTER')).toHaveLength(2);
  });

  it('reads a free-text pack of the local traditional list without guessing', () => {
    // One jar or bar of 100 g and one of 120 g: counted as one piece each, the size kept as text.
    expect(parsePackSizes('100GM & 120GM').map((p) => [p.totalBase, p.content])).toEqual([
      [1, '100 g'],
      [1, '120 g'],
    ]);
    expect(parsePackSizes('')).toEqual([]);
    // Text it cannot read yields no pack (and the build reports it), never an invented one.
    expect(parsePackSizes('see leaflet')).toEqual([]);
  });

  it('reads dates as Excel serials, ISO text and a/b/YYYY in either order', () => {
    expect(parseRegistrationDate(41821)).toBe('2014-07-01');
    expect(parseRegistrationDate('41821')).toBe('2014-07-01');
    expect(parseRegistrationDate('2022-03-07')).toBe('2022-03-07');
    expect(parseRegistrationDate('2022-03-07T00:00:00.000Z')).toBe('2022-03-07');
    // The 2026 human and herbal lists are month first ...
    expect(parseRegistrationDate('3/7/2022')).toBe('2022-03-07');
    expect(parseRegistrationDate('3/7/2022', 'mdy')).toBe('2022-03-07');
    expect(parseRegistrationDate('7/1/2011')).toBe('2011-07-01');
    // ... the local traditional list is day first.
    expect(parseRegistrationDate('3/7/2022', 'dmy')).toBe('2022-07-03');
    // A part above 12 can only be the day, whatever the order says.
    expect(parseRegistrationDate('29/08/2017', 'mdy')).toBe('2017-08-29');
    expect(parseRegistrationDate('08/29/2017', 'dmy')).toBe('2017-08-29');
    expect(parseRegistrationDate('  1/2/2020  ')).toBe('2020-01-02');
    // Not a date: null, never a made-up one.
    for (const bad of ['', 'n/a', '31/31/2020', '2/30/2021', '1/1/20', null, undefined, {}])
      expect(parseRegistrationDate(bad), String(bad)).toBeNull();
  });

  it('keeps NDA numbers that are not NDA/MAL/... (HDA094, THA 1020, HDA129/02/16)', () => {
    const rows = ['HDA094', 'THA 1020', 'hda129/02/16', ' HDA094 '].map((nda, i) => ({
      ...ROW,
      nda,
      brand: `HERB ${String(i)}`,
      generic: '',
      strength: '',
      source: 'nda_local_herbal' as const,
    }));
    const { entries, report } = buildNdaEntries(rows);
    // The fourth is the first again after trimming: a repeat inside one file.
    expect(entries.map((e) => e.nda)).toEqual(['HDA094', 'HDA129/02/16', 'THA 1020']);
    expect(report.skipped).toHaveLength(1);
  });

  it('keeps newlines in names and addresses out of the entry', () => {
    const { entries } = buildNdaEntries([
      {
        ...ROW,
        brand: 'SAMONA\nHERBAL SOAP',
        licenceHolder: 'SAMONA PRODUCTS LIMITED\nP.O BOX 70447\nKAMPALA',
        site: 'SAMONA PRODUCTS LIMITED\nP.O BOX 70447\nKAMPALA,TEL: 0414 271 214',
        country: 'UGANDA',
      },
    ]);
    const e = entries[0];
    expect(e?.brand).toBe('Samona Herbal Soap');
    expect(e?.licenceHolder).not.toMatch(/[\r\n]/);
    expect(e?.manufacturer ?? '').not.toMatch(/[\r\n]/);
  });

  it('a newer list wins by NDA number; an older-only number is kept and marked', () => {
    const { entries, report } = buildNdaEntries([
      { ...ROW, nda: 'NDA/1', brand: 'ALPHA', current: true, origin: '2026.xlsx' },
      { ...ROW, nda: 'NDA/2', brand: 'ONLY 2026', current: true, origin: '2026.xlsx' },
      { ...ROW, nda: 'NDA/1', brand: 'BETA', current: false, origin: '2024.xlsx' },
      { ...ROW, nda: 'NDA/3', brand: 'ONLY 2024', current: false, origin: '2024.xlsx' },
    ]);
    expect(entries.map((e) => [e.nda, e.brand, e.inCurrentRegister])).toEqual([
      ['NDA/1', 'Alpha', true],
      ['NDA/2', 'Only 2026', true],
      ['NDA/3', 'Only 2024', false],
    ]);
    expect(report.superseded).toBe(1);
    expect(report.skipped).toEqual([]);
    expect(report.bySource.nda_human).toEqual({ entries: 3, notCurrent: 1 });
  });

  it('counts each source, and carries the source and current flag through the compact file', () => {
    const { entries, report } = buildNdaEntries([
      ROW,
      { ...ROW, nda: 'H1', source: 'nda_herbal', generic: '', strength: '' },
      { ...ROW, nda: 'HDA1', source: 'nda_local_herbal', current: false, generic: '' },
    ]);
    expect(report.bySource).toEqual({
      nda_human: { entries: 1, notCurrent: 0 },
      nda_herbal: { entries: 1, notCurrent: 0 },
      nda_local_herbal: { entries: 1, notCurrent: 1 },
    });
    const file = encodeNdaDictionary(entries, { version: 'nda-test', files: [] });
    const back = decodeNdaDictionary(JSON.parse(JSON.stringify(file)) as NdaDictionaryFile);
    expect(back).toEqual(entries);
    expect(back.map((e) => [e.source, e.inCurrentRegister])).toEqual([
      ['nda_herbal', true],
      ['nda_local_herbal', false],
      ['nda_human', true],
    ]);
  });
});

describe('NDA dictionary: the committed register build', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const path = join(here, '../../../apps/web/src/reference/nda-dictionary.json');

  it.skipIf(!existsSync(path))('holds every register row, well formed, with its source', () => {
    const file = JSON.parse(readFileSync(path, 'utf8')) as NdaDictionaryFile;
    expect(file.version).toBe('nda-2026-11');
    const rowsBy = Object.fromEntries(file.source.files.map((f) => [f.file, f.rows]));
    expect(rowsBy).toEqual({
      'nda-register-human-2026-11.xlsx': 2454,
      'nda-register-human-2024-02.xlsx': 3988,
      'nda-register-herbal-human-2026-11.csv': 68,
      'nda-register-local-traditional-herbal-2026-11.csv': 409,
    });
    const entries = decodeNdaDictionary(file);
    const count = (src: string, current?: boolean) =>
      entries.filter(
        (e) => e.source === src && (current === undefined || e.inCurrentRegister === current),
      ).length;
    // 2,454 in the 2026 list, plus the 2,164 that are only in 2024 (kept, marked), 68 + 409 herbal.
    expect(count('nda_human', true)).toBe(2454);
    expect(count('nda_human', false)).toBe(2164);
    expect(count('nda_herbal')).toBe(68);
    expect(count('nda_local_herbal')).toBe(409);
    expect(entries).toHaveLength(5095);
    expect(new Set(entries.map((e) => e.nda)).size).toBe(5095);
    // The 2026 row wins for a number in both lists (the Diamide row is in both).
    expect(entries.find((e) => e.nda === 'NDA/MAL/HDP/0006')?.inCurrentRegister).toBe(true);
    // Local traditional numbers are not NDA/MAL/... and must survive.
    expect(entries.find((e) => e.nda === 'HDA094')).toMatchObject({
      source: 'nda_local_herbal',
      registeredOn: '2017-08-29',
    });
    const forms = new Set(DOSAGE_FORMS.map((f) => f.code));
    const genericIds = new Set(SEED_GENERICS.map((g) => g.id));
    for (const e of entries) {
      expect(e.brand.length, e.nda).toBeGreaterThan(0);
      expect(e.brand, e.nda).toBe(e.brand.trim());
      expect(e.country ?? '', e.nda).not.toContain('|');
      if (e.form) expect(forms.has(e.form), `${e.nda} ${e.form}`).toBe(true);
      if (e.genericId) expect(genericIds.has(e.genericId), e.nda).toBe(true);
      for (const p of e.packs) {
        expect(p.levels[0]?.baseQty, e.nda).toBe(1);
        const qty = p.levels.map((l) => l.baseQty);
        expect(qty, e.nda).toEqual([...qty].sort((x, y) => x - y));
        expect(new Set(qty).size, e.nda).toBe(qty.length);
        expect(Number.isSafeInteger(p.totalBase) && p.totalBase > 0, e.nda).toBe(true);
        expect(p.totalBase, e.nda).toBe(qty[qty.length - 1]);
      }
    }
    // Spot-check a known row end to end.
    const diamide = entries.find((e) => e.nda === 'NDA/MAL/HDP/0006');
    expect(diamide?.packs[0]?.totalBase).toBe(120);
    expect(diamide?.country).toBe('Malaysia');
  });
});

describe('NDA dictionary: a generic that is not in the catalogue yet', () => {
  it('gives the same id to the same generic however the register spells it', async () => {
    const { ndaGenericId } = await import('./nda-dictionary.js');
    expect(ndaGenericId('Montelukast Sodium')).toBe('gen-nda-montelukast');
    expect(ndaGenericId('MONTELUKAST')).toBe('gen-nda-montelukast');
    expect(ndaGenericId('Glibenclamide + Metformin Hydrochloride')).toBe(
      'gen-nda-glibenclamide-metformin',
    );
    expect(ndaGenericId('Metformin + Glibenclamide')).toBe('gen-nda-glibenclamide-metformin');
    expect(ndaGenericId('')).toBe('gen-nda-unknown');
  });

  it('quick add creates the generic first and the product points at it', async () => {
    const { setupHarness } = await import('./test-harness.js');
    const { quickAddProduct } = await import('./catalogue-seeds.js');
    const h = await setupHarness();
    try {
      await quickAddProduct(
        h.bus,
        {
          productId: 'p-nda',
          brandName: 'Diamide',
          newGeneric: {
            id: 'gen-nda-glibenclamide-metformin',
            innName: 'Glibenclamide + Metformin Hydrochloride',
          },
          manufacturer: 'Hovid Berhad',
          ndaRegNo: 'NDA/MAL/HDP/0006',
          units: [
            { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 100, splittable: true },
          ],
        },
        h.ctx(),
      );
      const g = await h.db
        .selectFrom('generics')
        .selectAll()
        .where('id', '=', 'gen-nda-glibenclamide-metformin')
        .executeTakeFirst();
      expect(g?.inn_name).toBe('Glibenclamide + Metformin Hydrochloride');
      const p = await h.db
        .selectFrom('products')
        .selectAll()
        .where('id', '=', 'p-nda')
        .executeTakeFirstOrThrow();
      expect(p).toMatchObject({
        generic_id: 'gen-nda-glibenclamide-metformin',
        manufacturer: 'Hovid Berhad',
        nda_reg_no: 'NDA/MAL/HDP/0006',
      });
    } finally {
      h.close();
    }
  });
});
