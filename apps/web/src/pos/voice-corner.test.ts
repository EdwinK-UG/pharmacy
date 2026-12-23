import { describe, expect, it } from 'vitest';
import type { PosProductRecord } from './RetailPos.js';
import { matchList, offered, typeFit } from './voice-recovery-match.js';
import { ordersIn, readOrders, stockFamilies, withUnlisted } from './voice-reread.js';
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
