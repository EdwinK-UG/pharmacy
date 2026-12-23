import { describe, expect, it } from 'vitest';
import type { PosProductRecord } from './RetailPos.js';
import { offered, typeFit } from './voice-recovery-match.js';
import { ordersIn, readOrders, stockFamilies, withUnlisted } from './voice-reread.js';
import { extractStrength } from './voice-strength.js';
import { formOf, unitName } from './voice-units.js';

// Things people say at a counter that are not a plain "two tablets of X 500 mg".
const product = (brandName: string, dosageForm = '', unit = 'Each'): PosProductRecord => ({
  brandName,
  id: brandName,
  genericId: null,
  genericName: '',
  synonyms: [],
  strengthValue: '',
  strengthUnit: '',
  dosageForm,
  regClass: 'OTC',
  units: [{ name: unit, level: unit, baseQty: 1, splittable: true, sellPriceUgx: 50 }],
  barcodes: [],
  batches: [],
  totalSellableBase: 20,
});
const shop = (...items: PosProductRecord[]) => new Map(items.map((p) => [p.id, p]));
const stock = shop(
  product('Furosemide 40mg', 'Tablet'),
  product('Metformin 500mg', 'Tablet'),
  product('Losartan 50mg', 'Tablet'),
  product('Panadol', 'Tablet'),
  product('Flagyl', 'Tablet'),
  product('Augmentin', 'Tablet'),
  product('Omega 3 1000mg 60s', 'Capsule', 'Capsule'),
  product('Vitamin B12', 'Tablet'),
  product('Vitamin B6', 'Tablet'),
  product('Seven Seas 100s', 'Capsule'),
  product('Diclofenac Gel', 'Gel', 'Tube'),
  product('ORS Sachets', 'Sachet'),
);
/** Every order as name | strength | count unit. A count that is not certain is marked "?". */
const split = (text: string) =>
  ordersIn(stock, text).map((o) => {
    const part = (kind: string) => o.items.find((x) => x.kind === kind);
    const words = (kind: string) => {
      const x = part(kind);
      return x ? text.slice(x.from, x.to) : '';
    };
    const q = part('Q');
    const count = q ? `${q.qty ?? 0}${q.loose ? '?' : ''} ${q.unit ?? ''}`.trim() : '';
    return [words('N'), words('M'), count].join(' | ');
  });

describe('talk around an order', () => {
  it.each([
    'Good morning, ten tablets of Furosemide 40 mg.',
    'Please give me ten tablets of Furosemide 40 mg.',
    'The customer wants ten tablets of Furosemide 40 mg.',
    'Um, ten tablets of, uh, Furosemide 40 mg.',
    'Ten tablets of Furosemide 40 mg. Thank you.',
    'Ten tablets of Furosemide 40 mg for John.',
    'Ten tablets of Furosemide 40 mg at 200 each.',
    'Ten tablets of Furosemide 40 mg, one tablet twice a day for five days.',
  ])('makes one order of "%s"', (text) => {
    expect(split(text)).toEqual(['Furosemide | 40 mg | 10 tablet']);
  });
  it('makes no order of talk alone', () => {
    expect(split('Good morning, how are you today?')).toEqual([]);
    expect(split('Thank you, come again.')).toEqual([]);
    expect(split('(water running)')).toEqual([]);
  });
  it('does not take directions for the quantity', () => {
    expect(split('Furosemide 40 mg, one tablet twice a day for 5 days.')).toEqual([
      'Furosemide | 40 mg | ',
    ]);
    expect(split('Furosemide 40 mg, 1 x 3 for 5 days.')).toEqual(['Furosemide | 40 mg | ']);
  });
  it('does not take a price for a quantity', () => {
    expect(split('Panadol for 2,000 shillings.')).toEqual(['Panadol |  | ']);
  });
  it('takes "next" for a lead-in only after another order', () => {
    expect(split('Next yum 40 mg, ten tablets.')).toEqual(['Next yum | 40 mg | 10 tablet']);
    expect(split('Next ten tablets of Furosemide 40 mg.')).toEqual([
      'Furosemide | 40 mg | 10 tablet',
    ]);
    expect(split('Furosemide 40 mg, ten tablets. Next Metformin 500 mg, two tablets.')).toEqual([
      'Furosemide | 40 mg | 10 tablet',
      'Metformin | 500 mg | 2 tablet',
    ]);
  });
  it('separates orders that are joined by words', () => {
    expect(split('Ten tablets of Furosemide 40 mg, then 2 strips of Metformin 500 mg')).toEqual([
      'Furosemide | 40 mg | 10 tablet',
      'Metformin | 500 mg | 2 strip',
    ]);
    expect(split('Panadol, Flagyl and Augmentin.')).toEqual([
      'Panadol |  | ',
      'Flagyl |  | ',
      'Augmentin |  | ',
    ]);
  });
});

describe('somebody who corrects themselves', () => {
  it('uses the count that follows the correction', () => {
    for (const text of [
      'Two, sorry, three tablets of Furosemide 40 mg.',
      'Two tablets, no, three tablets of Furosemide 40 mg.',
    ])
      expect(split(text)).toEqual([expect.stringMatching(/^Furosemide \| 40 mg \| 3\??\s/)]);
  });
  it('uses the name that follows the correction', () => {
    expect(split('Ten tablets of Metformin, sorry, Furosemide 40 mg.')).toEqual([
      'Furosemide | 40 mg | 10 tablet',
    ]);
  });
  it('asks for the quantity when a finished order is changed or taken back', () => {
    for (const end of ['No, make it three.', 'Cancel that.'])
      expect(split(`Two tablets of Furosemide 40 mg. ${end}`)).toEqual([
        'Furosemide | 40 mg | 0 tablet',
      ]);
  });
});

describe('counts', () => {
  it.each([
    ['A couple of tablets of Furosemide 40 mg.', '2 tablet'],
    ['A pair of tablets of Furosemide 40 mg.', '2 tablet'],
    ['A hundred tablets of Furosemide 40 mg.', '100 tablet'],
    ['Furosemide 40 mg, quantity ten tablets.', '10 tablet'],
    ['Furosemide 40 mg times ten.', '10?'],
    ['Furosemide 40 mg x 10.', '10?'],
    ['Furosemide 40 mg, ten.', '10?'],
  ])('understands "%s"', (text, count) => {
    expect(split(text)).toEqual([`Furosemide | 40 mg | ${count}`]);
  });
  it.each(['A few', 'Some', 'Several', 'Zero', '10-15'])(
    'leaves the quantity empty for "%s tablets"',
    (words) => {
      expect(split(`${words} tablets of Furosemide 40 mg.`)).toEqual([
        'Furosemide | 40 mg | 0 tablet',
      ]);
    },
  );
  it('never adds a strength without its unit to the count that follows', () => {
    // "Metformin five hundred, ten tablets" may be written like this.
    expect(split('Metformin 510 tablets.')).toEqual(['Metformin |  | 0 tablet']);
  });
  it('takes "pieces" and "pills" for a unit only after a number', () => {
    expect(split('Six pills of Furosemide 40 mg.')).toEqual(['Furosemide | 40 mg | 6']);
    expect(split('40 mg of Zentamol piece in 6 capsules.')).toEqual([
      expect.stringMatching(/^Zentamol piece.* \| 40 mg \| 6 capsule$/),
    ]);
  });
  it('does not take a figure in a name for the count', async () => {
    expect(split('Omega-3 capsules.')).toEqual(['Omega-3 |  | ']);
    expect(split('Seven Seas capsules, two bottles.')).toEqual(['Seven Seas |  | 2 bottle']);
    const { lines } = await readOrders(stock, new Int16Array(16000 * 3), {
      read: () => Promise.resolve('Omega-3 capsules.'),
      end: () => Promise.reject(Error('Not needed')),
      search: () => Promise.reject(Error('No recheck')),
    });
    expect(lines.map((l) => l.qty)).toEqual([0]);
  });
});

describe('strengths and forms', () => {
  it('keeps fractions and combined strengths whole', () => {
    expect(split('Carvedilol 6 and a quarter milligrams, ten tablets.')).toEqual([
      'Carvedilol | 6 and a quarter milligrams | 10 tablet',
    ]);
    expect(split('Losartan 50/12.5 mg, ten tablets.')).toEqual([
      'Losartan | 50/12.5 mg | 10 tablet',
    ]);
    expect(extractStrength('Carvedilol 6 and a quarter milligrams').strength).toBe('6.25 mg');
  });
  it('reads "for 100 mg" as four hundred, which sounds the same', () => {
    expect(extractStrength('Cefixime for 100 mg').strength).toBe('400 mg');
    expect(extractStrength('Metformin 100 mg').strength).toBe('100 mg');
  });
  it('takes "per 5 mg" for a misheard "per 5 ml", but keeps two medicines in one tablet', () => {
    expect(extractStrength('Augmentin 457 mg per 5 mg').strength).toBe('457 mg/5 ml');
    for (const [label, strength] of [
      ['Telmisartan/Amlodipine 40mg/5mg', /5 mg$/],
      ['Augmentin 500mg/125mg Tabs', /125 mg$/],
    ] as const)
      expect(extractStrength(label).strength).toMatch(strength);
  });
  it('compares the name without the form that was said after it', () => {
    expect(split('One tube of Diclofenac gel.')).toEqual(['Diclofenac |  | 1 tube']);
  });
});

describe('units that stock does not list', () => {
  it('knows the other words for a unit', () => {
    expect(['packet', 'blister', 'ampul', 'pessaries'].map((w) => unitName(w))).toEqual([
      'pack',
      'strip',
      'ampoule',
      'pessary',
    ]);
  });
  it('works out the form from the product name when the record has none', () => {
    expect(formOf(product('Ceftriaxone 1g Inj'))).toMatch(/inj/);
    expect(formOf(product('Diclofenac Supp 100mg'))).toMatch(/supp/);
  });
  it('offers a product in the form that was asked for and no other', () => {
    const vial = product('Ceftriaxone 1g Inj'),
      cream = product('Clotrimazole Cream', 'Cream', 'Tube'),
      pessaries = product('Clotrimazole Pessaries', 'Suppository');
    expect(offered(vial, 'vial')).toBe(true);
    expect(offered(vial, 'tablet', true)).toBe(false);
    expect(offered(pessaries, 'pessary')).toBe(true);
    expect(offered(cream, 'pessary', true)).toBe(false);
  });
  it('offers tablets and capsules for a bottle only as a near match', () => {
    const omega = product('Omega 3 1000mg 60s', 'Capsule', 'Capsule');
    expect([offered(omega, 'bottle'), offered(omega, 'bottle', true)]).toEqual([false, true]);
  });
});

describe('names that end in the name of another medicine', () => {
  const both = shop(
    product('Cloxacillin 250mg Caps', 'Capsule', 'Capsule'),
    product('Flucloxacillin 250mg Caps', 'Capsule', 'Capsule'),
    product('Omeprazole 20mg', 'Capsule', 'Capsule'),
    product('Esomeprazole 20mg', 'Capsule', 'Capsule'),
  );
  const read = async (heard: string) => {
    const { lines } = await readOrders(both, new Int16Array(16000 * 4), {
      read: () => Promise.resolve(heard),
      end: () => Promise.reject(Error('Not needed')),
      search: () => Promise.reject(Error('No recheck')),
    });
    return lines[0];
  };
  it('asks which one when the reading starts like neither', async () => {
    const line = await read('Eight capsules of Bloxacillin 250 mg.');
    expect(line).toMatchObject({ unsure: true, either: ['Cloxacillin', 'Flucloxacillin'], qty: 8 });
    expect(line?.choices.slice(0, 2).map((p) => p.id)).toEqual([
      'Cloxacillin 250mg Caps',
      'Flucloxacillin 250mg Caps',
    ]);
  });
  it('does not ask when the start was heard', async () => {
    for (const name of ['Cloxacillin', 'Kloxacillin', 'Flucloxacillin', 'Vlucloxacillin'])
      expect(await read(`Eight capsules of ${name} 250 mg.`)).not.toHaveProperty('either');
    expect(await read('Eight capsules of Ameprazole 20 mg.')).not.toHaveProperty('either');
  });
});

describe('labels that hold more than the name', () => {
  const names = (...items: PosProductRecord[]) =>
    stockFamilies(shop(...items)).map((f) => f.label.toLowerCase());
  it('finds a medicine by its name without the salt', () => {
    expect(names(product('Cefuroxime Axetil 500mg', 'Tablet'))).toContain('cefuroxime');
    // Here the first word is no name of its own.
    expect(names(product('Ferrous Sulphate 200mg', 'Tablet'))).not.toContain('ferrous');
  });
  it('knows a type and a mixture by the whole name too', () => {
    expect(names(product('Lonart Forte 12s', 'Tablet'))).toContain('lonart forte');
    expect(names(product('Ferrous + Folic Acid Tabs', 'Tablet'))).toContain(
      'ferrous and folic acid',
    );
  });
  it('takes the size of a syringe for its size and not for the count', () => {
    const [order] = split('Five 5 ml syringes.');
    expect(order).toMatch(/^syringes \| 5 ml \| 5/i);
  });
  it('finds a name of two or three letters', () => {
    const line = {
      name: 'ORS',
      strength: '',
      qty: 3,
      unit: 'sachet',
      choices: [],
      unsure: true,
    } as unknown as Parameters<typeof withUnlisted>[1];
    expect(withUnlisted(stock, line).choices.map((p) => p.id)).toEqual(['ORS Sachets']);
  });
  it('puts eye drops before ear drops when eye drops were asked for', () => {
    const eye = product('Gentamicin Eye Drops', 'Drops', 'Bottle'),
      ear = product('Gentamicin Ear Drops', 'Drops', 'Bottle');
    expect(typeFit(eye, 'Gentamicin eye drops')).toBeGreaterThan(
      typeFit(ear, 'Gentamicin eye drops'),
    );
    expect(typeFit(ear, 'Gentamicin ear drops')).toBeGreaterThan(
      typeFit(eye, 'Gentamicin ear drops'),
    );
  });
});
