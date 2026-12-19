import { describe, expect, it } from 'vitest';
import { looksLikePackText, normalizePack } from './normalizers.js';
import { packSizeFromName, parsePackBaseQty } from './pack-size.js';

describe('packSizeFromName', () => {
  it('reads a pack size written in the name', () => {
    const cases: Array<[string, number, string]> = [
      ['Zentol Tab 100s', 100, '100s'],
      ["Lumacare Caps 16's", 16, "16's"],
      ['Brolex Tab 1x20', 20, '1x20'],
      ["Ferrovit Tabs 10x10's (Brand)", 100, "10x10's"],
      ["Mylocin Caps 10x10's(Brand)", 100, "10x10's"],
      ['Zylomox Tab 250mg10x10', 100, '10x10'],
      ['Ondaplex Inj 8mg 1x4(Brand)', 4, '1x4'],
      ['Nauseril 8mg 1x10 Tabs', 10, '1x10'],
      ["Artemix 80/480mg Tabs 1x6's", 6, "1x6's"],
      ['Calvita Tabs 1000MG 20s', 20, '20s'],
      ['Plenovit 30 tabs', 30, '30 tabs'],
      ["Levoplan (1.5 Strength) 1's", 1, "1's"],
    ];
    for (const [name, value, text] of cases) {
      expect(packSizeFromName(name), name).toEqual({ value, text });
    }
  });

  it('reads a volume on its own as one bottle, but not a strength such as 125mg/5ml', () => {
    expect(packSizeFromName('Tussix Syrup 100ml')).toEqual({ value: 1, text: '100ml' });
    expect(packSizeFromName('Quinavet Inj 2ML')).toEqual({ value: 1, text: '2ML' });
    expect(packSizeFromName('Amoxisyr 125mg/5ml 100ml')).toEqual({ value: 1, text: '100ml' });
    expect(packSizeFromName('Amoxisyr 125mg/5ml')).toEqual({ value: null, text: null });
    expect(packSizeFromName('Amoxisyr 125mg / 5 ml')).toEqual({ value: null, text: null });
  });

  it('asks when the name does not say the pack size clearly', () => {
    for (const name of [
      'Gastrokit Tab 7x1x6',
      'Bandex Wrap 7X5Mtr',
      'Ampoule 2x5ml',
      'Nausol 6 Tabs 1x10',
      'Twinpack Syrup 100ml 60ml',
      "Vialex Inj 2ml 10's",
      'Syrinject Syringe 5ml x 100',
      'Salinex Saline 500ml x 20',
      'Salinex Saline 500 ML×20',
      "Zentol 10's x 10",
      'Zentol 100s*2',
      'Plenovit 30 tabs x 3',
      "Ferrovit Tabs 10x10's x 5",
      'Ferrovit Tabs 10x10 x5',
      'Zentol Box of 10 strips',
      'Zentol 3 packs',
      'Tapeplast Roll 10cm',
      'Glovex Gloves 7.5size',
      'Dexoral 2.5ml 10s',
      'Azimed Tab 250mg-EXPORT',
      'Nasalin Drops',
      '',
    ]) {
      expect(packSizeFromName(name), name).toEqual({ value: null, text: null });
    }
    expect(packSizeFromName(null)).toEqual({ value: null, text: null });
  });

  it('gives back text that reads the same when typed in the pack cell', () => {
    for (const name of ['Zentol Tab 100s', "Ferrovit Tabs 10x10's (Brand)", 'Tussix Syrup 100ml']) {
      const found = packSizeFromName(name);
      expect(parsePackBaseQty(found.text).value).toBe(found.value);
    }
  });
});

describe('parsePackBaseQty and normalizePack', () => {
  it('read the forms both accept the same way', () => {
    for (const text of [
      '10x10',
      '1x100',
      "100's",
      '24s',
      'Box/100',
      'Strip 10',
      'Bottle 100ml',
      '60 ml',
      '100',
    ]) {
      expect(parsePackBaseQty(text).value, text).toBe(normalizePack(text).baseQty);
    }
  });

  it('differ only where normalizePack falls back to a pack of 1', () => {
    for (const text of ['', 'Pkt', '10 strips', '100ml/5ml']) {
      expect(normalizePack(text).baseQty, text).toBe(1);
      expect(parsePackBaseQty(text).value, text).toBeNull();
    }
  });
});

describe("a number followed by 's is that many per pack", () => {
  // Invoices and phones print the apostrophe in more than one way.
  const forms = ["30's", '30’s', '30‘s', '30`s', '30´s', "30 's", '30 ’s', '30S', '30s'];

  it('in the pack cell, whichever apostrophe is printed', () => {
    for (const text of forms) {
      expect(parsePackBaseQty(text), text).toEqual({ value: 30, invalid: false });
      expect(normalizePack(text).baseQty, text).toBe(30);
    }
    expect(parsePackBaseQty('10x10’s').value).toBe(100);
    expect(normalizePack('10x10’s').baseQty).toBe(100);
    expect(looksLikePackText('30’s')).toBe(true);
  });

  it('in the product name', () => {
    for (const text of forms) {
      expect(packSizeFromName(`Examplomol 500mg Tab ${text}`).value, text).toBe(30);
    }
    expect(packSizeFromName('Samplozole Caps 1x10’s')).toEqual({ value: 10, text: "1x10's" });
  });

  it("leaves Ed's other pack rules as they were", () => {
    // Strips or packs only: unknown, so the person is asked.
    expect(parsePackBaseQty('10 strips').value).toBeNull();
    expect(packSizeFromName('Examplomol Tab 30’s 10 strips').value).toBeNull();
    // A volume on its own: one bottle.
    expect(parsePackBaseQty('100ml').value).toBe(1);
    // Mixed forms are refused.
    expect(parsePackBaseQty('100ml/5ml').value).toBeNull();
    expect(packSizeFromName('Demosyrup 100ml 30’s').value).toBeNull();
    // Two different counts in one name: asked.
    expect(packSizeFromName('Examplomol Tab 30’s 100s').value).toBeNull();
    // "30's x 3" is a grid of more parts: asked.
    expect(packSizeFromName('Examplomol Tab 30’s x 3').value).toBeNull();
  });
});
