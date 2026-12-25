import { describe, expect, it } from 'vitest';
import type { PosProductRecord } from './RetailPos.js';
import { matchList, offered, typeFit } from './voice-recovery-match.js';
import { ordersIn, readOrders, stockFamilies, withPlus, withUnlisted } from './voice-reread.js';
import { extractStrength, matchesStrength } from './voice-strength.js';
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
  it.each([
    ['No, make it three.', '3? tablet'],
    ['Sorry, make that three strips.', '3? strip'],
    ['No, three tablets.', '3? tablet'],
    ['No, three.', '3? tablet'],
    // It is not said what is meant.
    ['No.', '0 tablet'],
  ])('changes the count of a finished order: "%s"', (end, count) => {
    expect(split(`Two tablets of Furosemide 40 mg. ${end}`)).toEqual([
      `Furosemide | 40 mg | ${count}`,
    ]);
    expect(
      split(`Two tablets of Furosemide 40 mg. ${end} Four tablets of Losartan 50 mg.`),
    ).toEqual([`Furosemide | 40 mg | ${count}`, 'Losartan | 50 mg | 4 tablet']);
  });
  it.each(['Cancel that.', 'Remove the last one.', 'No, cancel it.'])(
    'marks only the last order as taken back: "%s"',
    (end) => {
      const text = `Four tablets of Losartan 50 mg. Two tablets of Furosemide 40 mg. ${end} Ten tablets of Metformin 500 mg.`;
      expect(ordersIn(stock, text).map((o) => !!o.cancelled)).toEqual([false, true, false]);
      expect(split(text)[1]).toBe('Furosemide | 40 mg | 2 tablet');
    },
  );
});

describe('one name or one count for several orders', () => {
  it('gives the count to every order it was said for', () => {
    const text = 'Furosemide 40 mg and Metformin 500 mg, ten tablets each.';
    expect(split(text)).toEqual(['Furosemide | 40 mg | ', 'Metformin | 500 mg | 10 tablet']);
    expect(ordersIn(stock, text)[0]?.each).toEqual({ qty: 10, unit: 'tablet' });
    const names = ordersIn(stock, 'Panadol and Flagyl, two strips each.');
    expect(names.map((o) => o.each?.qty ?? o.items.find((x) => x.kind === 'Q')?.qty)).toEqual([
      2, 2,
    ]);
  });
  it('does not give it to an order in another sentence or with a count of its own', () => {
    const text =
      'Losartan 50 mg. Two tablets of Furosemide 40 mg, Metformin 500 mg, ten tablets each.';
    expect(ordersIn(stock, text).map((o) => o.each)).toEqual([undefined, undefined, undefined]);
  });
  it('uses the name again for a second strength', async () => {
    const drugs = shop(
      product('Amlodipine 5mg', 'Tablet'),
      product('Amlodipine 10mg', 'Tablet'),
      product('Amitriptyline 10mg', 'Tablet'),
    );
    const read = (text: string) =>
      readOrders(drugs, new Int16Array(16000 * 6).fill(900), {
        read: () => Promise.resolve(text),
        end: () => Promise.resolve(0),
        search: () => Promise.reject(Error('offline')),
      });
    const { lines } = await read('Amlodipine 5 mg and 10 mg, ten tablets each.');
    expect(lines.map((l) => [l.qty, l.unit, l.strength, l.choices[0]?.id])).toEqual([
      [10, 'tablet', '5 mg', 'Amlodipine 5mg'],
      [10, 'tablet', '10 mg', 'Amlodipine 10mg'],
    ]);
    // Without "each" the count belongs to the last one only.
    const { lines: some } = await read('Amlodipine 5 mg and 10 mg, ten tablets.');
    expect(some.map((l) => l.qty)).toEqual([0, 10]);
    const { lines: none } = await read('Amlodipine 5 mg and 40 mg, ten tablets each.');
    expect(none[1]).toMatchObject({
      unsure: true,
      choices: [],
      listed: { name: 'Amlodipine', strengths: ['5 mg', '10 mg'] },
    });
  });
  it('keeps two strengths together when stock has that tablet', () => {
    const drugs = shop(product('Losartan 50mg/12.5 28s', 'Tablet'), product('Losartan 50mg'));
    const [order, ...more] = ordersIn(drugs, 'Losartan 50 mg and 12.5 mg, ten tablets.');
    expect(more).toEqual([]);
    expect(order?.items.map((x) => x.kind).join('')).toBe('NMQ');
    const two = ordersIn(drugs, 'Losartan 50 mg and 12.5 mg, ten tablets each.');
    expect(two.map((o) => !!o.sameName)).toEqual([false, true]);
  });
});

describe('strengths that were said without a unit or in short', () => {
  const drugs = shop(
    product('Coartem 80/480 6s', 'Tablet'),
    product('Coartem 24s', 'Tablet'),
    product('Losartan 100/25mg H 28s', 'Tablet'),
    product('Losartan 50mg', 'Tablet'),
    product('Augmentin 625mg', 'Tablet'),
    product('Augmentin 457mg/5ml', 'Syrup', 'Bottle'),
    product('Azithromycin 250mg', 'Tablet'),
    product('Vitamin B12', 'Tablet'),
  );
  const strength = (text: string) => {
    const [order, ...more] = ordersIn(drugs, text);
    expect(more).toEqual([]);
    const [n, m] = ['N', 'M'].map((k) => order?.items.find((x) => x.kind === k));
    return [
      n && text.slice(n.from, n.to),
      m && (m.strength ?? extractStrength(text.slice(m.from, m.to)).strength),
      !!m?.doubt,
    ];
  };
  it.each([
    ['Coartem 80 480, six tablets.', ['Coartem', '80 mg + 480 mg', false]],
    ['Coartem 80/480, six tablets.', ['Coartem', '80 mg + 480 mg', false]],
    // "Eighty four-eighty" is written like this.
    ['Autumn 8480, six tablets.', ['Autumn', '80 mg + 480 mg', true]],
    ['Losartan H125, ten tablets.', ['Losartan H', '100 mg + 25 mg', true]],
    ['Augmentin 6 25 mg, ten tablets.', ['Augmentin', '625 mg', true]],
    ['Azithromycin to 50 mg, six tablets.', ['Azithromycin', '250 mg', true]],
    ['One bottle of Augmentin 457 mg/5 mg.', ['Augmentin', '457 mg/5 ml', true]],
  ])('reads "%s"', (text, expected) => {
    expect(strength(text)).toEqual(expected);
  });
  it.each([
    // The figure is part of the name, or stock has no such strength under a name like it.
    ['Vitamin B12, ten tablets.', ['Vitamin B12', undefined, false]],
    ['Augmentin 125, ten tablets.', ['Augmentin 125', undefined, false]],
    ['Losartan to 50 mg, six tablets.', ['Losartan to', '50 mg', false]],
    ['Augmentin 7 25 mg, ten tablets.', ['Augmentin 7', '25 mg', false]],
  ])('leaves "%s" as it is', (text, expected) => {
    expect(strength(text)).toEqual(expected);
  });
  it('knows two strengths on a label without units, and never takes one for the pair', () => {
    const label = (name: string, asked: string) => matchesStrength(product(name), asked);
    expect(label('Coartem 80/480 6s', '80 mg + 480 mg')).toBe(true);
    expect(label('Losartan 50mg/12.5 Uk 28s', '50 mg + 12.5 mg')).toBe(true);
    expect(label('Losartan 50mg/12.5 Uk 28s', '50 mg')).toBe(false);
    expect(label('Augmentin 457mg/5ml', '457 mg/5 ml')).toBe(true);
    expect(label('Co-Artesiane 180/120ml', '180 mg + 120 mg')).toBe(false);
    expect(label('Mixtard 30/70', '30 mg + 70 mg')).toBe(false);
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
  it('does not ask about a brand that contains one of them', async () => {
    const brand = {
      ...product('Zentacloamp 500mg Caps', 'Capsule', 'Capsule'),
      genericName: 'Ampicillin + Cloxacillin',
    };
    const { lines } = await readOrders(
      new Map([...both, [brand.id, brand]]),
      new Int16Array(64000),
      {
        read: () => Promise.resolve('Four capsules of Zentacloamp 500 mg.'),
        end: () => Promise.reject(Error('Not needed')),
        search: () => Promise.reject(Error('No recheck')),
      },
    );
    expect(lines[0]).not.toHaveProperty('either');
    expect(lines[0]?.choices[0]?.id).toBe(brand.id);
  });
  it('does not ask when the start was heard', async () => {
    for (const name of ['Cloxacillin', 'Kloxacillin', 'Flucloxacillin', 'Vlucloxacillin'])
      expect(await read(`Eight capsules of ${name} 250 mg.`)).not.toHaveProperty('either');
    expect(await read('Eight capsules of Ameprazole 20 mg.')).not.toHaveProperty('either');
  });
});

describe('names with a short ending', () => {
  const both = shop(
    product('Zentamol 8mg 100s'),
    product('Zentamol P 8mg 100s'),
    product('Zentamol 4mg 100s'),
  );
  const read = async (heard: string) => {
    const { lines } = await readOrders(both, new Int16Array(16000 * 4), {
      read: () => Promise.resolve(heard),
      end: () => Promise.reject(Error('Not needed')),
      search: () => Promise.reject(Error('No recheck')),
    });
    return lines[0];
  };
  it('asks which one when a word is left that the shorter name does not explain', async () => {
    const line = await read('Zentamol day 8 mg, ten tablets.');
    expect(line).toMatchObject({ unsure: true, either: ['Zentamol', 'Zentamol P'], qty: 10 });
    expect(line?.choices.slice(0, 2).map((p) => p.id)).toEqual([
      'Zentamol 8mg 100s',
      'Zentamol P 8mg 100s',
    ]);
  });
  it('does not ask when the name is clear, was cut in two or has no other in stock', async () => {
    for (const [name, id] of [
      ['Zentamol', 'Zentamol 8mg 100s'],
      ['Zenta mol', 'Zentamol 8mg 100s'],
      ['Zentamol please', 'Zentamol 8mg 100s'],
      ['Zentamol P', 'Zentamol P 8mg 100s'],
      ['Zentamol page', 'Zentamol P 8mg 100s'],
    ] as const) {
      const line = await read(`${name} 8 mg, ten tablets.`);
      expect(line).not.toHaveProperty('either');
      expect(line?.choices[0]?.id).toBe(id);
    }
    // There is no Zentamol P in this strength.
    expect(await read('Zentamol day 4 mg, ten tablets.')).not.toHaveProperty('either');
  });
});

describe('names that already have an ending', () => {
  it('does not ask for a misheard XR', async () => {
    const all = shop(
      product('Glucozent 500mg 100s', 'Tablet'),
      product('Glucozent XR 500mg 90s', 'Tablet'),
      product('Glucozent N 500mg 30s', 'Tablet'),
    );
    const { lines } = await readOrders(all, new Int16Array(16000 * 4), {
      read: () => Promise.resolve('Ten tablets of Glucozent ex are 500 mg.'),
      end: () => Promise.reject(Error('Not needed')),
      search: () => Promise.reject(Error('No recheck')),
    });
    expect(lines[0]).not.toHaveProperty('either');
    expect(lines[0]?.choices[0]?.id).toBe('Glucozent XR 500mg 90s');
  });
});

describe('Plus and other endings in stock', () => {
  const all = shop(
    product('Zentazan 150mg Tabs', 'Tablet'),
    product('Zentazan Plus 150mg/12.5mg 30s', 'Tablet'),
    product('Zentalox Syp 350ml', 'Suspension', 'Bottle'),
    product('Zentalox Plus Susp 350ml', 'Suspension', 'Bottle'),
    product('Zentomex 50s', 'Tablet', 'Tablet'),
    product('Zentomex 5mg Tabs', 'Tablet', 'Tablet'),
    product('Zentomex-D tabs 30s', 'Tablet'),
  );
  const read = async (heard: string) => {
    const { lines } = await readOrders(all, new Int16Array(16000 * 4), {
      read: () => Promise.resolve(heard),
      end: () => Promise.reject(Error('Not needed')),
      search: () => Promise.reject(Error('No recheck')),
    });
    return lines;
  };
  it('keeps the Plus of a name before a strength', async () => {
    const [line] = await read('Four bottles of Zentalox Plus 350 ml.');
    expect(line).toMatchObject({ name: 'Zentalox Plus', strength: '350 ml', qty: 4 });
    expect(line?.choices[0]?.id).toBe('Zentalox Plus Susp 350ml');
  });
  it('asks when the Plus is only listed with a second strength', async () => {
    const [line] = await read('Zentazan Plus 150 mg, four tablets.');
    expect(line).toMatchObject({ unsure: true, either: ['Zentazan', 'Zentazan Plus'] });
    expect(line?.choices[1]?.id).toBe('Zentazan Plus 150mg/12.5mg 30s');
    expect((await read('Zentazan 150 mg, four tablets.'))[0]).not.toHaveProperty('either');
  });
  it('still joins two strengths', async () => {
    const [line, more] = await read('Zentazan 150 mg plus 12.5 mg, four tablets.');
    expect(line).toMatchObject({ name: 'Zentazan', strength: '150 mg + 12.5 mg', qty: 4 });
    expect(line?.choices[0]?.id).toBe('Zentazan Plus 150mg/12.5mg 30s');
    expect(more).toBeUndefined();
    const all = await read('Four tablets of Zentazan 150 mg 12.5 mg.');
    expect(all.map((l) => [l.qty, l.strength, l.choices[0]?.id])).toEqual([
      [4, '150 mg + 12.5 mg', 'Zentazan Plus 150mg/12.5mg 30s'],
    ]);
  });
  it('knows a Plus that was written as a sign', async () => {
    const [line] = await read('Four bottles of Zentalux + 350 ml.');
    expect(line).toMatchObject({ strength: '350 ml', qty: 4 });
    expect(line?.choices[0]?.id).toBe('Zentalox Plus Susp 350ml');
    for (const heard of ['Zentasan +150 mg, four tablets.', 'Zentazan + 150mg, four tablets.'])
      expect((await read(heard))[0]).toMatchObject({
        strength: '150 mg',
        qty: 4,
        either: ['Zentazan', 'Zentazan Plus'],
      });
  });
  it('asks about a sign that is left after the name', async () => {
    const near = shop(
      product('Zentus (P) Linctus 50ml', 'Syrup', 'Bottle'),
      product('Zentus Plus syp 50ml', 'Syrup', 'Bottle'),
      product('Zantas 50ml', 'Syrup', 'Bottle'),
      product('Zentadryl 50ml', 'Syrup', 'Bottle'),
    );
    const first = async (heard: string) =>
      (
        await readOrders(near, new Int16Array(16000 * 4), {
          read: () => Promise.resolve(heard),
          end: () => Promise.reject(Error('Not needed')),
          search: () => Promise.reject(Error('No recheck')),
        })
      ).lines[0];
    const line = await first('Zentus + 50 ml, one bottle.');
    expect(line?.choices.slice(0, 2).map((p) => p.id)).toContain('Zentus Plus syp 50ml');
    expect(await first('Zentadryl + 50 ml, one bottle.')).not.toHaveProperty('either');
  });
  it('leaves other signs alone', () => {
    for (const heard of [
      'Zentomex + 5 mg, four tablets.',
      'Zentazan 150 mg + 12.5 mg, four tablets.',
      'Zentazan 150 mg, two tablets + 350 ml Zentalox.',
    ])
      expect(withPlus(all, heard)).toBe(heard);
  });
  it('joins two strengths with a comma between them', async () => {
    const rows = await read('Zentazan 150 mg, 12.5 mg, four tablets.');
    expect(rows.map((l) => [l.qty, l.strength, l.choices[0]?.id])).toEqual([
      [4, '150 mg + 12.5 mg', 'Zentazan Plus 150mg/12.5mg 30s'],
    ]);
    const two = await read('Zentomex 5 mg, 150 mg Zentazan, four tablets.');
    expect(two.map((l) => l.strength)).toEqual(['5 mg', '150 mg']);
  });
  it('does not join two strengths that no tablet in stock has together', async () => {
    const all = await read('Zentomex 5 mg 10 mg, four tablets.');
    expect(all.map((l) => l.strength)).toEqual(['5 mg', '10 mg']);
  });
  it('puts the name as it is listed first, also when it is kept in another unit', async () => {
    const [line] = await read('Four tablets of Zentomex D.');
    expect(line?.choices[0]?.id).toBe('Zentomex-D tabs 30s');
  });
});

describe('the size of a bottle or tube after the strength', () => {
  const all = shop(
    product('Zentoxil Syrup 125mg 100ml', 'Syrup', 'Bottle'),
    product('Zentoxil Syrup 250mg 100ml', 'Syrup', 'Bottle'),
    product('Zentocort Cream 15g 2%', 'Cream', 'Tube'),
    product('Zentamol 500mg', 'Tablet', 'Tablet'),
    product('Zentadryl Syp 100ml', 'Syrup', 'Bottle'),
  );
  const read = async (heard: string) => {
    const { lines } = await readOrders(all, new Int16Array(16000 * 4), {
      read: () => Promise.resolve(heard),
      end: () => Promise.reject(Error('Not needed')),
      search: () => Promise.reject(Error('No recheck')),
    });
    return lines.map((l) => [l.qty, l.unit, l.strength, l.choices[0]?.id]);
  };
  const syrup = [2, 'bottle', '125 mg + 100 ml', 'Zentoxil Syrup 125mg 100ml'];
  it('stays in one order and keeps the count', async () => {
    for (const heard of [
      'Two bottles of Zentoxil 125 mg 100 ml.',
      'Zentoxil 125 mg, 100 ml, two bottles.',
      '125 mg Zentoxil 100 ml, two bottles.',
    ])
      expect(await read(heard)).toEqual([syrup]);
    for (const [heard, strength] of [
      ['2% 15 g', '2% + 15 g'],
      ['15 g 2%', '15 g + 2%'],
    ])
      expect(await read(`One tube of Zentocort ${heard}.`)).toEqual([
        [1, 'tube', strength, 'Zentocort Cream 15g 2%'],
      ]);
  });
  it('does not take the size of the next order', async () => {
    expect(
      await read('Zentoxil 125 mg 100 ml, two bottles. Zentamol 500 mg, ten tablets.'),
    ).toEqual([syrup, [10, 'tablet', '500 mg', 'Zentamol 500mg']]);
    expect(await read('Ten tablets of Zentamol 500 mg. 100 ml Zentadryl, one bottle.')).toEqual([
      [10, 'tablet', '500 mg', 'Zentamol 500mg'],
      [1, 'bottle', '100 ml', 'Zentadryl Syp 100ml'],
    ]);
  });
  it('offers no other size when that one is not listed', async () => {
    const [row, more] = await read('Two bottles of Zentoxil 125 mg 60 ml.');
    expect(row?.slice(0, 2)).toEqual([2, 'bottle']);
    expect(row?.[3]).toBeUndefined();
    expect(more).toBeUndefined();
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

describe('an order without a strength before one that starts with its name', () => {
  it.each([
    'Two tubes of Diclofenac gel. Furosemide 40 mg, 10 tablets.',
    'Two tubes of Diclofenac gel, Furosemide 40 mg, 10 tablets.',
    'Two tubes of Diclofenac gel and Furosemide 40 mg, 10 tablets.',
    'Two tubes of Diclofenac gel Furosemide 40 mg, 10 tablets.',
  ])('keeps both names in "%s"', (text) => {
    expect(split(text)).toEqual(['Diclofenac |  | 2 tube', 'Furosemide | 40 mg | 10 tablet']);
  });
  it('parts the names when neither order has a strength', () => {
    expect(split('2 strips of Panadol. Flagyl, 10 tablets.')).toEqual([
      'Panadol |  | 2 strip',
      'Flagyl |  | 10 tablet',
    ]);
  });
  it('parts them in the middle of a longer list', () => {
    const text =
      'Losartan 50 mg, 10 tablets. 2 strips of Panadol. Furosemide 40 mg, 5 tablets. 500 mg Metformin, 6 tablets.';
    expect(split(text)).toEqual([
      'Losartan | 50 mg | 10 tablet',
      'Panadol |  | 2 strip',
      'Furosemide | 40 mg | 5 tablet',
      'Metformin | 500 mg | 6 tablet',
    ]);
  });
  it('leaves a name with a mark or "and" in it whole when there is one order', () => {
    expect(split('Ferrous and folic acid, 30 tablets.')).toHaveLength(1);
    expect(split('30 tablets of ferrous, folic acid.')).toHaveLength(1);
    expect(split('2 tablets of Furosemide. Forte 40 mg.')).toHaveLength(1);
  });
  it('knows a Plus that ends the order and was written as a sign', () => {
    const all = shop(
      product('Zentalox Susp 150ml', 'suspension', 'Bottle'),
      product('Zentalox Plus Susp 350ml', 'suspension', 'Bottle'),
      product('Kentamol 500mg', 'tablet'),
    );
    expect(withPlus(all, '2 bottles of Zentalox+. Kentamol 500 mg, 10 tablets.')).toBe(
      '2 bottles of Zentalox Plus. Kentamol 500 mg, 10 tablets.',
    );
    expect(withPlus(all, 'Zentalox +, 2 bottles')).toBe('Zentalox Plus, 2 bottles');
    // Without a Plus in stock it stays a sign.
    expect(withPlus(all, '2 strips of Kentamol+.')).toBe('2 strips of Kentamol+.');
  });
  it('puts the form that was said first within one brand', async () => {
    const all = shop(
      product('Zentadine Oint', 'ointment', 'Tube'),
      product('Zentadine Antiseptic Cream', 'cream', 'Tube'),
    );
    const first = async (text: string) => {
      const reader = { read: async () => text, end: async () => 0, search: async () => null };
      const { lines } = await readOrders(all, new Int16Array(16000), reader as never);
      return lines[0]?.choices[0]?.id;
    };
    expect(await first('One tube of Zentadine cream.')).toBe('Zentadine Antiseptic Cream');
    expect(await first('One tube of Zentadine ointment.')).toBe('Zentadine Oint');
  });
});
describe('two strengths written as one figure', () => {
  const all = shop(
    product('Zentavus tabs 50mg/500mg 60s', 'Tablet', 'Tablet'),
    product('Zentavus 50mg 56s', 'Tablet', 'Tablet'),
    product('Zentomen 5500mg sachet', 'Sachet', 'Sachet'),
    product('Zentomen 50mg/500mg', 'Tablet', 'Tablet'),
  );
  const strengths = (heard: string) =>
    ordersIn(all, heard).map((o) => o.items.find((x) => x.kind === 'M'));
  it('reads 5500 mg as 50/500, to be checked', () => {
    for (const figure of ['5500 mg', '50,500 mg', '50500 mg'])
      expect(strengths(`Ten tablets of Zentavus ${figure}.`)).toEqual([
        expect.objectContaining({ strength: '50 mg + 500 mg', doubt: true }),
      ]);
  });
  it('reads a figure with a comma as one, also before the name', () => {
    const one = shop(product('Zentykaa 1000mg Tabs', 'Tablet', 'Tablet'));
    for (const heard of ['1,000 mg Zentykaa, two tablets.', 'Zentykaa 1,000 mg, two tablets.']) {
      const [line] = matchList(one, heard);
      const [m] = ordersIn(one, heard).map((o) => o.items.find((x) => x.kind === 'M'));
      expect(heard.slice(m?.from, m?.to)).toBe('1,000 mg');
      expect(line).toMatchObject({ qty: 2, strength: '1000 mg' });
    }
  });
  it('keeps a strength that is listed as it was written', () => {
    expect(strengths('Two sachets of Zentomen 5500 mg.')[0]?.strength).toBeUndefined();
    expect(strengths('Ten tablets of Zentavus 1000 mg.')[0]?.strength).toBeUndefined();
  });
});

describe('names that stock cannot answer with one product', () => {
  const line = (name: string, unit: string) => ({
    name,
    unit,
    qty: 2,
    strength: '',
    uncertain: false,
    inferred: false,
    choices: [],
    confidence: 0,
    gap: 0,
    ambiguous: true,
    unsure: true,
  });
  it('asks which one when a name of separate letters rhymes with another', () => {
    const drugs = shop(product('HCG Strips', '', 'Strip'), product('HCT 25mg', 'Tablet'));
    const asked = withUnlisted(drugs, line('HCT', 'strip'));
    expect(asked).toMatchObject({ unsure: true, either: ['HCT', 'HCG'] });
    expect(asked.choices).toHaveLength(2);
    // Nobody buys tablets of a test strip, and a strength settles it too.
    expect(withUnlisted(drugs, line('HCT', 'tablet')).either).toBeUndefined();
    expect(withUnlisted(drugs, { ...line('HCT', 'strip'), strength: '25 mg' }).either).toBe(
      undefined,
    );
  });
  it('lists what there is when only a kind of product was asked for', () => {
    const drugs = shop(
      product('Benylin Dry Cough 100ml', 'Syrup'),
      product('Cough Linctus 200ml', 'Syrup'),
      product('Cough Lozenges', 'Lozenge'),
      product('Panadol Syrup', 'Syrup'),
    );
    const asked = withUnlisted(drugs, line('cough syrup', 'bottle'));
    expect(asked).toMatchObject({ unsure: true, kind: 'cough syrup' });
    expect(asked.choices.map((p) => p.id)).toEqual([
      'Benylin Dry Cough 100ml',
      'Cough Linctus 200ml',
    ]);
    expect(withUnlisted(drugs, line('dry cough syrup', 'bottle')).kind).toBeUndefined();
  });
  it('puts a label with "mg" before one that only has the figure', async () => {
    const drugs = shop(
      product('Zentarol 50 28s', 'Tablet'),
      product('Zentorol 50mg', 'Tablet'),
      product('Zentorol 50', 'Tablet'),
      product('Mirtavol 500', 'Tablet'),
    );
    const names = (text: string) => matchList(drugs, text)[0]?.choices.map((p) => p.id);
    expect(names('Ten tablets of Zentorol 50 mg')).toEqual(['Zentorol 50mg', 'Zentorol 50']);
    expect(names('Ten tablets of Zentaral 50 mg')?.[0]).toBe('Zentorol 50mg');
    expect(names('Ten tablets of Mirtavol 500 mg')).toEqual(['Mirtavol 500']);
  });
  it('finds capsules that were asked for as tablets, after any real tablets', () => {
    const capsule = product('Omeprazole 20mg', 'Capsule'),
      tablet = product('Omeprazole 20mg EC', 'Tablet');
    expect(offered(capsule, 'tablet', true)).toBe(true);
    // Only when the name is close.
    expect(offered(capsule, 'tablet')).toBe(false);
    const [asked] = matchList(shop(capsule, tablet), 'Ten tablets of omeprazole 20 mg');
    expect(asked?.choices.map((p) => p.id)).toEqual(['Omeprazole 20mg EC', 'Omeprazole 20mg']);
  });
});

describe('a medicine that stock also has in mixtures', () => {
  const of = (genericName: string, p: PosProductRecord) => ({ ...p, genericName });
  const kit = of('Zentazole + Mirtamycin + Lorvidazole', product('Zykit', 'Tablet', 'Tablet'));
  const read = async (all: ReturnType<typeof shop>, text: string) => {
    const reader = { read: async () => text, end: async () => 0, search: async () => null };
    const { lines } = await readOrders(all, new Int16Array(16000), reader as never);
    const line = lines[0] && withUnlisted(all, lines[0]);
    return { ...line, ids: line?.choices.map((p) => p.id) };
  };
  it('puts the medicine by itself before a kit that contains it, whatever the form', async () => {
    const all = shop(
      { ...kit, strengthValue: '150mg + 1g + 1g' },
      product('Zentazole 150mg Uk', 'Capsule'),
      product('Zentazole 50mg', 'Capsule'),
    );
    expect((await read(all, 'Ten tablets of Zentazole 150 mg.')).ids?.[0]).toBe(
      'Zentazole 150mg Uk',
    );
  });
  it('finds a brand that has only this medicine in it', async () => {
    const all = shop(kit, of('Zentazole', product('Flozent 200mg', 'Tablet')));
    expect((await read(all, 'Ten tablets of Zentazole.')).ids?.[0]).toBe('Flozent 200mg');
  });
  it('asks when nothing that fits has only this medicine in it', async () => {
    const syrup = of('Zentazole + Mirtamycin', product('Zyrup 100ml', 'Syrup', 'Bottle'));
    const asked = await read(shop(syrup), 'Two bottles of Zentazole.');
    expect(asked).toMatchObject({ unsure: true, mixed: 'Zentazole', ids: ['Zyrup 100ml'] });
    expect(await read(shop(kit), 'Ten tablets of Zentazole.')).toMatchObject({
      unsure: true,
      mixed: 'Zentazole',
    });
  });
  it('leaves a mixture alone that was asked for by its name or by what is in it', async () => {
    const all = shop(
      kit,
      of('Zentazole + Mirtamycin', product('Zentazole Plus', 'Tablet', 'Tablet')),
      product('Zentazole 200mg', 'Tablet', 'Tablet'),
    );
    for (const [text, id] of [
      ['Ten tablets of Zykit.', 'Zykit'],
      ['Ten tablets of Zentazole Plus.', 'Zentazole Plus'],
    ]) {
      const line = await read(all, text ?? '');
      expect(line.ids?.[0]).toBe(id);
      expect(line.mixed).toBeUndefined();
    }
    // Heard badly, or with the strength of the mixture, it is still the brand.
    const brand = { ...kit, strengthValue: '80mg + 480mg' };
    for (const text of ['Ten tablets of Zykid.', 'Ten tablets of Zykit 80/480 mg.'])
      expect((await read(shop(brand), text)).mixed).toBeUndefined();
    const strong = await read(shop(brand), 'Ten tablets of Zentazole 80/480 mg.');
    expect(strong.mixed).toBeUndefined();
    for (const name of ['Zentazole and Mirtamycin', 'Zentazole Mirtamycin'])
      expect((await read(shop(kit), `Ten tablets of ${name}.`)).mixed).toBeUndefined();
  });
});
