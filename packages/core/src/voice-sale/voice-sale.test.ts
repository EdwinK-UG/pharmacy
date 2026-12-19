import { rebuildProjections, rowToOp } from '../projections.js';
import {
  DEFAULT_PHARMACY_SYNONYMS,
  PharmacySearchIndex,
  generateSyntheticProducts,
} from '@dawa/search';
import { describe, expect, it } from 'vitest';
import { auditCategoryOf, describeOp } from '../audit.js';
import { requiredPermissions } from '../permissions.js';
import { DEFAULT_APP_SETTINGS, parseSettingValue, settingsFromRows } from '../settings.js';
import { addProduct, setupHarness, type TestHarness } from '../test-harness.js';
import {
  buildWorkingText,
  formatBaseUnitBreakdown,
  resolveSpokenQuantity,
  resolveVoiceLineMatch,
  type VoiceMatchProduct,
} from './match.js';
import {
  DURATION_PROMPT_TEXT,
  isProtectedVoiceName,
  parseVoiceOrder,
  splitVoiceSegments,
} from './parser.js';
import { phoneticCandidates, soundsLike } from './phonetic.js';
import {
  VOICE_SALE_FLAGS,
  VoiceSaleRecordedPayloadSchema,
  buildVoiceSaleRecord,
} from './record.js';
import { SOUND_ALIKE_GROUPS, detectSoundAlike } from './sound-alike.js';

function makeProduct(
  over: Partial<VoiceMatchProduct> & { id: string; brandName: string; genericName: string },
): VoiceMatchProduct {
  return {
    strengthValue: '500',
    strengthUnit: 'mg',
    dosageForm: 'tablet',
    kind: 'medicine',
    regClass: 'OTC',
    active: true,
    totalSellableBase: 200,
    units: [
      { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 200, splittable: true },
      { level: 'strip', name: 'Strip of 10', baseQty: 10, sellPriceUgx: 2000, splittable: true },
      { level: 'pack', name: 'Box of 100', baseQty: 100, sellPriceUgx: 18000, splittable: true },
    ],
    ...over,
  };
}

describe('voice sale: settings', () => {
  it('defaults voiceSale.enabled to false and parses booleans only', () => {
    expect(DEFAULT_APP_SETTINGS.voiceSale).toEqual({ enabled: false });
    const rows = settingsFromRows([{ key: 'voiceSale.enabled', value_json: 'true' }]);
    expect(rows.voiceSale.enabled).toBe(true);
    expect(parseSettingValue('voiceSale.enabled', true)).toBe(true);
    expect(() => parseSettingValue('voiceSale.enabled', 'yes')).toThrow();
  });
});

describe('voice sale: parser', () => {
  it.each([
    '.5 tablets',
    '½ tablet',
    'half a tablet twice daily for five days',
    '1 / 2 tablet',
    'one and a half tablets twice a day for seven days',
    '1/10 tablet',
  ])('refuses %s before parsing a dose', (expression) => {
    const line = parseVoiceOrder('Panadol ' + expression).lines[0];
    expect(line).toMatchObject({ qty: null, regimen: null });
    expect(line?.flags).toContain('fraction_not_allowed');
  });
  it.each([
    'for a child aged 5',
    'baby 8 months',
    'pregnant 24 weeks',
    'five milligrams',
    '20',
    'two pieces',
    'two cards',
    'one tablet twice daily for a month',
    '0',
    'two strips three tablets',
  ])('does not supply a count from %s', (text) => {
    expect(parseVoiceOrder('Panadol ' + text).lines[0]).toMatchObject({ qty: null, regimen: null });
  });
  it('keeps unresolved segments and matches only compatible units', () => {
    const p = makeProduct({ id: 'p', brandName: 'Panadol', genericName: 'paracetamol' });
    expect(parseVoiceOrder('Panadol 500 mg and ibuprofen two strips').lines).toHaveLength(2);
    expect(parseVoiceOrder('Panadol one strip and two tablets').lines.map((l) => l.qty)).toEqual([
      1, 2,
    ]);
    expect(parseVoiceOrder('Panadol 1 x 3 x 7').lines[0]?.qty).toBe(21);
    for (const text of ['two sachets', 'two capsules', 'one capsule twice daily for five days']) {
      const line = parseVoiceOrder('Panadol ' + text).lines[0];
      if (!line) throw new Error('Missing row');
      expect(resolveSpokenQuantity(line, p).qtyBase).toBeNull();
    }
  });
  it('preselects a lone screened name without an advisory', () => {
    for (const name of [
      'Alarid',
      'Alerid',
      'Vermor',
      'Vermox',
      'Brumax',
      'Brumox',
      'NovoRapid',
      'Agopen',
      'Lasix',
    ]) {
      const p = makeProduct({ id: 'p', brandName: name, genericName: 'ingredient' });
      const parsed = parseVoiceOrder(name + ' one strip').lines[0];
      if (!parsed) throw new Error('Missing row');
      const opts = {
        parsed,
        hits: [{ productId: 'p', score: 100 }],
        productsById: new Map([['p', p]]),
      };
      // An NDA number is no longer required (Edwin, 19 Dec 2026).
      const match = resolveVoiceLineMatch({ ...opts, ndaRegistered: null });
      expect(match.selectedProduct).toBe(p);
      expect(match.needsAttention).toBe(false);
      expect(match.flags).not.toContain('sound_alike');
      expect(match.soundAlikeLabel).toBeNull();
    }
  });
  it('parses spoken example order with digits, number words, and units', () => {
    const order = parseVoiceOrder(
      'Panadol 30 tablets, cetirizine one strip and hydrochlorothiazide two strips',
    );
    expect(order.lines).toHaveLength(3);
    expect(order.needsPharmacistContextCheck).toBe(false);

    expect(order.lines[0]).toMatchObject({
      productPhrase: 'Panadol',
      qty: 30,
      unitKind: 'tablet',
      regimen: null,
      flags: [],
    });
    expect(order.lines[1]).toMatchObject({
      productPhrase: 'cetirizine',
      qty: 1,
      unitKind: 'strip',
      regimen: null,
      flags: [],
    });
    expect(order.lines[2]).toMatchObject({
      productPhrase: 'hydrochlorothiazide',
      qty: 2,
      unitKind: 'strip',
      regimen: null,
      flags: [],
    });
  });

  it('handles English number words (a/an, teens, compound numbers) and all unit words', () => {
    const cases: [string, number, string][] = [
      ['amoxicillin a pack', 1, 'pack'],
      ['omeprazole a strip', 1, 'strip'],
      ['paracetamol twenty four tablets', 24, 'tablet'],
      ['ibuprofen twelve caps', 12, 'capsule'],
      ['vitamin c three boxes', 3, 'box'],
      ['cough syrup two bottles', 2, 'bottle'],
      ['clotrimazole cream one tube', 1, 'tube'],
      ['ORS five sachets', 5, 'sachet'],
    ];
    for (const [text, expectedQty, expectedUnit] of cases) {
      const res = parseVoiceOrder(text);
      expect(res.lines, text).toHaveLength(1);
      expect(res.lines[0]?.qty, text).toBe(expectedQty);
      expect(res.lines[0]?.unitKind, text).toBe(expectedUnit);
    }
  });

  it('parses spoken regimens into AxBxC via parseDosageShorthand', () => {
    const spoken = parseVoiceOrder('amoxicillin one tablet three times a day for seven days');
    expect(spoken.lines).toHaveLength(1);
    expect(spoken.lines[0]?.productPhrase).toBe('amoxicillin');
    expect(spoken.lines[0]?.qty).toBe(21);
    expect(spoken.lines[0]?.regimen?.shorthand).toBe('1x3x7');
    expect(spoken.lines[0]?.regimen?.suggestedBaseQty).toBe(21);
    expect(spoken.lines[0]?.regimen?.instructions).toBe('Take 1 tablet 3 times a day for 7 days');
    expect(spoken.lines[0]?.flags).not.toContain('duration_without_regimen');

    const twice = parseVoiceOrder('ciprofloxacin two twice daily for five days');
    expect(twice.lines[0]?.qty).toBe(20);
    expect(twice.lines[0]?.regimen?.shorthand).toBe('2x2x5');

    const shorthand = parseVoiceOrder('metronidazole 1x3x5');
    expect(shorthand.lines[0]?.productPhrase).toBe('metronidazole');
    expect(shorthand.lines[0]?.qty).toBe(15);
    expect(shorthand.lines[0]?.regimen?.shorthand).toBe('1x3x5');
  });

  it('refuses fractions and leaves quantity empty for the dispenser', () => {
    for (const text of [
      'panadol half strip',
      'cetirizine one and a half strips',
      'amoxicillin 1.5 strips',
      'paracetamol 1/2 pack',
    ]) {
      const res = parseVoiceOrder(text);
      expect(res.lines, text).toHaveLength(1);
      expect(res.lines[0]?.qty, text).toBeNull();
      expect(res.lines[0]?.flags, text).toContain('fraction_not_allowed');
    }
  });

  it('leaves quantity empty on duration without a regimen and gives the required prompt', () => {
    for (const text of [
      'amoxicillin for a week',
      'ciprofloxacin for five days',
      'amlodipine enough for a month',
    ]) {
      const res = parseVoiceOrder(text);
      expect(res.lines, text).toHaveLength(1);
      expect(res.lines[0]?.qty, text).toBeNull();
      expect(res.lines[0]?.regimen, text).toBeNull();
      expect(res.lines[0]?.flags, text).toContain('duration_without_regimen');
      expect(res.lines[0]?.promptNote, text).toBe(DURATION_PROMPT_TEXT);
    }
  });

  it('keeps an explicit quantity separate from duration and identifies word ages', () => {
    const line = parseVoiceOrder('Panadol two strips for a week').lines[0];
    expect(line).toMatchObject({ qty: 2, unitKind: 'strip', regimen: null });
    expect(line?.flags).toContain('duration_without_regimen');
    expect(parseVoiceOrder('Panadol for a five-year-old').contextKinds).toContain('child');
    expect(parseVoiceOrder('Panadol one tablet daily for a month').lines[0]?.qty).toBeNull();
  });
  it('flags context words without ever altering a spoken quantity', () => {
    const childOrder = parseVoiceOrder('paracetamol 20 tablets for a 4 year old child');
    expect(childOrder.lines).toHaveLength(1);
    expect(childOrder.lines[0]?.qty).toBe(20);
    expect(childOrder.lines[0]?.unitKind).toBe('tablet');
    expect(childOrder.lines[0]?.contextKinds).toContain('child');
    expect(childOrder.lines[0]?.flags).toContain('context_child');
    expect(childOrder.needsPharmacistContextCheck).toBe(true);

    const pregnantOrder = parseVoiceOrder('folic acid 30 tablets pregnant');
    expect(pregnantOrder.lines[0]?.qty).toBe(30);
    expect(pregnantOrder.lines[0]?.contextKinds).toContain('pregnant');
    expect(pregnantOrder.lines[0]?.flags).toContain('context_pregnant');
    expect(pregnantOrder.needsPharmacistContextCheck).toBe(true);

    const breastfeedingOrder = parseVoiceOrder('paracetamol 10 tablets breastfeeding');
    expect(breastfeedingOrder.lines[0]?.qty).toBe(10);
    expect(breastfeedingOrder.lines[0]?.contextKinds).toContain('breastfeeding');
    expect(breastfeedingOrder.lines[0]?.flags).toContain('context_breastfeeding');
    expect(breastfeedingOrder.needsPharmacistContextCheck).toBe(true);

    const babyOrder = parseVoiceOrder('ORS 2 sachets for baby');
    expect(babyOrder.lines[0]?.qty).toBe(2);
    expect(babyOrder.lines[0]?.contextKinds).toContain('child');
    expect(babyOrder.needsPharmacistContextCheck).toBe(true);

    const infantOrder = parseVoiceOrder('zinc 10 tablets infant 8 months');
    expect(infantOrder.lines[0]?.qty).toBe(10);
    expect(infantOrder.lines[0]?.contextKinds).toContain('child');
    expect(infantOrder.needsPharmacistContextCheck).toBe(true);

    const elderlyOrder = parseVoiceOrder('amlodipine 30 tablets elderly');
    expect(elderlyOrder.lines[0]?.qty).toBe(30);
    expect(elderlyOrder.lines[0]?.contextKinds).toContain('elderly');
    expect(elderlyOrder.lines[0]?.flags).toContain('context_elderly');
    // Elderly flags context_elderly but does not trigger the child/pregnancy pharmacist check.
    expect(elderlyOrder.needsPharmacistContextCheck).toBe(false);

    const kidOrder = parseVoiceOrder('cetirizine 1 strip for my daughter');
    expect(kidOrder.lines[0]?.qty).toBe(1);
    expect(kidOrder.lines[0]?.flags).toContain('context_child');
  });

  it('keeps strength words as search hints and never mistakes them for quantities', () => {
    const withMg = parseVoiceOrder('paracetamol 500 mg two strips');
    expect(withMg.lines[0]?.strengthHint).toBe('500mg');
    expect(withMg.lines[0]?.qty).toBe(2);
    expect(withMg.lines[0]?.unitKind).toBe('strip');
    expect(withMg.lines[0]?.searchQuery).toContain('500');

    const withBareStrength = parseVoiceOrder('amoxicillin 500 1x3x7');
    expect(withBareStrength.lines[0]?.strengthHint).toBe('500');
    expect(withBareStrength.lines[0]?.qty).toBe(21);
    expect(withBareStrength.lines[0]?.regimen?.shorthand).toBe('1x3x7');

    const withMilligrams = parseVoiceOrder('amoxicillin 250 milligrams');
    expect(withMilligrams.lines[0]?.strengthHint).toBe('250mg');
    expect(withMilligrams.lines[0]?.qty).toBeNull();
    expect(withMilligrams.lines[0]?.flags).toContain('no_quantity');

    const withSlash = parseVoiceOrder('coartem 20/120 one pack');
    expect(withSlash.lines[0]?.strengthHint).toBe('20/120');
    expect(withSlash.lines[0]?.qty).toBe(1);
    expect(withSlash.lines[0]?.unitKind).toBe('pack');
  });

  it('splits long multi-item orders on commas, and, plus, also, then, and newlines', () => {
    const raw = [
      'Panadol 500 mg 2 strips, cetirizine 1 strip and ibuprofen 400 mg 10 tablets',
      'omeprazole 20 mg 14 capsules plus vitamin c 1 pack',
      'also artemether and lumefantrine 1 pack then ORS 3 sachets',
    ].join('\n');
    const segments = splitVoiceSegments(raw);
    expect(segments).toHaveLength(7);
    const parsed = parseVoiceOrder(raw);
    expect(parsed.lines).toHaveLength(7);
    // "artemether and lumefantrine" stays intact as one combination medicine
    expect(parsed.lines[5]?.productPhrase.toLowerCase()).toContain('artemether');
    expect(parsed.lines[5]?.productPhrase.toLowerCase()).toContain('lumefantrine');
    expect(parsed.lines[5]?.qty).toBe(1);
    expect(parsed.lines[6]?.qty).toBe(3);
  });

  it('is strictly deterministic and produces word-by-word tokens with null v2 rule slot', () => {
    const input = 'Panadol 500 mg one tablet three times a day for seven days, cetirizine 2 strips';
    const a = parseVoiceOrder(input);
    const b = parseVoiceOrder(input);
    expect(a).toEqual(b);
    expect(a.lines[0]?.tokens.length).toBeGreaterThan(0);
    expect(a.lines[0]?.suggestedByRule).toBeNull();
  });
});

describe('voice sale: sound-alike and stock matching', () => {
  it('never reuses a patient age as the length of a course', () => {
    const line = parseVoiceOrder('Panadol one tablet twice daily for 3 weeks old').lines[0];
    expect(line?.regimen).toBeNull();
    expect(line?.qty).toBeNull();
    expect(line?.contextKinds).toContain('child');
  });
  it('preserves compound names, numbered variants and meaningful suffixes', () => {
    for (const name of ['Brumax Plus Tablets', 'NovoMix 30 Flexpen', 'Panadol Baby and Infant']) {
      const order = parseVoiceOrder(name);
      expect(order.lines).toHaveLength(1);
      expect(order.lines[0]?.qty).toBeNull();
      expect(order.lines[0]?.searchQuery).toContain(name.split(' ')[1]);
    }
    expect(detectSoundAlike('Clarix500', ['Clavix'])).toBeTruthy();
    expect(detectSoundAlike('Vermorex', ['Vermox'])).toBeTruthy();
    expect(detectSoundAlike('Agohal', ['Agocal'])).toBeTruthy();
  });
  it('never treats pack contents as sale units or substitutes the largest unit', () => {
    const product = makeProduct({ id: 'p', brandName: 'P', genericName: 'G' });
    const strip = { level: 'strip', name: 'Strip', baseQty: 10, splittable: true, sellPriceUgx: 1 };
    const pack = { ...strip, level: 'pack', name: 'Pack of 10 strips', baseQty: 100 };
    const check = (text: string, units: typeof product.units) => {
      const line = parseVoiceOrder('Panadol ' + text).lines[0];
      if (!line) throw new Error('No line');
      return resolveSpokenQuantity(line, { ...product, units }).qtyBase;
    };
    const tablet = { ...strip, level: 'tablet', name: 'Tablet', baseQty: 1 };
    expect(check('two packs', [tablet, strip])).toBeNull();
    expect(check('two strips', [tablet, pack])).toBeNull();
    expect(check('two strips', [tablet, pack, strip])).toBe(20);
  });

  it('does not select a fuzzy single-stock variant or suppress an exact variant outside the first three', () => {
    const parsed = parseVoiceOrder('Panadol Extra two tablets').lines[0];
    if (!parsed) throw new Error('Missing parsed line');
    const products = ['Panadol Advance', 'Panadol', 'Panadol Night', 'Panadol Extra'].map((name) =>
      makeProduct({ id: name, brandName: name, genericName: 'Paracetamol' }),
    );
    const match = (names: typeof products) =>
      resolveVoiceLineMatch({
        parsed,
        hits: names.map((p, i) => ({ productId: p.id, score: 100 - 20 * i })),
        productsById: new Map(names.map((p) => [p.id, p])),
        ndaRegistered: new Set(names.map((p) => p.id)),
      });
    expect(match(products.slice(0, 1)).selectedProduct).toBeNull();
    expect(match(products).selectedProduct?.id).toBe('Panadol Extra');
    const exact = products[3];
    if (!exact) throw new Error('Missing fixture');
    const variant = { ...exact, id: 'different', strengthValue: '250' };
    expect(match([exact, ...products.slice(0, 2), variant]).selectedProduct).toBe(exact);
  });
  it('matches a strip on products saved with the older blister level', () => {
    const line = parseVoiceOrder('Panadol two strips').lines[0];
    if (!line) throw new Error('No line');
    const units = [
      { level: 'tablet', name: 'Tablet', baseQty: 1, splittable: true, sellPriceUgx: 1 },
      { level: 'blister', name: 'Blister (10)', baseQty: 10, splittable: true, sellPriceUgx: 10 },
    ];
    const product = makeProduct({ id: 'p', brandName: 'Panadol', genericName: 'G', units });
    expect(resolveSpokenQuantity(line, product).qtyBase).toBe(20);
    expect(parseVoiceOrder('Panadol two blisters').lines[0]?.unitKind).not.toBe('strip');
  });
  it('reads register names that repeat the form and strength, without dropping qualifiers', () => {
    const pick = (text: string, products: VoiceMatchProduct[]) => {
      const parsed = parseVoiceOrder(text).lines[0];
      if (!parsed) throw new Error('No line');
      return resolveVoiceLineMatch({
        parsed,
        hits: products.map((p, i) => ({ productId: p.id, score: 100 - 30 * i })),
        productsById: new Map(products.map((p) => [p.id, p])),
        ndaRegistered: new Set(products.map((p) => p.id)),
      });
    };
    const agosprin = makeProduct({ id: 'a', brandName: 'Agosprin Tablets', genericName: 'ASA' });
    expect(pick('Agosprin two strips', [agosprin]).selectedProduct?.id).toBe('a');
    expect(pick('Agosprin 1x3x5', [agosprin]).selectedProduct?.id).toBe('a');
    // A longer brand of the heard name is offered (Edwin, 19 Dec 2026), never another name.
    const extra = makeProduct({ id: 'e', brandName: 'Panadol Extra Tablets', genericName: 'X' });
    const family = pick('Panadol two strips', [extra]);
    expect(family.selectedProduct?.id).toBe('e');
    expect(family.matchKind).toBe('family');
    expect(pick('Panado two strips', [extra]).matchKind).toBe('sounds_like');
    const caps = makeProduct({
      id: 'c',
      brandName: 'Amoxil Capsules',
      genericName: 'Amoxicillin',
      dosageForm: 'capsule',
    });
    expect(pick('Amoxil syrup one bottle', [caps]).selectedProduct).toBeNull();
    const m10 = makeProduct({
      id: 'm10',
      brandName: 'Montelair 10MG Tablet',
      genericName: 'Montelukast',
      strengthValue: '10',
    });
    const m5 = { ...m10, id: 'm5', brandName: 'Montelair 5MG Tablet', strengthValue: '5' };
    expect(pick('Montelair 10 mg two strips', [m10, m5]).selectedProduct?.id).toBe('m10');
    expect(pick('Montelair two strips', [m10, m5]).selectedProduct).toBe(m10);
  });
  it('accepts the same single strength written in grams or milligrams', () => {
    const amoxil = makeProduct({
      id: 'g',
      brandName: 'Amoxil',
      genericName: 'A',
      strengthValue: '1000',
    });
    const line = parseVoiceOrder('Amoxil 1 g one strip').lines[0];
    if (!line) throw new Error('No line');
    const match = resolveVoiceLineMatch({
      parsed: line,
      hits: [{ productId: 'g', score: 10 }],
      productsById: new Map([['g', amoxil]]),
      ndaRegistered: new Set(['g']),
    });
    expect(match.selectedProduct?.id).toBe('g');
    const wrong = parseVoiceOrder('Amoxil 2 g one strip').lines[0];
    if (!wrong) throw new Error('No line');
    expect(
      resolveVoiceLineMatch({
        parsed: wrong,
        hits: [{ productId: 'g', score: 10 }],
        productsById: new Map([['g', amoxil]]),
        ndaRegistered: new Set(['g']),
      }).selectedProduct,
    ).toBeNull();
  });
  it('rejects a conflicting form or a concentration even with a matching brand and sale unit', () => {
    const parsed = parseVoiceOrder('Two tablets of Example 1 g').lines[0];
    if (!parsed) throw new Error('No line');
    const product = makeProduct({
      id: 'p',
      brandName: 'Example',
      genericName: 'Ingredient',
      strengthValue: '1000',
    });
    for (const other of [
      { ...product, dosageForm: 'capsule' },
      { ...product, strengthValue: '1000mg', strengthUnit: '/5ml' },
    ]) {
      const match = resolveVoiceLineMatch({
        parsed,
        hits: [{ productId: 'p', score: 100 }],
        productsById: new Map([['p', other]]),
        ndaRegistered: new Set(['p']),
      });
      expect(match.selectedProduct).toBeNull();
      expect(match.needsAttention).toBe(true);
    }
  });

  it('preselects the exact name even outside the first three raw hits', () => {
    const names = ['Brustan', 'Bruzon', 'Brumax', 'Brufox', 'Brufen'];
    const products = names.map((n) => makeProduct({ id: n, brandName: n, genericName: 'I' }));
    const parsed = parseVoiceOrder('Brufen two tablets').lines[0];
    if (!parsed) throw new Error('No line');
    const match = resolveVoiceLineMatch({
      parsed,
      hits: products.map((p, i) => ({ productId: p.id, score: 90 - i })),
      productsById: new Map(products.map((p) => [p.id, p])),
      ndaRegistered: new Set(names),
    });
    expect(match.selectedProduct?.id).toBe('Brufen');
    expect(match.candidates.map((c) => c.product.id)).toContain('Brufen');
    expect(match.candidates.map((c) => c.rank)).toEqual([1]);
  });
  it('requires a distinct close, eligible competitor in the same provisional group', () => {
    for (const group of SOUND_ALIKE_GROUPS) {
      const [name, rival] = group.names;
      if (!name || !rival) throw new Error('Missing name');
      expect(detectSoundAlike(name, [name])).toBeNull();
      expect(detectSoundAlike(name, [rival])?.id).toBe(group.id);
      expect(detectSoundAlike('unrelated', [name, rival])).toBeNull();
    }
    expect(detectSoundAlike('Vermor', ['Vermox'])?.label).toBe('Vermor / Vermox');
    const cet = makeProduct({
      id: 'cet',
      brandName: 'Codimex-ct',
      genericName: 'Cetirizine',
      strengthValue: '10',
    });
    const ser = makeProduct({
      id: 'ser',
      brandName: 'Other',
      genericName: 'Sertraline',
      strengthValue: '50',
    });
    const match = (
      score: number,
      rival = ser,
      ndaRegistered = new Set(['cet', 'ser']),
      strength = '',
    ) => {
      const parsed = parseVoiceOrder('cetirizine ' + strength + ' 1 strip').lines[0];
      if (!parsed) throw new Error('No line');
      return resolveVoiceLineMatch({
        parsed,
        hits: [
          { productId: 'cet', score: 100 },
          { productId: 'ser', score },
        ],
        productsById: new Map([
          ['cet', cet],
          ['ser', rival],
        ]),
        ndaRegistered,
      });
    };
    const close = match(88);
    expect(close.flags).toContain('sound_alike');
    expect(close.soundAlikeLabel).toBe('cetirizine / sertraline');
    expect(close.selectedProduct).toBe(cet);
    expect(close.selectedRank).toBe(1);
    expect(close.needsAttention).toBe(false);
    expect(close.candidates.map((c) => c.product.id)).toEqual(['cet', 'ser']);
    expect(match(87).flags).not.toContain('close_match');
    expect(match(99, ser, undefined, '10 mg').candidates.map((c) => c.product.id)).toEqual(['cet']);
    for (const result of [
      match(87),
      match(99, { ...ser, totalSellableBase: 0 }),
      match(99, { ...ser, active: false }),
      match(99, ser, undefined, '10 mg'),
      match(99, { ...cet, id: 'ser' }),
      match(99, { ...ser, genericName: 'Paracetamol' }),
    ]) {
      expect(result.flags).not.toContain('sound_alike');
      expect(result.soundAlikeLabel).toBeNull();
    }
  });

  it('does not offer synonyms, other brands, shared strength hits or products from another line', () => {
    const products = [
      makeProduct({ id: 'c', brandName: 'Cetamol', genericName: 'Paracetamol' }),
      makeProduct({
        id: 'z',
        brandName: 'Codimex-ct',
        genericName: 'Cetirizine',
        strengthValue: '10',
      }),
      makeProduct({ id: 's', brandName: 'Simdol', genericName: 'Paracetamol' }),
      makeProduct({
        id: 'p',
        brandName: 'Panadol',
        genericName: 'Paracetamol',
        totalSellableBase: 0,
      }),
    ];
    const matches = parseVoiceOrder(
      'Three tablets of Panadol Two tablets of cetirizine, Paracetamol 500 mg one strip',
    ).lines.map((parsed) =>
      resolveVoiceLineMatch({
        parsed,
        hits: products.map((p) => ({ productId: p.id, score: 100 })),
        productsById: new Map(products.map((p) => [p.id, p])),
        ndaRegistered: new Set(products.map((p) => p.id)),
      }),
    );
    expect(matches.map((m) => m.candidates.map((c) => c.product.id))).toEqual([
      [],
      ['z'],
      ['c', 's'],
    ]);
    expect(matches[0]?.selectedProduct).toBeNull();
    expect(matches[0]?.quantity.qtyBase).toBeNull();
    expect(matches[1]?.soundAlikeLabel).toBeNull();
  });

  it('filters to active, in-stock medicines (NDA number not required) and preselects the closest eligible result', () => {
    const p1 = makeProduct({ id: 'p1', brandName: 'Panadol Extra', genericName: 'Paracetamol' });
    const p2 = makeProduct({ id: 'p2', brandName: 'Panadol Advance', genericName: 'Paracetamol' });
    const pOos = makeProduct({
      id: 'p3',
      brandName: 'Panadol OOS',
      genericName: 'Paracetamol',
      totalSellableBase: 0,
    });
    const pNoNda = makeProduct({
      id: 'p4',
      brandName: 'Panadol Unreg',
      genericName: 'Paracetamol',
    });
    const pInactive = makeProduct({
      id: 'p5',
      brandName: 'Panadol Old',
      genericName: 'Paracetamol',
      active: false,
    });

    const parsed = parseVoiceOrder('paracetamol 2 strips').lines[0];
    expect(parsed).toBeDefined();
    if (!parsed) return;

    const map = new Map([p1, p2, pOos, pNoNda, pInactive].map((p) => [p.id, p]));
    const nda = new Set(['p1', 'p2', 'p3', 'p5']);
    const matched = resolveVoiceLineMatch({
      parsed,
      hits: [
        { productId: 'p3', score: 120 },
        { productId: 'p4', score: 115 },
        { productId: 'p5', score: 110 },
        { productId: 'p1', score: 100 },
        { productId: 'p2', score: 95 },
      ],
      productsById: map,
      ndaRegistered: nda,
    });

    // Edwin, 19 Dec 2026: no NDA number needed, and interchangeable brands (same generic,
    // strength and form) are a free choice in the dropdown, not a warning.
    expect(matched.candidates.map((c) => c.product.id)).toEqual(['p4', 'p1', 'p2']);
    expect(matched.flags).not.toContain('close_match');
    expect(matched.flags).not.toContain('sound_alike');
    expect(matched.selectedProduct).toBe(pNoNda);
    expect(matched.selectedRank).toBe(1);
    expect(matched.needsAttention).toBe(false);
  });

  it('resolves spoken units, defaults to strip (ADR-032), and flags unavailable or non-splittable units', () => {
    const tabs = makeProduct({ id: 'p-tab', brandName: 'Panadol', genericName: 'Paracetamol' });
    const syrup = makeProduct({
      id: 'p-syr',
      brandName: 'Calpol',
      genericName: 'Paracetamol',
      dosageForm: 'syrup',
      units: [
        {
          level: 'bottle',
          name: 'Bottle 100ml',
          baseQty: 1,
          sellPriceUgx: 8000,
          splittable: false,
        },
      ],
    });
    const sealedBox = makeProduct({
      id: 'p-seal',
      brandName: 'Coartem',
      genericName: 'Artemether Lumefantrine',
      units: [
        { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 500, splittable: true },
        { level: 'pack', name: 'Pack of 24', baseQty: 24, sellPriceUgx: 12000, splittable: false },
      ],
    });

    // No unit spoken -> product's default sale unit (strip of 10)
    const noUnitLine = parseVoiceOrder('panadol 2').lines[0];
    expect(noUnitLine).toBeDefined();
    if (!noUnitLine) return;
    const noUnitQty = resolveSpokenQuantity(noUnitLine, tabs);
    expect(noUnitQty).toMatchObject({
      unitLevel: 'strip',
      qtyInUnit: 2,
      qtyBase: 20,
      usedDefaultQty: false,
      flags: [],
    });

    // No qty at all -> default 1 strip in amber
    const bareLine = parseVoiceOrder('panadol').lines[0];
    expect(bareLine).toBeDefined();
    if (!bareLine) return;
    const bareQty = resolveSpokenQuantity(bareLine, tabs);
    expect(bareQty).toMatchObject({
      unitLevel: 'strip',
      qtyInUnit: 1,
      qtyBase: 10,
      usedDefaultQty: true,
    });
    expect(bareQty.flags).toContain('no_quantity');

    // Unit the product does not have (strip on a syrup bottle)
    const badUnitLine = parseVoiceOrder('calpol 2 strips').lines[0];
    expect(badUnitLine).toBeDefined();
    if (!badUnitLine) return;
    const badUnitQty = resolveSpokenQuantity(badUnitLine, syrup);
    expect(badUnitQty.flags).toContain('unit_unavailable');
    expect(badUnitQty.qtyBase).toBeNull();

    // Non-splittable pack when tablets requested
    const splitLine = parseVoiceOrder('coartem 6 tablets').lines[0];
    expect(splitLine).toBeDefined();
    if (!splitLine) return;
    const splitQty = resolveSpokenQuantity(splitLine, sealedBox);
    expect(splitQty.flags).toContain('non_splittable');
    expect(splitQty.qtyBase).toBeNull();

    // Regimen working breakdown: 1x3x7 = 21 tablets = 2 strips + 1 tablet
    const regLine = parseVoiceOrder('panadol 1x3x7').lines[0];
    expect(regLine).toBeDefined();
    if (!regLine) return;
    const regQty = resolveSpokenQuantity(regLine, tabs);
    expect(formatBaseUnitBreakdown(21, tabs.units)).toBe('2 strips + 1 tablet');
    expect(buildWorkingText(regLine, tabs, regQty)).toBe(
      '1 x 3 x 7 = 21 tablets = 2 strips + 1 tablet',
    );
  });

  it('marks ClassA, ClassB, and Controlled products as rx_only', () => {
    const amox = makeProduct({
      id: 'p-amox',
      brandName: 'Amoxil',
      genericName: 'Amoxicillin',
      regClass: 'ClassB',
    });
    const parsed = parseVoiceOrder('amoxil 1 strip').lines[0];
    expect(parsed).toBeDefined();
    if (!parsed) return;
    const matched = resolveVoiceLineMatch({
      parsed,
      hits: [{ productId: 'p-amox', score: 100 }],
      productsById: new Map([[amox.id, amox]]),
      ndaRegistered: new Set(['p-amox']),
    });
    expect(matched.candidates[0]?.rxOnly).toBe(true);
    expect(matched.flags).toContain('rx_only');
    expect(matched.selectedProduct?.id).toBe('p-amox');
    // rx_only asks for pharmacist approval at Add time rather than making the row unresolvable
    expect(matched.needsAttention).toBe(false);
  });
});

describe('voice sale: record builder, op validation, permissions, audit and guards', () => {
  it('builds a clean record, drops unknown fields, and holds no free text', () => {
    const draftWithExtra = {
      input: 'on_device_speech' as const,
      transcript: 'SHOULD BE DROPPED',
      patientName: 'SHOULD BE DROPPED',
      audioBlob: 'SHOULD BE DROPPED',
      lines: [
        {
          productId: 'p1',
          heardQtyBase: 20,
          finalQtyBase: 30,
          finalUnitLevel: 'tablet',
          productChanged: false,
          qtyChanged: true,
          matchRank: 1 as const,
          flags: [
            'rx_only',
            'context_child',
            'not_a_valid_flag',
          ] as unknown as (typeof VOICE_SALE_FLAGS)[number][],
          approverUserId: 'usr-pharm',
          rawWords: 'SHOULD BE DROPPED',
          priceUgx: 9999,
        },
      ],
    };
    const built = buildVoiceSaleRecord({
      saleId: 'sale-1',
      at: '2026-12-18T10:00:00.000Z',
      draft: draftWithExtra,
    });
    const parsed = VoiceSaleRecordedPayloadSchema.parse(built);
    for (const invalid of [
      { ...built, audio: 'raw' },
      { ...built, at: 'free text' },
      { ...built, lines: [{ ...built.lines[0], words: 'raw' }] },
      { ...built, lines: [{ ...built.lines[0], finalUnitLevel: 'free text' }] },
    ]) {
      expect(VoiceSaleRecordedPayloadSchema.safeParse(invalid).success).toBe(false);
    }
    expect(parsed).toEqual({
      version: 2,
      saleId: 'sale-1',
      at: '2026-12-18T10:00:00.000Z',
      input: 'on_device_speech',
      lines: [
        {
          productId: 'p1',
          heardQtyBase: 20,
          finalQtyBase: 30,
          finalUnitLevel: 'tablet',
          productChanged: false,
          qtyChanged: true,
          matchRank: 1,
          flags: ['rx_only'],
          approverUserId: 'usr-pharm',
        },
      ],
    });
    expect(JSON.stringify(parsed)).not.toContain('SHOULD BE DROPPED');
    expect(JSON.stringify(parsed)).not.toContain('priceUgx');

    // Permissions & audit metadata
    expect(requiredPermissions('voice_sale.recorded', parsed)).toEqual([
      { permission: 'sale.create', reason: 'Record a voice sale' },
    ]);
    expect(auditCategoryOf('voice_sale.recorded')).toBe('sales');
    expect(describeOp('voice_sale.recorded', parsed)).toContain('on-device speech');
  });

  it('rejects oversized line lists (> 40) and invalid flag enums in schema', () => {
    const line = {
      productId: 'p1',
      heardQtyBase: 10,
      finalQtyBase: 10,
      finalUnitLevel: 'strip',
      productChanged: false,
      qtyChanged: false,
      matchRank: 1 as const,
      flags: [],
      approverUserId: null,
    };
    expect(
      VoiceSaleRecordedPayloadSchema.safeParse({
        version: 2,
        saleId: 'sale-1',
        at: '2026-12-18T10:00:00.000Z',
        input: 'typed',
        lines: Array.from({ length: 41 }, () => line),
      }).success,
    ).toBe(false);
    expect(
      VoiceSaleRecordedPayloadSchema.safeParse({
        version: 2,
        saleId: 'sale-1',
        at: '2026-12-18T10:00:00.000Z',
        input: 'typed',
        lines: [{ ...line, flags: ['free text'] }],
      }).success,
    ).toBe(false);
  });

  async function seedForSale(h: TestHarness) {
    await addProduct(h, 'p-pcm', { brandName: 'Panadol', regClass: 'OTC' });
    await h.bus.dispatch(
      {
        type: 'batch.received',
        payload: {
          batchId: 'b-pcm',
          productId: 'p-pcm',
          batchNo: 'B-1',
          expiryDate: '2029-12-31',
          costPerBaseUnit: 100,
          receivedAt: '2026-12-01T08:00:00Z',
          qtyBase: 500,
          movementId: 'mov-rcv-1',
        },
      },
      h.ctx({ nowMs: Date.parse('2026-12-01T08:00:00Z') }),
    );
    await h.bus.dispatch(
      {
        type: 'shift.opened',
        payload: {
          shiftId: 'sh-1',
          userId: 'usr-a',
          openingFloatUgx: 0,
          openedAt: '2026-12-01T08:00:00Z',
        },
      },
      h.ctx({ nowMs: Date.parse('2026-12-01T08:00:01Z'), actorUserId: 'usr-a' }),
    );
    await h.bus.dispatch(
      {
        type: 'sale.completed',
        payload: {
          saleId: 'sale-v1',
          number: 'RCP-V1',
          channel: 'retail',
          cashierId: 'usr-a',
          shiftId: 'sh-1',
          subtotalUgx: 2000,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 2000,
          roundingUgx: 0,
          createdAt: '2026-12-18T09:00:00Z',
          lines: [
            {
              lineId: 'ln-1',
              movementId: 'mov-s1',
              productId: 'p-pcm',
              batchId: 'b-pcm',
              unitLevel: 'tablet',
              qty: 10,
              qtyBase: 10,
              unitPriceUgx: 200,
              discountUgx: 0,
              costBaseUgx: 100,
            },
          ],
          payments: [{ paymentId: 'pay-1', method: 'cash', amountUgx: 2000 }],
        },
      },
      h.ctx({ nowMs: Date.parse('2026-12-18T09:00:00Z'), actorUserId: 'usr-a' }),
    );
  }

  it('enforces command-bus guards: feature on, sale exists & completed, actor made sale, max 1 record', async () => {
    const h = await setupHarness();
    try {
      await seedForSale(h);
      const makeCmd = (saleId: string) => ({
        type: 'voice_sale.recorded' as const,
        payload: buildVoiceSaleRecord({
          saleId,
          at: '2026-12-18T09:00:02Z',
          draft: {
            input: 'typed',
            lines: [
              {
                productId: 'p-pcm',
                heardQtyBase: 10,
                finalQtyBase: 10,
                finalUnitLevel: 'tablet',
                productChanged: false,
                qtyChanged: false,
                matchRank: 1,
                flags: [],
                approverUserId: null,
              },
            ],
          },
        }),
      });

      // Off by default
      await expect(
        h.bus.dispatch(makeCmd('sale-v1'), h.ctx({ actorUserId: 'usr-a' })),
      ).rejects.toThrow(/switched off/);

      await h.bus.dispatch(
        { type: 'setting.changed', payload: { key: 'voiceSale.enabled', value: true } },
        h.ctx(),
      );

      // Missing sale
      await expect(
        h.bus.dispatch(makeCmd('sale-missing'), h.ctx({ actorUserId: 'usr-a' })),
      ).rejects.toThrow(/not found/);

      // Wrong actor
      await expect(
        h.bus.dispatch(makeCmd('sale-v1'), h.ctx({ actorUserId: 'usr-other' })),
      ).rejects.toThrow(/person who made the sale/);

      const excessive = makeCmd('sale-v1');
      excessive.payload.lines.push(...excessive.payload.lines);
      await expect(h.bus.dispatch(excessive, h.ctx({ actorUserId: 'usr-a' }))).rejects.toThrow(
        /present/,
      );
      for (const bad of [{ finalUnitLevel: 'strip' }, { approverUserId: 'unknown' }]) {
        const cmd = makeCmd('sale-v1');
        Object.assign(cmd.payload.lines[0] ?? {}, bad);
        await expect(h.bus.dispatch(cmd, h.ctx({ actorUserId: 'usr-a' }))).rejects.toThrow(
          /present|approver/,
        );
      }
      // Valid record succeeds
      await h.bus.dispatch(makeCmd('sale-v1'), h.ctx({ actorUserId: 'usr-a' }));

      const peer = await setupHarness('peer');
      try {
        const ops = await h.db.selectFrom('ops').selectAll().execute();
        await peer.bus.ingestRemoteOps(
          ops.map(rowToOp).reverse(),
          Date.parse('2026-12-19T00:00:00Z'),
        );
        await rebuildProjections(peer.db);
        const record = await peer.db
          .selectFrom('ops')
          .select('payload')
          .where('type', '=', 'voice_sale.recorded')
          .executeTakeFirstOrThrow();
        expect(JSON.parse(record.payload)).toEqual(makeCmd('sale-v1').payload);
      } finally {
        peer.close();
      }
      const { computeOpHash } = await import('../hash-chain.js');
      const history = (await h.db.selectFrom('ops').selectAll().orderBy('seq').execute()).map(
        rowToOp,
      );
      const entry = history[history.length - 1];
      if (!entry || entry.type !== 'voice_sale.recorded') throw new Error('Missing audit');
      const body = entry.payload as Record<string, unknown>;
      const first = (body.lines as Record<string, unknown>[])[0];
      if (!first) throw new Error('Missing line');
      first.flags = ['context_child'];
      expect(VoiceSaleRecordedPayloadSchema.safeParse(body).success).toBe(false);
      delete body.version;
      first.finalUnitLevel = 'Strip 10';
      entry.hash = await computeOpHash(entry);
      const earlier = await setupHarness('legacy');
      try {
        await earlier.bus.ingestRemoteOps(history, Date.parse('2026-12-19T00:00:00Z'));
        await rebuildProjections(earlier.db);
        const row = await earlier.db
          .selectFrom('ops')
          .selectAll()
          .where('id', '=', entry.id)
          .executeTakeFirstOrThrow();
        expect(row.hash).toBe(entry.hash);
        expect(JSON.parse(row.payload)).toEqual(body);
        expect(describeOp('voice_sale.recorded', rowToOp(row).payload)).toContain('unverified');
        expect(() =>
          rowToOp({ ...row, payload: JSON.stringify({ ...body, transcript: 'unexpected' }) }),
        ).toThrow();
      } finally {
        earlier.close();
      }
      // Duplicate record refused
      await expect(
        h.bus.dispatch(makeCmd('sale-v1'), h.ctx({ actorUserId: 'usr-a' })),
      ).rejects.toThrow(/already has a voice sale recorded/);

      // Voided sale cannot receive a voice-sale record
      await h.bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-voided',
            number: 'RCP-V2',
            channel: 'retail',
            cashierId: 'usr-a',
            shiftId: 'sh-1',
            subtotalUgx: 2000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 2000,
            roundingUgx: 0,
            createdAt: '2026-12-18T09:05:00Z',
            lines: [
              {
                lineId: 'ln-2',
                movementId: 'mov-s2',
                productId: 'p-pcm',
                batchId: 'b-pcm',
                unitLevel: 'tablet',
                qty: 10,
                qtyBase: 10,
                unitPriceUgx: 200,
                discountUgx: 0,
                costBaseUgx: 100,
              },
            ],
            payments: [{ paymentId: 'pay-2', method: 'cash', amountUgx: 2000 }],
          },
        },
        h.ctx({ nowMs: Date.parse('2026-12-18T09:05:00Z'), actorUserId: 'usr-a' }),
      );
      await h.bus.dispatch(
        {
          type: 'sale.voided',
          payload: {
            voidId: 'void-2',
            originalSaleId: 'sale-voided',
            reason: 'Wrong item',
            voidedAt: '2026-12-18T09:06:00Z',
            lines: [
              {
                movementId: 'mov-void-2',
                productId: 'p-pcm',
                batchId: 'b-pcm',
                qtyBase: 10,
              },
            ],
          },
        },
        h.ctx({ nowMs: Date.parse('2026-12-18T09:06:00Z'), actorUserId: 'usr-a' }),
      );
      await expect(
        h.bus.dispatch(makeCmd('sale-voided'), h.ctx({ actorUserId: 'usr-a' })),
      ).rejects.toThrow(/completed sale/);
    } finally {
      h.close();
    }
  });
});

describe('voice sale: performance gate', () => {
  // Skipped in parallel `pnpm test`; run serially by `pnpm test:perf` (DAWA_PERF_CORE=1).
  it.skipIf(process.env['DAWA_PERF_CORE'] !== '1')(
    'perf: parses and matches a 5-line voice order on 20,000 products under 30 ms (median of 7 runs)',
    () => {
      const synthetic = generateSyntheticProducts(20_000, 42);
      const index = new PharmacySearchIndex(synthetic, DEFAULT_PHARMACY_SYNONYMS);

      const productsById = new Map<string, VoiceMatchProduct>();
      const ndaIds = new Set<string>();
      for (const p of synthetic) {
        if (!p.inStock) continue;
        ndaIds.add(p.id);
        productsById.set(p.id, {
          id: p.id,
          brandName: p.brandName,
          genericName: p.genericName,
          strengthValue: p.strength,
          strengthUnit: '',
          dosageForm: p.dosageForm,
          kind: 'medicine',
          regClass: 'OTC',
          active: true,
          totalSellableBase: 100,
          units: [
            { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 200, splittable: true },
            { level: 'strip', name: 'Strip', baseQty: 10, sellPriceUgx: 2000, splittable: true },
            { level: 'pack', name: 'Pack', baseQty: 100, sellPriceUgx: 18000, splittable: true },
          ],
        });
      }

      const orderText =
        'Panadol 500 mg 30 tablets, amoxicillin 500 1x3x7, cetirizine 10 mg one strip, ibuprofen 400 mg two strips and coartem 80/480 one pack';

      const runOnce = () => {
        const parsed = parseVoiceOrder(orderText);
        return parsed.lines.map((line) => {
          const hits = index.search(line.searchQuery, 48);
          return resolveVoiceLineMatch({
            parsed: line,
            hits,
            productsById,
            ndaRegistered: ndaIds,
          });
        });
      };

      const warm = runOnce();
      expect(warm).toHaveLength(5);

      const samples: number[] = [];
      for (let i = 0; i < 7; i += 1) {
        const t0 = performance.now();
        runOnce();
        samples.push(performance.now() - t0);
      }
      const median = [...samples].sort((a, b) => a - b)[3] ?? Infinity;
      console.log('voice-sale 5-line 20k parse+match median ms', median.toFixed(2));
      expect(median).toBeLessThan(30);
    },
  );
});

describe('voice sale: one spoken sentence with several medicines', () => {
  const lines = (text: string, protectedNames: string[] = []) =>
    parseVoiceOrder(text, { protectedNames }).lines.map((l) => [
      l.productPhrase,
      l.qty,
      l.unitKind,
    ]);

  it.each([' ', ' and ', ', ', '. ', '.', ', AND ', '\n'])(
    'keeps the two quantities and stock queries separate with separator %j',
    (separator) => {
      const order = parseVoiceOrder(
        'Three tablets of Panadol' + separator + 'Two tablets of cetirizine',
      );
      expect(order.lines).toHaveLength(2);
      expect(order.lines[0]).toMatchObject({
        productPhrase: 'Panadol',
        searchQuery: 'Panadol',
        qty: 3,
        unitKind: 'tablet',
        flags: [],
      });
      expect(order.lines[1]).toMatchObject({
        productPhrase: 'cetirizine',
        searchQuery: 'cetirizine',
        qty: 2,
        unitKind: 'tablet',
        flags: [],
      });
      for (const line of order.lines) {
        expect(line.tokens.map((t) => t.role)).toEqual(['quantity', 'unit', 'ignored', 'product']);
      }
    },
  );

  it.each([
    'tHrEe TABLETS oF Panadol 2 TaBlEtS cetirizine',
    '3 tablets Panadol TWO tablets OF cetirizine.',
    'Panadol THREE taBs cetirizine 2 tablets',
    'Panadol 3 tablets tWo tablets of cetirizine',
    'THREE Tablets of Panadol. cetirizine 2 tablets.',
    'Panadol 3 tablets.2 Tablets of cetirizine',
  ])('accepts both word orders and mixed case in %s', (order) => {
    expect(lines(order)).toEqual([
      ['Panadol', 3, 'tablet'],
      ['cetirizine', 2, 'tablet'],
    ]);
  });

  it('keeps compound counts, registered names, strengths and decimals on their own line', () => {
    const text =
      'Twenty-one tablets of Panadol Extra 500 mg Two strips of Day and Night Nurse a bottle of Dropsol 0.5%';
    const order = parseVoiceOrder(text, { protectedNames: ['Day and Night Nurse'] });
    expect(order.lines.map((l) => [l.productPhrase, l.qty, l.unitKind, l.strengthHint])).toEqual([
      ['Panadol Extra', 21, 'tablet', '500mg'],
      ['Day and Night Nurse', 2, 'strip', null],
      ['Dropsol', 1, 'bottle', '0.5%'],
    ]);
    expect(parseVoiceOrder('1.5 tablets of Panadol').lines[0]?.qty).toBeNull();
  });

  it('never promotes a leading decimal to a whole count or a tenfold strength', () => {
    expect(parseVoiceOrder('Panadol.5 tablets').lines[0]).toMatchObject({
      qty: null,
      flags: ['fraction_not_allowed'],
    });
    expect(parseVoiceOrder('Panadol.5 mg 2 tablets').lines[0]).toMatchObject({
      qty: 2,
      strengthHint: '0.5mg',
    });
    expect(lines('3 tablets of Panadol.2 tablets of cetirizine')).toEqual([
      ['Panadol', 3, 'tablet'],
      ['cetirizine', 2, 'tablet'],
    ]);
  });

  it('keeps stray units and conflicting counts out of product names without picking a count', () => {
    for (const text of [
      'Panadol two tablets three strips',
      'Panadol tablets',
      'Panadol 3 tablets capsules',
    ]) {
      const line = parseVoiceOrder(text).lines[0];
      expect(line?.productPhrase).toBe('Panadol');
      expect(line?.qty).toBeNull();
      expect(line?.tokens.filter((t) => t.role === 'product').map((t) => t.text)).toEqual([
        'Panadol',
      ]);
    }
  });

  it('splits at each name with its own count and unit, either way round', () => {
    expect(lines('Panadol 2 strips cetirizine 1 strip amoxil one pack')).toEqual([
      ['Panadol', 2, 'strip'],
      ['cetirizine', 1, 'strip'],
      ['amoxil', 1, 'pack'],
    ]);
    expect(lines('2 strips Panadol 3 strips cetirizine')).toEqual([
      ['Panadol', 2, 'strip'],
      ['cetirizine', 3, 'strip'],
    ]);
    expect(lines('Panadol 500 mg 2 strips cetirizine 10 mg 1 strip')).toEqual([
      ['Panadol', 2, 'strip'],
      ['cetirizine', 1, 'strip'],
    ]);
    expect(lines('Panadol 1x3x5 cetirizine 1 strip')).toHaveLength(2);
    expect(lines('Panadol Extra 2 strips Panadol Advance 1 strip')).toEqual([
      ['Panadol Extra', 2, 'strip'],
      ['Panadol Advance', 1, 'strip'],
    ]);
  });

  it('leaves an unclear sentence as one line for the dispenser to resolve', () => {
    // No count for the second name, a spoken course and patient context all stay together.
    expect(lines('Panadol 2 strips cetirizine')).toHaveLength(1);
    const course = parseVoiceOrder(
      'Panadol one tablet three times a day for 5 days cetirizine 1 strip',
    );
    expect(course.lines).toHaveLength(1);
    expect(course.lines[0]?.qty).toBeNull();
    expect(lines('Panadol 2 strips for a child cetirizine 1 strip')).toHaveLength(1);
  });

  it('keeps stocked names whole, including words such as and, plus or night', () => {
    expect(isProtectedVoiceName('Day and Night Nurse')).toBe(true);
    expect(isProtectedVoiceName('Panadol Night')).toBe(true);
    expect(isProtectedVoiceName('Panadol Extra')).toBe(false);
    expect(isProtectedVoiceName('Night')).toBe(false);
    const stock = ['Day and Night Nurse', 'Panadol Night'];
    expect(lines('Day and Night Nurse two strips and Panadol one strip', stock)).toEqual([
      ['Day and Night Nurse', 2, 'strip'],
      ['Panadol', 1, 'strip'],
    ]);
    expect(lines('Panadol Night two strips', stock)).toEqual([['Panadol Night', 2, 'strip']]);
    // Without the stocked name, "night" is still read as a time and the count is held.
    expect(lines('Panadol two strips at night', stock)[0]?.[1]).toBeNull();
    expect(splitVoiceSegments('Day and Night Nurse two strips')).toHaveLength(2);
  });
});

describe('voice sale: close-sounding names', () => {
  it('hears common slips as the stocked name', () => {
    for (const [heard, name] of [
      ['banado', 'Panadol'],
      ['panadoll', 'Panadol'],
      ['panadolo', 'Panadol'],
      ['amoxyl', 'Amoxil'],
      ['setirizine', 'Cetirizine'],
      ['brufen', 'Prufen'],
      ['coartam', 'Coartem'],
    ])
      expect(soundsLike(heard ?? '', name ?? '')).toBe(true);
    for (const [heard, name] of [
      ['panadol', 'Panadol'],
      ['banado', 'Benadryl'],
      ['pan', 'Panadol'],
      ['banado extra', 'Panadol'],
    ])
      expect(soundsLike(heard ?? '', name ?? '')).toBe(false);
  });

  it('warns on two screened brands of the requested generic even when sales frequency separates scores', () => {
    const parsed = parseVoiceOrder('Ingredient two tablets').lines[0];
    if (!parsed) throw new Error('No line');
    // Two screened brands of the requested generic in different strengths.
    const products = ['Alarid', 'Alerid'].map((name, i) =>
      makeProduct({
        id: name,
        brandName: name,
        genericName: 'Ingredient',
        strengthValue: String(250 * (i + 1)),
      }),
    );
    const result = resolveVoiceLineMatch({
      parsed,
      hits: [
        { productId: 'Alarid', score: 100 },
        { productId: 'Alerid', score: 85 },
      ],
      productsById: new Map(products.map((p) => [p.id, p])),
      ndaRegistered: new Set(products.map((p) => p.id)),
    });
    expect(result.selectedProduct?.id).toBe('Alarid');
    expect(result.flags).toContain('sound_alike');
    expect(result.flags).not.toContain('close_match');
    expect(result.needsAttention).toBe(false);
    // Two brands of one generic, strength and form are interchangeable: no warning.
    const same = resolveVoiceLineMatch({
      parsed,
      hits: [
        { productId: 'Alarid', score: 100 },
        { productId: 'Alerid', score: 85 },
      ],
      productsById: new Map(products.map((p) => [p.id, { ...p, strengthValue: '500' }] as const)),
    });
    expect(same.flags).not.toContain('sound_alike');
    expect(same.candidates.map((c) => c.product.id)).toEqual(['Alarid', 'Alerid']);
  });

  it('ranks both sides of a misheard screened pair and treats the warning as advisory', () => {
    const parsed = parseVoiceOrder('Alorid two tablets').lines[0];
    if (!parsed) throw new Error('No line');
    const products = ['Alarid', 'Alerid'].map((name) =>
      makeProduct({ id: name, brandName: name, genericName: name === 'Alarid' ? 'A' : 'B' }),
    );
    const result = resolveVoiceLineMatch({
      parsed,
      hits: [
        { productId: 'Alarid', score: 96 },
        { productId: 'Alerid', score: 100 },
      ],
      productsById: new Map(products.map((p) => [p.id, p])),
      ndaRegistered: new Set(products.map((p) => p.id)),
    });
    expect(result.selectedProduct?.id).toBe('Alerid');
    expect(result.candidates.map((c) => c.product.id)).toEqual(['Alerid', 'Alarid']);
    expect(result.flags).toEqual(expect.arrayContaining(['sound_alike', 'close_match']));
    expect(result.needsAttention).toBe(false);
    expect(result.quantity.qtyInUnit).toBe(2);
  });

  it('preselects a ranked phonetic match and keeps the strength check', () => {
    const products = [
      makeProduct({ id: 'pan', brandName: 'Panadol', genericName: 'Paracetamol' }),
      makeProduct({ id: 'ben', brandName: 'Benadryl', genericName: 'Diphenhydramine' }),
    ];
    const ids = phoneticCandidates(
      'banado',
      products.map((p) => ({ id: p.id, names: [p.brandName, p.genericName] })),
    );
    expect(ids).toEqual(['pan']);
    const match = (text: string) => {
      const parsed = parseVoiceOrder(text).lines[0];
      if (!parsed) throw new Error('No line');
      return resolveVoiceLineMatch({
        parsed,
        hits: [],
        productsById: new Map(products.map((p) => [p.id, p])),
        ndaRegistered: new Set(['pan', 'ben']),
        soundsLikeIds: ids,
      });
    };
    const heard = match('banado two strips');
    expect(heard.selectedProduct?.id).toBe('pan');
    expect(heard.needsAttention).toBe(false);
    expect(heard.candidates.map((c) => c.product.id)).toEqual(['pan']);
    expect(match('banado 250 mg two strips').selectedProduct).toBeNull();
  });
});

describe('voice sale: fixes from the 19 Dec 2026 review', () => {
  const stock = [
    makeProduct({ id: 'pan', brandName: 'Panadol', genericName: 'Paracetamol' }),
    makeProduct({ id: 'cetamol', brandName: 'Cetamol', genericName: 'Paracetamol' }),
    makeProduct({
      id: 'coartem',
      brandName: 'Coartem',
      genericName: 'Artemether/Lumefantrine',
      strengthValue: '20/120',
      regClass: 'ClassB',
    }),
    makeProduct({
      id: 'cet',
      brandName: 'Codimex-ct',
      genericName: 'Cetirizine',
      strengthValue: '10',
    }),
    makeProduct({
      id: 'levo',
      brandName: 'Xyzal',
      genericName: 'Levocetirizine',
      strengthValue: '5',
    }),
  ];
  const byId = new Map(stock.map((p) => [p.id, p]));
  const resolve = (
    text: string,
    extra: Partial<Parameters<typeof resolveVoiceLineMatch>[0]> = {},
    products: ReadonlyMap<string, VoiceMatchProduct> = byId,
  ) => {
    const parsed = parseVoiceOrder(text).lines[0];
    if (!parsed) throw new Error('No line');
    const all = [...products.values()];
    return resolveVoiceLineMatch({
      parsed,
      // The ordinary search found nothing: only the sounds-like lookup can help.
      hits: [],
      productsById: products,
      soundsLikeIds: phoneticCandidates(
        parsed.productPhrase,
        all.map((p) => ({ id: p.id, names: [p.brandName, p.genericName] })),
      ),
      ...extra,
    });
  };

  it.each([
    ['banado two strips', 'pan'],
    ['Panadour two strips', 'pan'],
    ['panadole two strips', 'pan'],
    ['satirizine two strips', 'cet'],
    ['satirizing two strips', 'cet'],
    ['level satirizine two strips', 'levo'],
    ['level cetirizine two strips', 'levo'],
    ['coatem one pack', 'coartem'],
    ['cortam one pack', 'coartem'],
  ])('preselects the likely medicine for a misheard name: %s', (text, id) => {
    const match = resolve(text);
    expect(match.selectedProduct?.id).toBe(id);
    expect(match.matchKind).toBe('sounds_like');
    // Always checked: amber, never a silent green row, and Add is still allowed.
    expect(match.flags).toContain('sound_alike');
    expect(match.needsAttention).toBe(false);
  });

  it('reads split words of a generic as the generic', () => {
    const match = resolve('levo cetirizine two strips');
    expect(match.selectedProduct?.id).toBe('levo');
    expect(match.matchKind).toBe('exact');
  });

  it('never picks a different generic for "Panadol"', () => {
    const match = resolve('Panadol two strips', {
      hits: [
        { productId: 'cetamol', score: 120 },
        { productId: 'pan', score: 100 },
      ],
    });
    expect(match.selectedProduct?.id).toBe('pan');
    expect(match.candidates.map((c) => c.product.id)).toEqual(['pan']);
  });

  it('matches a longer brand of the heard name and warns when the brands differ', () => {
    const products = new Map(
      [
        makeProduct({ id: 'adv', brandName: 'Panadol Advance', genericName: 'Paracetamol' }),
        makeProduct({
          id: 'ext',
          brandName: 'Panadol Extra With Optizorb',
          genericName: 'Paracetamol/Caffeine',
        }),
        makeProduct({ id: 'cetamol', brandName: 'Cetamol', genericName: 'Paracetamol' }),
      ].map((p) => [p.id, p]),
    );
    const hits = [
      { productId: 'cetamol', score: 120 },
      { productId: 'adv', score: 110 },
      { productId: 'ext', score: 105 },
    ];
    const match = resolve('Panadol two strips', { hits }, products);
    expect(match.selectedProduct?.id).toBe('adv');
    expect(match.matchKind).toBe('family');
    expect(match.candidates.map((c) => c.product.id)).toEqual(['adv', 'ext']);
    expect(match.flags).toContain('close_match');
    expect(match.rivalProductId).toBe('ext');
    expect(match.needsAttention).toBe(false);
    expect(resolve('Panadol Extra two strips', { hits }, products).selectedProduct?.id).toBe('ext');
    // Directions carry over to a brand of the heard name.
    const directions = resolve(
      'Panadol 2 tablets three times a day for 5 days',
      { hits },
      products,
    );
    expect(directions.selectedProduct?.id).toBe('adv');
    expect(directions.needsAttention).toBe(false);
  });

  it('finds a stocked product with the heard name outside the search results', () => {
    const match = resolve('Coartem one pack', {
      hits: [{ productId: 'cetamol', score: 50 }],
      soundsLikeIds: [],
    });
    expect(match.selectedProduct?.id).toBe('coartem');
  });

  it('marks a listed sound-alike swap amber and keeps directions from it', () => {
    const products = new Map(
      [
        makeProduct({
          id: 'levozin',
          brandName: 'Levozin',
          genericName: 'Levocetirizine',
          strengthValue: '5',
        }),
      ].map((p) => [p.id, p]),
    );
    const match = resolve(
      'Levocin two strips',
      { hits: [{ productId: 'levozin', score: 90 }] },
      products,
    );
    expect(match.selectedProduct?.id).toBe('levozin');
    expect(match.flags).toContain('sound_alike');
    expect(match.soundAlikeLabel).toBe('Levocin / Levozin');
    expect(match.needsAttention).toBe(false);
    const withDirections = resolve(
      'Levocin 1 tablet once a day for 5 days',
      { hits: [{ productId: 'levozin', score: 90 }] },
      products,
    );
    expect(withDirections.needsAttention).toBe(true);
  });

  it('explains why nothing was offered', () => {
    const oos = makeProduct({
      id: 'oos',
      brandName: 'Panadol',
      genericName: 'Paracetamol',
      totalSellableBase: 0,
    });
    const off = makeProduct({ id: 'off', brandName: 'Flagyl', genericName: 'M', active: false });
    const all = new Map([oos, off].map((p) => [p.id, p]));
    const reason = (text: string) =>
      resolve(text, { allProductsById: all, soundsLikeIds: [] }, new Map()).missingReason;
    expect(reason('Panadol two strips')).toEqual({ kind: 'out_of_stock', brandName: 'Panadol' });
    expect(reason('Flagyl two strips')).toEqual({ kind: 'switched_off', brandName: 'Flagyl' });
    expect(reason('Brufen two strips')).toEqual({ kind: 'not_found' });
  });

  it('reads a bare count before the name and uses a learned unit for it', () => {
    const line = parseVoiceOrder('two Panadol').lines[0];
    expect(line).toMatchObject({ productPhrase: 'Panadol', qty: 2, unitKind: null });
    expect(resolve('two Panadol').quantity).toMatchObject({ unitLevel: 'strip', qtyBase: 20 });
    const learned = resolve('two Panadol', { learnedBareUnit: () => 'tablet' });
    expect(learned.quantity).toMatchObject({ unitLevel: 'tablet', qtyBase: 2 });
    // A spoken unit always wins over a learned one.
    expect(
      resolve('two strips of Panadol', { learnedBareUnit: () => 'tablet' }).quantity.unitLevel,
    ).toBe('strip');
  });

  it('ranks an earlier choice for the same heard name first and keeps it amber', () => {
    const match = resolve('coatem one pack', { learnedIds: ['coartem'], soundsLikeIds: [] });
    expect(match.selectedProduct?.id).toBe('coartem');
    expect(match.learned).toBe(true);
    expect(match.flags).toContain('sound_alike');
    // A learned pick still needs the heard strength to agree.
    expect(
      resolve('coatem 80/480 one pack', { learnedIds: ['coartem'] }).selectedProduct,
    ).toBeNull();
  });
});

describe('voice sale: misheard names prefer a whole-name match', () => {
  it('picks "Panadol" over a longer Panadol brand for "Panadour"', () => {
    const products = [
      makeProduct({ id: 'adv', brandName: 'Panadol Advance', genericName: 'Paracetamol' }),
      makeProduct({ id: 'pan', brandName: 'Panadol', genericName: 'Paracetamol' }),
    ];
    const parsed = parseVoiceOrder('Panadour two strips').lines[0];
    if (!parsed) throw new Error('No line');
    const match = resolveVoiceLineMatch({
      parsed,
      hits: [
        { productId: 'adv', score: 110 },
        { productId: 'pan', score: 100 },
      ],
      productsById: new Map(products.map((p) => [p.id, p])),
    });
    expect(match.selectedProduct?.id).toBe('pan');
    expect(match.candidates.map((c) => c.product.id)).toEqual(['pan', 'adv']);
  });
});
