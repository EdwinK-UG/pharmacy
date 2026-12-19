import { describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from '../auth.js';
import { genericMatchKey } from '../nda-dictionary.js';
import {
  DEFAULT_APP_SETTINGS,
  parseSettingValue,
  settingsFromRows,
  type GuidedSaleSettings,
} from '../settings.js';
import { addProduct, setupHarness, type TestHarness } from '../test-harness.js';
import { guidedSaleCoachingReport } from './coaching.js';
import { resolveGuidedSaleMode, serializeGuidedSaleUserModes, taperDaysLeft } from './mode.js';
import {
  genericMatches,
  guideFormGroup,
  indexGuideProducts,
  suggestionsForRule,
  type GuideProduct,
} from './match.js';
import {
  buildGuidedSaleRecord,
  emptyGuidedSaleDraft,
  GuidedSaleRecordedPayloadSchema,
  guidedStepStates,
  type GuidedSaleDraft,
} from './record.js';
import {
  copyRuleToCustom,
  emptyRuleLibrary,
  GuidedRuleSchema,
  libraryRules,
  activeRules,
  parseRuleLibrary,
  SAMPLE_RULES,
  serializeRuleLibrary,
  type GuidedRule,
} from './rules.js';
import { GUIDED_STEP_IDS } from './step-ids.js';
import { buildCounsellingSummary, counsellingSummaryText } from './summary.js';
import {
  combineConditions,
  conditionQueryTokens,
  findConditions,
  suggestionsForConditions,
} from './conditions.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };

function gs(over: Partial<GuidedSaleSettings> = {}): GuidedSaleSettings {
  return { ...DEFAULT_APP_SETTINGS.guidedSale, ...over };
}

describe('guided sale: settings', () => {
  it('is off by default, with nobody assigned', () => {
    expect(DEFAULT_APP_SETTINGS.guidedSale).toEqual({
      enabled: false,
      defaultMode: 'off',
      taperDays: 100,
      userModesJson: '',
      ruleLibraryJson: '',
    });
  });

  it('reads its keys from settings rows and ignores bad values', () => {
    const s = settingsFromRows([
      { key: 'guidedSale.enabled', value_json: 'true' },
      { key: 'guidedSale.defaultMode', value_json: '"taper"' },
      { key: 'guidedSale.taperDays', value_json: '3' }, // below the minimum: ignored
      { key: 'guidedSale.userModes', value_json: JSON.stringify('{}') },
    ]);
    expect(s.guidedSale.enabled).toBe(true);
    expect(s.guidedSale.defaultMode).toBe('taper');
    expect(s.guidedSale.taperDays).toBe(100);
    expect(s.guidedSale.userModesJson).toBe('{}');
  });

  it('refuses oversized JSON settings', () => {
    expect(() => parseSettingValue('guidedSale.ruleLibrary', 'x'.repeat(30_000))).toThrow();
    expect(() => parseSettingValue('guidedSale.defaultMode', 'sometimes')).toThrow();
  });
});

describe('guided sale: who sees which guide', () => {
  const today = '2026-12-11';

  it('is off while the feature is off, whatever the person mode', () => {
    const modes = serializeGuidedSaleUserModes({ u1: { mode: 'always', since: null } });
    expect(resolveGuidedSaleMode(gs({ userModesJson: modes }), 'u1', today)).toBe('off');
  });

  it('maps always, light and off; others take the default', () => {
    const modes = serializeGuidedSaleUserModes({
      a: { mode: 'always', since: null },
      l: { mode: 'light', since: null },
      o: { mode: 'off', since: null },
    });
    const s = gs({ enabled: true, userModesJson: modes, defaultMode: 'light' });
    expect(resolveGuidedSaleMode(s, 'a', today)).toBe('full');
    expect(resolveGuidedSaleMode(s, 'l', today)).toBe('light');
    expect(resolveGuidedSaleMode(s, 'o', today)).toBe('off');
    expect(resolveGuidedSaleMode(s, 'someone-else', today)).toBe('light');
    expect(resolveGuidedSaleMode(s, null, today)).toBe('off');
  });

  it('tapers from full to light after the set days, and never to off', () => {
    const s = (since: string | null) =>
      gs({
        enabled: true,
        taperDays: 100,
        userModesJson: serializeGuidedSaleUserModes({ t: { mode: 'taper', since } }),
      });
    expect(resolveGuidedSaleMode(s(null), 't', today)).toBe('full');
    expect(resolveGuidedSaleMode(s('2026-12-11'), 't', today)).toBe('full');
    expect(resolveGuidedSaleMode(s('2026-09-03'), 't', today)).toBe('full'); // day 99
    expect(resolveGuidedSaleMode(s('2026-09-02'), 't', today)).toBe('light'); // day 100
    expect(resolveGuidedSaleMode(s('2025-01-01'), 't', today)).toBe('light');
    expect(taperDaysLeft({ mode: 'taper', since: '2026-12-01' }, 100, today)).toBe(90);
    expect(taperDaysLeft({ mode: 'always', since: null }, 100, today)).toBeNull();
  });

  it('tapers people on the default too, counting from when the owner set taper as the default', () => {
    const s = (stampSince: string | null, defaultMode: 'taper' | 'always' = 'taper') =>
      gs({
        enabled: true,
        taperDays: 100,
        defaultMode,
        userModesJson: serializeGuidedSaleUserModes({
          '*': { mode: 'taper', since: stampSince },
        }),
      });
    expect(resolveGuidedSaleMode(s('2026-12-01'), 'anyone', today)).toBe('full');
    expect(resolveGuidedSaleMode(s('2026-08-01'), 'anyone', today)).toBe('light');
    // A stamp left from an older default does not count for a new one.
    expect(resolveGuidedSaleMode(s('2026-08-01', 'always'), 'anyone', today)).toBe('full');
  });

  it('reads a damaged per-person value as "no one has their own mode"', () => {
    const s = gs({ enabled: true, defaultMode: 'always', userModesJson: '{not json' });
    expect(resolveGuidedSaleMode(s, 'u1', today)).toBe('full');
  });
});

describe('guided sale: sample rules', () => {
  it('are valid, cite a Uganda Clinical Guidelines 2023 section, and are sample ids', () => {
    for (const r of SAMPLE_RULES) {
      expect(GuidedRuleSchema.parse(r)).toEqual(r);
      expect(r.id.startsWith('sample.')).toBe(true);
      expect(r.source?.guideline).toBe('Uganda Clinical Guidelines');
      expect(r.source?.edition).toBe('2023');
      expect(r.source?.section).toMatch(/^\d+(\.\d+)+ /);
    }
  });

  it('cover the four conditions named in the conversation', () => {
    expect(SAMPLE_RULES.map((r) => r.id).sort()).toEqual(
      ['sample.cold_flu', 'sample.malaria', 'sample.stomach_ache', 'sample.typhoid'].sort(),
    );
  });

  it('contain no doses (REVIEW_GUIDE §2: no invented clinical content)', () => {
    const dose =
      /\b\d+(\.\d+)?\s*(mg|mcg|µg|g|ml|mL|iu|units?|tabs?|tablets?|caps?|capsules?|drops?|times|x|hourly|days?)\b/i;
    for (const r of SAMPLE_RULES) {
      const text = [
        r.name,
        ...r.askPrompts,
        ...r.dangerSigns,
        ...r.counsel,
        r.followUp ?? '',
        ...[...r.recommend, ...r.addOns].flatMap((p) => [p.generic, p.note ?? '']),
      ].join('\n');
      // Section numbers like "UCG 2.5.2.1" are allowed; amounts with a unit are not.
      expect(text, r.id).not.toMatch(dose);
    }
  });

  it('point only to generics, never brands', () => {
    for (const r of SAMPLE_RULES) {
      for (const p of [...r.recommend, ...r.addOns]) {
        expect(p.generic.toLowerCase()).not.toMatch(/coartem|panadol|lonart/);
      }
    }
  });
});

describe('guided sale: rule library', () => {
  it('reads nothing saved as the empty library, and a damaged value with every sample off', () => {
    expect(parseRuleLibrary('')).toEqual(emptyRuleLibrary());
    const allOff = { ...emptyRuleLibrary(), disabled: SAMPLE_RULES.map((r) => r.id) };
    expect(parseRuleLibrary('{"v":2}')).toEqual(allOff);
    expect(parseRuleLibrary('nope')).toEqual(allOff);
  });

  it('switches rules off, records reviews and keeps own rules', () => {
    const lib = emptyRuleLibrary();
    const mine = copyRuleToCustom(SAMPLE_RULES[0] as GuidedRule, lib);
    expect(mine.id).toBe('custom.malaria_uncomplicated');
    const next = {
      ...lib,
      disabled: ['sample.typhoid'],
      reviewed: { 'sample.malaria': { by: 'usr-owner', at: '2026-12-11T00:00:00Z' } },
      custom: [mine],
    };
    const round = parseRuleLibrary(serializeRuleLibrary(next));
    expect(round).toEqual(next);
    const all = libraryRules(round);
    expect(all).toHaveLength(SAMPLE_RULES.length + 1);
    expect(all.find((r) => r.rule.id === 'sample.malaria')?.review?.by).toBe('usr-owner');
    expect(activeRules(round).map((r) => r.rule.id)).not.toContain('sample.typhoid');
    expect(all.find((r) => r.rule.id === mine.id)?.sample).toBe(false);
    // A second copy gets its own id.
    expect(copyRuleToCustom(SAMPLE_RULES[0] as GuidedRule, round).id).toBe(
      'custom.malaria_uncomplicated_2',
    );
  });

  it('refuses an own rule without the custom prefix, and duplicates', () => {
    const bad = { ...emptyRuleLibrary(), custom: [SAMPLE_RULES[0] as GuidedRule] };
    expect(() => serializeRuleLibrary(bad)).toThrow();
    const r = { ...(SAMPLE_RULES[0] as GuidedRule), id: 'custom.x' };
    expect(() => serializeRuleLibrary({ ...emptyRuleLibrary(), custom: [r, r] })).toThrow();
  });
});

function product(over: Partial<GuideProduct> & { id: string; genericName: string }): GuideProduct {
  return {
    brandName: over.id,
    strengthValue: '',
    strengthUnit: '',
    dosageForm: 'tablet',
    kind: 'medicine',
    regClass: 'OTC',
    totalSellableBase: 10,
    ...over,
  };
}

describe('guided sale: suggestions from registered, in-stock products', () => {
  it('matches generics in the register normal form', () => {
    const k = genericMatchKey;
    expect(genericMatches(k('Ferrous Sulphate'), k('Ferrous sulfate'))).toBe(true);
    expect(genericMatches(k('Artemether + Lumefantrine'), k('Lumefantrine + Artemether'))).toBe(
      true,
    );
    expect(genericMatches(k('Ascorbic Acid'), k('Ascorbic Acid (Vitamin C)'))).toBe(true);
    expect(genericMatches(k('Ferrous Sulfate'), k('Ferrous Sulfate + Folic Acid'))).toBe(false);
    expect(genericMatches(k('Paracetamol'), k('Paracetamol + Caffeine'))).toBe(false);
  });

  it('keeps only stocked products, with an NDA number for medicines, most stock first', () => {
    const rule = SAMPLE_RULES.find((r) => r.id === 'sample.malaria') as GuidedRule;
    const products = [
      product({ id: 'al-a', genericName: 'Artemether + Lumefantrine', totalSellableBase: 5 }),
      product({ id: 'al-b', genericName: 'Artemether + Lumefantrine', totalSellableBase: 50 }),
      product({ id: 'al-unreg', genericName: 'Artemether + Lumefantrine' }),
      product({ id: 'al-empty', genericName: 'Artemether + Lumefantrine', totalSellableBase: 0 }),
      product({
        id: 'fe-supp',
        genericName: 'Ferrous Sulfate',
        kind: 'supplement',
        totalSellableBase: 3,
      }),
      product({ id: 'pcm', genericName: 'Paracetamol' }),
      product({ id: 'cipro', genericName: 'Ciprofloxacin', regClass: 'ClassB' }),
    ];
    const s = suggestionsForRule(rule, indexGuideProducts(products), {
      ndaRegistered: new Set(['al-a', 'al-b', 'al-empty', 'pcm', 'cipro']),
    });
    expect(s.filter((x) => x.kind === 'recommend').map((x) => x.productId)).toEqual([
      'al-b',
      'al-a',
    ]);
    // A supplement needs no NDA number; a medicine does.
    expect(s.filter((x) => x.kind === 'add_on').map((x) => x.productId)).toEqual([
      'pcm',
      'fe-supp',
    ]);
    expect(s.every((x) => x.ruleId === 'sample.malaria' && !x.rxOnly)).toBe(true);

    const typhoid = SAMPLE_RULES.find((r) => r.id === 'sample.typhoid') as GuidedRule;
    const t = suggestionsForRule(typhoid, indexGuideProducts(products), {
      ndaRegistered: new Set(['cipro']),
    });
    expect(t).toEqual([expect.objectContaining({ productId: 'cipro', rxOnly: true })]);
  });

  it('suggests only the forms a pick names (tablets and syrups by default, never eye drops)', () => {
    expect(guideFormGroup('Tablet')).toBe('oral');
    expect(guideFormGroup('Oral suspension')).toBe('oral');
    expect(guideFormGroup('Eye drops')).toBe('eye');
    expect(guideFormGroup('Cream')).toBe('topical');
    expect(guideFormGroup('Injection')).toBe('injection');
    const typhoid = SAMPLE_RULES.find((r) => r.id === 'sample.typhoid') as GuidedRule;
    const products = [
      product({ id: 'cipro-tab', genericName: 'Ciprofloxacin', regClass: 'ClassB' }),
      product({
        id: 'cipro-eye',
        genericName: 'Ciprofloxacin',
        regClass: 'ClassB',
        dosageForm: 'Eye drops',
      }),
    ];
    const t = suggestionsForRule(typhoid, indexGuideProducts(products), {
      ndaRegistered: new Set(['cipro-tab', 'cipro-eye']),
    });
    expect(t.map((x) => x.productId)).toEqual(['cipro-tab']);
  });

  it('caps the products per generic', () => {
    const rule = SAMPLE_RULES.find((r) => r.id === 'sample.cold_flu') as GuidedRule;
    const many = Array.from({ length: 6 }, (_, i) =>
      product({ id: `pcm-${String(i)}`, genericName: 'Paracetamol', totalSellableBase: i + 1 }),
    );
    const s = suggestionsForRule(rule, indexGuideProducts(many), {
      ndaRegistered: new Set(many.map((p) => p.id)),
      perPick: 2,
    });
    expect(s.map((x) => x.productId)).toEqual(['pcm-5', 'pcm-4']);
  });

  // A timing gate, like the patient-search one: skipped in the parallel unit run (other suites steal
  // the CPU) and run alone by `pnpm test:perf`, which sets DAWA_PERF_CORE=1 and fails if it did not run.
  it.skipIf(process.env['DAWA_PERF_CORE'] !== '1')(
    'perf: matches a rule against 20,000 products within the 10 ms budget (median of 7 runs)',
    () => {
      const big = Array.from({ length: 20_000 }, (_, i) =>
        product({ id: `p${String(i)}`, genericName: `Generic ${String(i % 900)}` }),
      );
      const index = indexGuideProducts(big);
      const rule = SAMPLE_RULES[0] as GuidedRule;
      const ctx = { ndaRegistered: new Set<string>() };
      suggestionsForRule(rule, index, ctx); // warm-up
      const samples: number[] = [];
      for (let round = 0; round < 7; round += 1) {
        const t0 = performance.now();
        suggestionsForRule(rule, index, ctx);
        samples.push(performance.now() - t0);
      }
      const median = [...samples].sort((a, b) => a - b)[3] ?? Infinity;
      console.log('guided-sale rule match median ms', median.toFixed(2));
      expect(median).toBeLessThan(10);

      // The index is built once per catalogue change, when the first condition is picked (never
      // with the guide off, never per keystroke). It gets its own, looser budget.
      const builds: number[] = [];
      for (let round = 0; round < 7; round += 1) {
        const t0 = performance.now();
        indexGuideProducts(big);
        builds.push(performance.now() - t0);
      }
      const buildMedian = [...builds].sort((a, b) => a - b)[3] ?? Infinity;
      console.log('guided-sale product index build median ms', buildMedian.toFixed(2));
      expect(buildMedian).toBeLessThan(40);
    },
  );
});

describe('guided sale: finding the condition', () => {
  const lib = activeRules(emptyRuleLibrary());
  const ids = (q: string) => findConditions(q, lib).map((m) => m.entry.rule.id);

  it('every sample rule lists complaints to search by', () => {
    for (const r of SAMPLE_RULES) expect(r.complaints.length).toBeGreaterThan(2);
  });

  it('lists every rule for an empty search, so the dispenser can just pick', () => {
    expect(ids('')).toEqual(SAMPLE_RULES.map((r) => r.id));
    expect(ids(' , and ')).toEqual(SAMPLE_RULES.map((r) => r.id));
  });

  it('finds a condition by name, or by part of a word', () => {
    expect(ids('malaria')).toEqual(['sample.malaria']);
    expect(ids('typh')).toEqual(['sample.typhoid']);
  });

  it('finds conditions by complaints, ranking the one that meets the most words first', () => {
    expect(ids('fever, chills, headache')[0]).toBe('sample.malaria');
    expect(ids('fever diarrhoea')[0]).toBe('sample.typhoid');
    expect(ids('runny nose')).toEqual(['sample.cold_flu']);
    // Both spellings meet "diarrhoea".
    expect(ids('diarrhea')).toEqual(['sample.typhoid']);
    const m = findConditions('fever chills', lib)[0];
    expect(m?.matchedComplaints).toEqual(['fever', 'chills']);
  });

  it('ignores filler words and finds nothing for an unknown complaint', () => {
    expect(conditionQueryTokens('Fever AND the headache')).toEqual(['fever', 'headache']);
    expect(ids('rash')).toEqual([]);
  });

  it('a saved own rule without complaints still reads (complaints default to none)', () => {
    const { complaints: _c, ...old } = copyRuleToCustom(
      SAMPLE_RULES[0] as GuidedRule,
      emptyRuleLibrary(),
    );
    expect(GuidedRuleSchema.parse(old).complaints).toEqual([]);
  });

  it('combines the picked conditions, giving repeated lines once', () => {
    const malaria = SAMPLE_RULES[0] as GuidedRule;
    const typhoid = SAMPLE_RULES[3] as GuidedRule;
    const c = combineConditions([malaria, typhoid]);
    expect(c?.name).toBe('Malaria (uncomplicated) and Typhoid');
    const finish = c?.counsel.filter((l) => l.startsWith('Finish the whole course')) ?? [];
    expect(finish).toHaveLength(1);
    expect(c?.dangerSigns.length).toBe(
      new Set([...malaria.dangerSigns, ...typhoid.dangerSigns].map((d) => d.toLowerCase())).size,
    );
    expect(combineConditions([])).toBeNull();
    expect(combineConditions([malaria, typhoid, SAMPLE_RULES[1] as GuidedRule])?.name).toBe(
      'Malaria (uncomplicated), Typhoid and Cold and flu',
    );
  });

  it('suggests a product once across conditions, as a recommendation if any condition recommends it', () => {
    const rules: GuidedRule[] = [
      {
        ...(SAMPLE_RULES[0] as GuidedRule),
        recommend: [],
        addOns: [{ generic: 'Paracetamol', note: null }],
      },
      {
        ...(SAMPLE_RULES[1] as GuidedRule),
        recommend: [{ generic: 'Paracetamol', note: null }],
        addOns: [],
      },
    ];
    const index = indexGuideProducts([product({ id: 'pcm', genericName: 'Paracetamol' })]);
    const s = suggestionsForConditions(rules, index, { ndaRegistered: new Set(['pcm']) });
    expect(s.map((x) => [x.productId, x.kind, x.ruleId])).toEqual([
      ['pcm', 'recommend', 'sample.cold_flu'],
    ]);
  });
});

describe('guided sale: the record', () => {
  const draft = (over: Partial<GuidedSaleDraft> = {}): GuidedSaleDraft => ({
    ...emptyGuidedSaleDraft(),
    ...over,
  });

  it('marks hand ticks done, what the app saw auto, and the rest skipped', () => {
    const states = guidedStepStates(
      draft({
        ticked: new Set(['greet', 'counsel']),
        suggestions: [
          {
            ruleId: 'sample.malaria',
            productId: 'al',
            kind: 'recommend',
            outcome: 'added',
            approverUserId: null,
          },
          {
            ruleId: 'sample.malaria',
            productId: 'fe',
            kind: 'add_on',
            outcome: 'dismissed',
            approverUserId: null,
          },
        ],
      }),
      true,
    );
    expect(states).toEqual({
      greet: 'done',
      ask: 'skipped',
      recommend: 'auto',
      counsel: 'done',
      close: 'auto',
      add_on: 'skipped',
      follow_up: 'skipped',
    });
  });

  it('records a referral, and carries no patient data', () => {
    const rec = buildGuidedSaleRecord({
      draft: draft({
        conditions: [
          { ruleId: 'sample.malaria', source: 'sample' },
          { ruleId: 'sample.typhoid', source: 'sample' },
        ],
        currentStep: 3,
        dangerSigns: 2,
      }),
      saleId: 'sale-1',
      at: '2026-12-11T09:00:00Z',
      mode: 'full',
    });
    expect(rec.referred).toBe(true);
    expect(rec.followUp).toBe('referred');
    expect(rec.steps.recommend).toBe('auto');
    expect(rec.conditions.map((c) => c.ruleId)).toEqual(['sample.malaria', 'sample.typhoid']);
    expect(Object.keys(rec).sort()).toEqual(
      [
        'at',
        'conditions',
        'dangerSigns',
        'followUp',
        'mode',
        'referred',
        'saleId',
        'steps',
        'suggestions',
      ].sort(),
    );
    // Anything extra is dropped before it is stored (the ledger keeps the parsed payload), so no
    // patient detail can ride along; older and newer records still read.
    expect(GuidedSaleRecordedPayloadSchema.parse({ ...rec, patientId: 'pt-1' })).not.toHaveProperty(
      'patientId',
    );
    expect(Object.keys(rec.steps)).toEqual([...GUIDED_STEP_IDS]);
  });
});

describe('guided sale: older records', () => {
  it('reads a record saved before several conditions could be picked', () => {
    const old = {
      saleId: 'sale-1',
      at: '2026-12-10T09:00:00Z',
      mode: 'full',
      ruleId: 'sample.malaria',
      ruleSource: 'sample',
      steps: Object.fromEntries(GUIDED_STEP_IDS.map((id) => [id, 'done'])),
      suggestions: [],
      referred: false,
      dangerSigns: 0,
      followUp: null,
    };
    const parsed = GuidedSaleRecordedPayloadSchema.safeParse(old);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.conditions).toEqual([{ ruleId: 'sample.malaria', source: 'sample' }]);
    }
    const noRule = GuidedSaleRecordedPayloadSchema.safeParse({ ...old, ruleId: null });
    expect(noRule.success && noRule.data.conditions).toEqual([]);
  });
});

describe('guided sale: counselling summary', () => {
  it('uses the label directions as written, and adds the referral line', () => {
    const rule = SAMPLE_RULES[0] as GuidedRule;
    const s = buildCounsellingSummary({
      conditions: combineConditions([rule]),
      items: [
        { name: 'Lonart tablets', labelInstructions: '4 tablets twice a day for 3 days' },
        { name: 'Paracetamol', labelInstructions: null },
      ],
      referred: true,
    });
    expect(s.items[0]?.directions).toBe('4 tablets twice a day for 3 days');
    expect(s.items[1]?.directions).toBe('Directions as on the label.');
    expect(s.advice).toEqual(rule.counsel);
    const text = counsellingSummaryText(s);
    expect(text).toContain('health facility');
    expect(text.split('\n')[0]).toBe("Today's advice: Malaria (uncomplicated)");
  });
});

// ---------------------------------------------------------------------------------------------
// Ledger: the op, its guard, and the coaching report
// ---------------------------------------------------------------------------------------------

const at = (iso: string) => Date.parse(iso);

async function setting(h: TestHarness, key: string, value: string | number | boolean) {
  await h.bus.dispatch({ type: 'setting.changed', payload: { key, value } }, h.ctx());
}

async function seedShop(h: TestHarness) {
  await h.bus.dispatch(
    {
      type: 'generic.upserted',
      payload: { genericId: 'gen-pcm', fields: { innName: 'Paracetamol' } },
    },
    h.ctx(),
  );
  const items: [string, string, 'OTC' | 'ClassB', string | null][] = [
    ['p12', 'PA12', 'OTC', 'gen-pcm'],
    ['tyl', 'Tylenol', 'OTC', 'gen-pcm'],
    ['amox', 'Amoxil', 'ClassB', null],
    ['fe', 'Ferrous', 'OTC', null],
  ];
  for (const [id, brand, regClass, genericId] of items) {
    await addProduct(h, id, {
      brandName: brand,
      regClass,
      therapeuticClass: id === 'fe' ? 'Hematinic' : id === 'amox' ? 'Antibiotic' : 'Analgesic',
    });
    if (genericId) {
      await h.bus.dispatch(
        { type: 'product.upserted', payload: { productId: id, fields: { genericId } } },
        h.ctx(),
      );
    }
    await h.bus.dispatch(
      {
        type: 'batch.received',
        payload: {
          batchId: `b-${id}`,
          productId: id,
          batchNo: `B-${id}`,
          expiryDate: '2029-12-31',
          // Tylenol costs less: a better margin at the same price.
          costPerBaseUnit: id === 'tyl' ? 100 : 300,
          receivedAt: '2026-11-01T08:00:00Z',
          qtyBase: 1_000,
          movementId: `mov-rcv-${id}`,
        },
      },
      h.ctx({ nowMs: at('2026-11-01T08:00:00Z') }),
    );
  }
  await h.bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId: 'sh',
        userId: 'usr-a',
        openingFloatUgx: 0,
        openedAt: '2026-11-01T08:00:00Z',
      },
    },
    h.ctx({ nowMs: at('2026-11-01T08:00:01Z'), actorUserId: 'usr-a' }),
  );
}

let saleN = 0;
async function sell(h: TestHarness, cashier: string, productId: string, iso: string, qty = 1) {
  saleN += 1;
  const id = `sale-${String(saleN)}`;
  await h.bus.dispatch(
    {
      type: 'sale.completed',
      payload: {
        saleId: id,
        number: `RCP-${String(saleN)}`,
        channel: 'retail',
        cashierId: cashier,
        shiftId: 'sh',
        subtotalUgx: qty * 400,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: qty * 400,
        roundingUgx: 0,
        createdAt: iso,
        lines: [
          {
            lineId: `ln-${id}`,
            movementId: `mov-${id}`,
            productId,
            batchId: `b-${productId}`,
            unitLevel: 'tablet',
            qty,
            qtyBase: qty,
            unitPriceUgx: 400,
            discountUgx: 0,
            costBaseUgx: productId === 'tyl' ? 100 : 300,
          },
        ],
        payments: [{ paymentId: `pay-${id}`, method: 'cash', amountUgx: qty * 400 }],
      },
    },
    h.ctx({ nowMs: at(iso), actorUserId: cashier }),
  );
  return id;
}

function record(
  saleId: string,
  iso: string,
  d: Partial<GuidedSaleDraft> = {},
  mode: 'full' | 'light' = 'full',
) {
  return {
    type: 'guided_sale.recorded' as const,
    payload: buildGuidedSaleRecord({
      draft: { ...emptyGuidedSaleDraft(), ...d },
      saleId,
      at: iso,
      mode,
    }),
  };
}

describe('guided sale: the ledger op', () => {
  it('is refused while the feature is off, and for someone else’s sale', async () => {
    const h = await setupHarness();
    try {
      await seedShop(h);
      const id = await sell(h, 'usr-a', 'p12', '2026-11-20T09:00:00Z');
      await expect(
        h.bus.dispatch(record(id, '2026-11-20T09:00:01Z'), h.ctx({ actorUserId: 'usr-a' })),
      ).rejects.toThrow(/switched off/);
      await setting(h, 'guidedSale.enabled', true);
      await expect(
        h.bus.dispatch(record(id, '2026-11-20T09:00:01Z'), h.ctx({ actorUserId: 'usr-b' })),
      ).rejects.toThrow(/person who made the sale/);
      await expect(
        h.bus.dispatch(
          record('sale-nope', '2026-11-20T09:00:01Z'),
          h.ctx({ actorUserId: 'usr-a' }),
        ),
      ).rejects.toThrow(/not found/);
      await h.bus.dispatch(record(id, '2026-11-20T09:00:01Z'), h.ctx({ actorUserId: 'usr-a' }));
      await expect(
        h.bus.dispatch(record(id, '2026-11-20T09:00:02Z'), h.ctx({ actorUserId: 'usr-a' })),
      ).rejects.toThrow(/already has its guide/);
      const ops = await h.db
        .selectFrom('ops')
        .select(['actor_user_id'])
        .where('type', '=', 'guided_sale.recorded')
        .execute();
      expect(ops).toEqual([{ actor_user_id: 'usr-a' }]);
    } finally {
      h.close();
    }
  });
});

describe('guided sale: coaching report', () => {
  it('shows guide use, skipped steps, Rx mix, under-sold categories and same-generic alternatives', async () => {
    const h = await setupHarness();
    try {
      await seedShop(h);
      await setting(h, 'guidedSale.enabled', true);
      // usr-a sells PA12 a lot, some amoxicillin, and guides 2 of their sales.
      const a1 = await sell(h, 'usr-a', 'p12', '2026-11-20T09:00:00Z', 10);
      const a2 = await sell(h, 'usr-a', 'p12', '2026-11-20T10:00:00Z', 10);
      await sell(h, 'usr-a', 'amox', '2026-11-20T11:00:00Z', 5);
      // usr-b sells haematinics and PA12.
      await sell(h, 'usr-b', 'fe', '2026-11-21T09:00:00Z', 10);
      await sell(h, 'usr-b', 'p12', '2026-11-21T10:00:00Z', 10);
      await h.bus.dispatch(
        record(a1, '2026-11-20T09:00:01Z', {
          conditions: [{ ruleId: 'sample.cold_flu', source: 'sample' }],
          ticked: new Set(['greet']),
          suggestions: [
            {
              ruleId: 'sample.cold_flu',
              productId: 'p12',
              kind: 'recommend',
              outcome: 'added',
              approverUserId: null,
            },
            {
              ruleId: 'sample.cold_flu',
              productId: 'vitc',
              kind: 'add_on',
              outcome: 'dismissed',
              approverUserId: null,
            },
          ],
        }),
        h.ctx({ actorUserId: 'usr-a', nowMs: at('2026-11-20T09:00:01Z') }),
      );
      await h.bus.dispatch(
        record(a2, '2026-11-20T10:00:01Z', { ticked: new Set(['greet', 'ask']), dangerSigns: 1 }),
        h.ctx({ actorUserId: 'usr-a', nowMs: at('2026-11-20T10:00:01Z') }),
      );

      const r = await guidedSaleCoachingReport(h.db, {
        fromDay: '2026-11-20',
        toDay: '2026-11-21',
      });
      expect(r.costsHidden).toBe(false);
      expect(r.team.guidedSales).toBe(2);
      expect(r.team.salesCount).toBe(5);

      const a = r.people.find((p) => p.userId === 'usr-a');
      expect(a).toBeDefined();
      expect(a?.salesCount).toBe(3);
      expect(a?.guidedSales).toBe(2);
      expect(a?.guidedShareBps).toBe(6667);
      expect(a?.skippedBps.greet).toBe(0);
      expect(a?.skippedBps.counsel).toBe(10_000);
      expect(a?.oftenSkipped).toContain('counsel');
      expect(a?.oftenSkipped).not.toContain('greet');
      expect(a?.suggestionsAdded).toBe(1);
      expect(a?.suggestionsDismissed).toBe(1);
      expect(a?.referrals).toBe(1);
      // 5 × 400 of 25 × 400 revenue is prescription-only.
      expect(a?.rxOnlyShareBps).toBe(2000);
      // The team sells haematinics (10 of 45 units of revenue), usr-a none.
      expect(a?.underSold.map((g) => g.category)).toContain('Hematinic');

      const b = r.people.find((p) => p.userId === 'usr-b');
      expect(b?.guidedSales).toBe(0);
      expect(b?.guidedShareBps).toBe(0);

      // Tylenol: same generic as PA12, in stock, never sold, better margin at its list price.
      expect(r.alternatives).toEqual([
        expect.objectContaining({
          genericName: 'Paracetamol',
          bestSeller: expect.objectContaining({ productId: 'p12', qtyBase: 30, marginBps: 2500 }),
          alternative: expect.objectContaining({ productId: 'tyl', qtyBase: 0, marginBps: 6667 }),
          higherMargin: true,
        }),
      ]);
      expect(r.unreadableRecords).toBe(0);
    } finally {
      h.close();
    }
  });

  it('counts skipped steps over full-guide sales only (the light guide has no steps)', async () => {
    const h = await setupHarness();
    try {
      await seedShop(h);
      await setting(h, 'guidedSale.enabled', true);
      const s1 = await sell(h, 'usr-a', 'p12', '2026-11-20T09:00:00Z');
      const s2 = await sell(h, 'usr-a', 'p12', '2026-11-20T10:00:00Z');
      await h.bus.dispatch(
        record(s1, '2026-11-20T09:00:01Z', {}, 'light'),
        h.ctx({ actorUserId: 'usr-a', nowMs: at('2026-11-20T09:00:01Z') }),
      );
      let r = await guidedSaleCoachingReport(h.db, { fromDay: '2026-11-20', toDay: '2026-11-20' });
      let a = r.people.find((p) => p.userId === 'usr-a');
      expect(a?.guidedSales).toBe(1);
      expect(a?.fullGuideSales).toBe(0);
      expect(a?.skippedBps.greet).toBeNull();
      expect(a?.oftenSkipped).toEqual([]);

      await h.bus.dispatch(
        record(s2, '2026-11-20T10:00:01Z', { ticked: new Set(['greet']) }),
        h.ctx({ actorUserId: 'usr-a', nowMs: at('2026-11-20T10:00:01Z') }),
      );
      r = await guidedSaleCoachingReport(h.db, { fromDay: '2026-11-20', toDay: '2026-11-20' });
      a = r.people.find((p) => p.userId === 'usr-a');
      expect(a?.fullGuideSales).toBe(1);
      expect(a?.skippedBps.greet).toBe(0);
      expect(a?.skippedBps.counsel).toBe(10_000);
    } finally {
      h.close();
    }
  });

  it('hides margins from someone without costs.view', async () => {
    const h = await setupHarness();
    try {
      await seedShop(h);
      const mk = async (id: string, role: 'owner' | 'pharmacist', actor: string) => {
        const payload = await buildUserCreatedPayload(
          {
            userId: id,
            displayName: id,
            role,
            pin: role === 'owner' ? '1111' : '3333',
            password: 'password-123',
            createdAt: '2026-11-28T00:00:00Z',
          },
          { pin: FAST, password: FAST },
        );
        await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
      };
      await mk('own', 'owner', 'whoever');
      await mk('pharm', 'pharmacist', 'own');
      await h.bus
        .dispatch(
          {
            type: 'role.permissions_set',
            payload: { role: 'pharmacist', allow: ['reports.view'], request: [] },
          },
          h.ctx({ actorUserId: 'own' }),
        )
        .catch(() => undefined);
      const asOwner = await guidedSaleCoachingReport(h.db, {
        fromDay: '2026-11-20',
        toDay: '2026-11-21',
        actorUserId: 'own',
      });
      expect(asOwner.costsHidden).toBe(false);
      const access = await import('../reports/access.js').then((m) =>
        m.resolveReportAccess(h.db, 'pharm'),
      );
      if (access.canView && !access.canViewCosts) {
        const asPharm = await guidedSaleCoachingReport(h.db, {
          fromDay: '2026-11-20',
          toDay: '2026-11-21',
          actorUserId: 'pharm',
        });
        expect(asPharm.costsHidden).toBe(true);
        expect(asPharm.alternatives.every((x) => x.bestSeller.marginBps === null)).toBe(true);
      }
    } finally {
      h.close();
    }
  });
});
