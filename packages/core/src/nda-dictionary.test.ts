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
  excelSerialToIsoDate,
  genericMatchKey,
  makeGenericMatcher,
  manufacturerName,
  mapDosageForm,
  parsePackSize,
  parsePackSizes,
  parseStrength,
  smartCase,
  type NdaDictionaryFile,
  type NdaRegisterRow,
} from './nda-dictionary.js';

describe('NDA dictionary: pack size parser', () => {
  it('reads 1x10x12 tablet blister as 10 blisters of 12 (120 tablets)', () => {
    // The last number is what one blister holds; the numbers before it count the blisters. The
    // register is consistent about this (Exforge 5/160 "1X2X14" = 28 tablets as 2 blisters of 14).
    const p = parsePackSize('1.0X10.0X12.0 TABLET BLISTER');
    expect(p).toEqual({
      totalBase: 120,
      baseUnit: 'tablet',
      content: null,
      levels: [
        { name: 'tablet', baseQty: 1 },
        { name: 'blister', baseQty: 12 },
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
        { name: 'blister', baseQty: 10 },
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
    expect(p && describePack(p)).toBe('tablet: 10 per blister, 30 per box');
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
      version: 'nda-human-test',
      file: 'x.xlsx',
      registerDate: '2024-02',
      rows: 2,
    });
    expect(JSON.parse(JSON.stringify(file))).toEqual(file);
    expect(decodeNdaDictionary(file)).toEqual(entries);
    expect(() =>
      decodeNdaDictionary({ ...file, format: 99 } as unknown as NdaDictionaryFile),
    ).toThrow(/format/);
  });
});

describe('NDA dictionary: the committed register build', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const path = join(here, '../../../apps/web/src/reference/nda-dictionary.json');

  it.skipIf(!existsSync(path))('holds every row of the Feb 2024 register, well formed', () => {
    const file = JSON.parse(readFileSync(path, 'utf8')) as NdaDictionaryFile;
    expect(file.version).toBe('nda-human-2024-02');
    expect(file.source.rows).toBe(3988);
    const entries = decodeNdaDictionary(file);
    expect(entries).toHaveLength(3988);
    expect(new Set(entries.map((e) => e.nda)).size).toBe(3988);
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
