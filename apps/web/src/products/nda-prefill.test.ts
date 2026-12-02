import {
  buildNdaEntries,
  type NdaEntry,
  type NdaPack,
  type NdaRegisterRow,
} from '@dawa/core/nda-dictionary';
import { describe, expect, it } from 'vitest';
import { barcodeUnitLevel, buildUnits, formFillFromNda, packFieldsFrom } from './nda-prefill.js';

const row = (over: Partial<NdaRegisterRow>): NdaRegisterRow => ({
  nda: 'NDA/MAL/HDP/0001',
  licenceHolder: 'ACME LTD',
  brand: 'TESTBRAND',
  generic: 'PARACETAMOL',
  strength: '500MG',
  site: 'ACME LABS LTD,PLOT 1',
  country: 'INDIA | ',
  form: 'ORAL SOLID ORDINARY TABLETS',
  pack: '1.0X10.0X10.0 TABLET BLISTER',
  registeredSerial: 41821,
  ...over,
});
const entry = (over: Partial<NdaRegisterRow> = {}): NdaEntry => {
  const e = buildNdaEntries([row(over)]).entries[0];
  if (!e) throw new Error('the row was skipped');
  return e;
};
const firstPack = (e: NdaEntry): NdaPack => {
  const p = e.packs[0];
  if (!p) throw new Error('no pack');
  return p;
};

describe('filling the form from an NDA entry', () => {
  it('fills brand, strength, form, manufacturer, NDA number and the generic it matches', () => {
    const fill = formFillFromNda(entry());
    expect(fill).toMatchObject({
      brandName: 'Testbrand',
      genericId: 'gen-paracetamol',
      newGeneric: null,
      strengthValue: '500',
      strengthUnit: 'mg',
      dosageForm: 'tablet',
      regClass: 'OTC',
      manufacturer: 'Acme Labs LTD',
      ndaRegNo: 'NDA/MAL/HDP/0001',
    });
    expect(fill.pack).toMatchObject({
      baseUnitName: 'tablet',
      packBaseQty: '100',
      innerQty: '10',
      innerName: 'blister',
      topName: 'Box',
      splittable: true,
    });
  });

  it('keeps a generic that is not in the catalogue as a NEW generic, and no class guess', () => {
    const fill = formFillFromNda(entry({ generic: 'MONTELUKAST SODIUM' }));
    expect(fill.genericId).toBe('gen-nda-montelukast');
    expect(fill.newGeneric).toEqual({ id: 'gen-nda-montelukast', innName: 'Montelukast Sodium' });
    expect(fill.regClass).toBeNull(); // the register does not say; the person chooses
  });

  it('fills a herbal entry (no generic, no strength) without inventing either', () => {
    const e = entry({
      nda: 'HDA094',
      brand: 'SAMONA HERBAL SOAP',
      generic: '',
      strength: '',
      form: 'SOAP',
      pack: '100GM & 120GM',
      source: 'nda_local_herbal',
      current: false,
    });
    expect(e).toMatchObject({ source: 'nda_local_herbal', inCurrentRegister: false });
    const fill = formFillFromNda(e);
    expect(fill).toMatchObject({
      brandName: 'Samona Herbal Soap',
      genericId: '',
      newGeneric: null,
      strengthValue: '',
      ndaRegNo: 'HDA094',
    });
    expect(fill.pack?.content).toBe('100 g');
  });

  it('takes the chosen pack, and a compound strength whole with no unit', () => {
    const e = entry({
      pack: '1.0X100.0 ML BOTTLE,1.0X200.0 ML BOTTLE',
      strength: '125MG/5ML',
      form: 'ORAL LIQUID ORDINARY SYRUPS',
    });
    expect(formFillFromNda(e, 1).pack).toMatchObject({
      baseUnitName: 'bottle',
      content: '200 ml',
      splittable: false,
    });
    expect(formFillFromNda(e).strengthUnit).toBe('mg/5ml');
    const combo = formFillFromNda(entry({ strength: '5MG + 500MG' }));
    expect(combo).toMatchObject({ strengthValue: '5mg + 500mg' });
  });

  it('has no pack fields when the register has none', () => {
    expect(formFillFromNda(entry({ pack: 'see leaflet' })).pack).toBeNull();
  });
});

describe('unit levels from the pack fields', () => {
  const pack = packFieldsFrom(firstPack(entry()));

  it('builds tablet, blister and box, priced pro rata in whole UGX (half up), barcode on the box', () => {
    const units = buildUnits({
      dosageForm: 'tablet',
      pack,
      packPriceUgx: 10_000,
      barcode: '6161100123456',
    });
    expect(units.map((u) => [u.level, u.name, u.baseQty, u.sellPriceUgx])).toEqual([
      ['tablet', 'Tablet', 1, 100],
      ['blister', 'Blister (10)', 10, 1000],
      ['pack', 'Box (100)', 100, 10_000],
    ]);
    expect(units.every((u) => Number.isInteger(u.sellPriceUgx))).toBe(true);
    expect(units.find((u) => u.barcode)?.level).toBe('pack');
    expect(barcodeUnitLevel(units)).toBe('pack');
    // A price that does not divide evenly rounds half up, never a fraction.
    const odd = buildUnits({ dosageForm: 'tablet', pack, packPriceUgx: 10_050, barcode: null });
    expect(odd.map((u) => u.sellPriceUgx)).toEqual([101, 1005, 10_050]);
  });

  it('skips a strip size that does not fit the pack', () => {
    const bad = { ...pack, innerQty: '7' };
    expect(
      buildUnits({ dosageForm: 'tablet', pack: bad, packPriceUgx: 10_000, barcode: null }).map(
        (u) => u.level,
      ),
    ).toEqual(['tablet', 'pack']);
    expect(
      buildUnits({
        dosageForm: 'tablet',
        pack: { ...pack, innerQty: '' },
        packPriceUgx: 10_000,
        barcode: null,
      }),
    ).toHaveLength(2);
  });

  it('a bottle is one unit carrying its content, the price and the barcode', () => {
    const bottle = packFieldsFrom(
      firstPack(entry({ pack: '1.0X100.0 ML BOTTLE', form: 'ORAL LIQUID ORDINARY SYRUPS' })),
    );
    const units = buildUnits({
      dosageForm: 'syrup',
      pack: bottle,
      packPriceUgx: 4500,
      barcode: '123',
    });
    expect(units).toEqual([
      {
        level: 'bottle',
        name: 'Bottle (100 ml)',
        baseQty: 1,
        sellPriceUgx: 4500,
        barcode: '123',
        splittable: false,
      },
    ]);
  });

  it('a box of ampoules sells the ampoule singly and the box', () => {
    const amp = packFieldsFrom(
      firstPack(entry({ pack: '1.0X10.0X2.0 ML AMPOULE', form: 'PARENTERAL ORDINARY AMPOULES' })),
    );
    const units = buildUnits({
      dosageForm: 'injection',
      pack: amp,
      packPriceUgx: 5000,
      barcode: null,
    });
    expect(units.map((u) => [u.level, u.baseQty, u.sellPriceUgx])).toEqual([
      ['ampoule', 1, 500],
      ['pack', 10, 5000],
    ]);
  });

  it('without the register, follows the dosage form like before', () => {
    const manual = {
      baseUnitName: '',
      content: '',
      packBaseQty: '30',
      innerQty: '',
      innerName: 'strip',
      topName: 'Pack',
      splittable: null,
    };
    expect(
      buildUnits({ dosageForm: 'tablet', pack: manual, packPriceUgx: 3000, barcode: null }).map(
        (u) => [u.level, u.baseQty, u.sellPriceUgx],
      ),
    ).toEqual([
      ['tablet', 1, 100],
      ['pack', 30, 3000],
    ]);
    expect(
      buildUnits({ dosageForm: 'syrup', pack: manual, packPriceUgx: 3000, barcode: null }).map(
        (u) => [u.level, u.baseQty],
      ),
    ).toEqual([['bottle', 1]]);
  });
});
