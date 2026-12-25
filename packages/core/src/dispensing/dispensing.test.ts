import { describe, expect, it } from 'vitest';
import { baseQty } from '../units.js';
import {
  checkCart,
  contentHash,
  labelText,
  loadPack,
  PackSchema,
  quantityFor,
  regimensFor,
} from './index.js';
import type {
  DispensingInput,
  DispensingProduct,
  Patient,
  Regimen,
  RulePack,
  Status,
} from './index.js';

const cite = { section: 'TEST FIXTURE', page: 1, pdfPage: 1, quote: 'Invented for engine tests' };
const v = <T>(value: T) => ({ value, cite });
const draft = (): Status => ({ state: 'draft', contentHash: '0'.repeat(64) });
const u = { unknown: true, why: 'TEST FIXTURE: not stated' } as const;
const generic = 'Testamol';

function first<T>(items: readonly T[]): T {
  const [value] = items;
  if (value === undefined) throw new Error('Test fixture is missing its first item');
  return value;
}

function fixture(overrides: Partial<Regimen> = {}): RulePack {
  const regimen: Regimen = {
    id: 'test.regimen',
    indication: 'test.condition',
    population: {},
    dose: v({ amount: 100, unit: 'mg' }),
    perDoseMax: v({ amount: 150, unit: 'mg' }),
    perDayMax: v({ amount: 450, unit: 'mg' }),
    timesPerDay: v(3),
    intervalHours: u,
    durationDays: v(7),
    rounding: v('whole_only'),
    formRequired: v('tablet'),
    status: draft(),
    ...overrides,
  };
  const pack: RulePack = {
    packId: 'test.fixture',
    packVersion: 1,
    source: {
      title: 'TEST FIXTURE',
      edition: 'fixture',
      publisher: 'Synthetic',
      fileName: 'synthetic',
      sha256: '0'.repeat(64),
      pages: 1,
    },
    conditions: [
      {
        id: 'test.condition',
        name: 'TEST FIXTURE',
        source: cite,
        links: [{ monographId: 'test.mono', regimenId: regimen.id }],
        gaps: [],
        dangerSigns: [],
        referWhen: [],
        counselling: [],
        status: draft(),
      },
    ],
    monographs: [
      {
        id: 'test.mono',
        generic,
        forms: [v('oral')],
        contraindications: [
          v({
            level: 'stop',
            when: { kind: 'population', population: { pregnancy: v('trimester1') } },
            text: 'TEST FIXTURE: first trimester stop',
          }),
        ],
        cautions: [],
        dangerSigns: [],
        referWhen: [],
        counselling: [],
        regimens: [regimen],
        status: draft(),
      },
    ],
  };
  for (const item of [regimen, ...pack.monographs, ...pack.conditions]) {
    item.status = {
      state: 'approved',
      contentHash: contentHash(item),
      approvedBy: 'TEST FIXTURE',
      approvedAt: '2000-01-01',
    };
  }
  return pack;
}

const unit = (level: string, qty: number, splittable = true) => ({
  level,
  name: level,
  baseQty: baseQty(qty),
  splittable,
});
const product: DispensingProduct = {
  generic,
  dosageForm: 'film-coated tablet',
  form: 'tablet',
  strength: { amounts: [{ ingredient: generic, mg: 100 }] },
  units: [unit('tablet', 1), unit('strip', 10), unit('box', 100)],
};

function input(
  overrides: Partial<Regimen> = {},
  choices: { product?: DispensingProduct; patient?: Patient } = {},
): DispensingInput {
  const regimen = first(loadPack(fixture(overrides)).regimens);
  return { regimen, product: choices.product ?? product, patient: choices.patient ?? {} };
}

describe('dispensing pack approval', () => {
  it('accepts valid approvals and ignores draft, retired and rejected regimens', () => {
    expect(loadPack(JSON.stringify(fixture())).regimens).toHaveLength(1);
    for (const state of ['draft', 'rejected', 'retired'] as const) {
      const pack = fixture();
      first(first(pack.monographs).regimens).status.state = state;
      expect(loadPack(pack).regimens).toHaveLength(0);
    }
  });

  it('ignores stale approvals and requires approved condition and monograph', () => {
    const pack = fixture();
    first(first(pack.monographs).regimens).dose = v({ amount: 101, unit: 'mg' });
    expect(loadPack(pack).regimens).toHaveLength(0);
    first(pack.monographs).status.contentHash = contentHash(first(pack.monographs));
    expect(loadPack(pack).regimens).toHaveLength(0);
    for (const item of ['monographs', 'conditions'] as const) {
      const fresh = fixture();
      const entry = item === 'monographs' ? first(fresh.monographs) : first(fresh.conditions);
      entry.status.state = 'draft';
      expect(loadPack(fresh).regimens).toHaveLength(0);
    }
  });

  it('holds the approved snapshot immutable and refuses a lookalike regimen', () => {
    const original = fixture();
    const approved = first(loadPack(original).regimens);
    expect(Object.isFrozen(approved.dose)).toBe(true);
    expect(quantityFor({ ...input(), regimen: { ...approved } }).kind).toBe('refused');
    first(first(original.monographs).regimens).status.state = 'retired';
    expect(loadPack(original).regimens).toHaveLength(0);
  });

  it('returns an empty result and reason for a damaged pack', () => {
    expect(loadPack('{"packId"')).toMatchObject({ regimens: [], reason: expect.any(String) });
    const damaged = fixture();
    first(first(damaged.conditions).links).regimenId = 'test.missing';
    expect(loadPack(damaged)).toMatchObject({
      regimens: [],
      reason: expect.stringContaining('link'),
    });
  });
});

describe('matching and quantities', () => {
  it('asks for a missing weight and honours exclusive bounds', () => {
    const pack = loadPack(
      fixture({
        population: { weightKg: v({ min: 10, minExclusive: true }) },
        dose: v({ amount: 5, unit: 'mg/kg' }),
      }),
    );
    const query = { generic, conditionId: 'test.condition' };
    expect(regimensFor(pack, { ...query, patient: {} })).toEqual({
      regimens: [],
      needs: ['weightKg'],
    });
    expect(regimensFor(pack, { ...query, patient: { weightKg: 10 } }).regimens).toHaveLength(0);
    expect(regimensFor(pack, { ...query, patient: { weightKg: 11 } }).regimens).toHaveLength(1);
    expect(quantityFor(input({ dose: v({ amount: 5, unit: 'mg/kg' }) }))).toEqual({
      kind: 'unknown',
      missing: ['weightKg'],
    });
  });

  it('propagates unknown clinical fields and requires confirmation of contextual criteria', () => {
    expect(quantityFor(input({ perDayMax: u, dose: u }))).toEqual({
      kind: 'unknown',
      missing: ['exact dose', 'daily maximum'],
    });
    expect(quantityFor(input({ context: v('TEST FIXTURE context') }))).toEqual({
      kind: 'unknown',
      missing: ['confirmed treatment context'],
    });
    expect(labelText(input({ durationDays: v({ min: 2, max: 4 }) }))).toBeNull();
  });

  it('refuses doses that do not divide and only allows an explicitly approved half tablet', () => {
    const half = { dose: v({ amount: 50, unit: 'mg' } as const) };
    expect(quantityFor(input(half)).kind).toBe('refused');
    const approvedHalf = input({ ...half, rounding: v('half_tablet_ok') });
    expect(quantityFor(approvedHalf)).toMatchObject({
      kind: 'ok',
      neededBaseUnits: 11,
      totalBaseUnits: 11,
    });
    expect(labelText(approvedHalf)).toBe('Take half a tablet 3 times a day for 7 days');
    expect(
      quantityFor(
        input({
          dose: v({ amount: 25, unit: 'mg' }),
          rounding: v('half_tablet_ok'),
        }),
      ).kind,
    ).toBe('refused');
  });

  it('returns quantities in the actual strip or pack size and supports whole-strip sales', () => {
    expect(quantityFor(input())).toMatchObject({
      kind: 'ok',
      neededBaseUnits: 21,
      totalBaseUnits: 21,
      units: [
        { level: 'strip', qty: 2 },
        { level: 'tablet', qty: 1 },
      ],
    });
    expect(labelText(input())).toBe('Take 1 tablet 3 times a day for 7 days');
    const different = {
      ...product,
      units: [unit('tablet', 1), unit('strip', 12), unit('box', 120)],
    };
    expect(
      quantityFor(input({}, { product: { ...different, wholeDefaultUnitsOnly: true } })),
    ).toMatchObject({
      neededBaseUnits: 21,
      totalBaseUnits: 24,
      units: [{ level: 'strip', qty: 2 }],
    });
    expect(
      quantityFor(
        input({}, { product: { ...different, defaultUnit: 'pack', wholeDefaultUnitsOnly: true } }),
      ),
    ).toMatchObject({
      neededBaseUnits: 21,
      totalBaseUnits: 120,
      units: [{ level: 'box', qty: 1 }],
    });
    const sealed = { ...product, units: [unit('tablet', 1), unit('box', 20, false)] };
    expect(quantityFor(input({}, { product: sealed }))).toMatchObject({
      neededBaseUnits: 21,
      totalBaseUnits: 40,
      units: [{ level: 'box', qty: 2 }],
    });
  });

  it('handles liquid concentration and rounds the supply up to whole bottles', () => {
    const liquid: DispensingProduct = {
      ...product,
      dosageForm: 'oral suspension',
      form: 'liquid',
      strength: { amounts: [{ ingredient: generic, mg: 100 }], perMl: 5 },
      bottleMl: 60,
      units: [unit('bottle', 1, false)],
    };
    const args = input({ formRequired: v('liquid') }, { product: liquid });
    expect(quantityFor(args)).toMatchObject({
      kind: 'ok',
      neededBaseUnits: 2,
      totalBaseUnits: 2,
      units: [{ level: 'bottle', qty: 2 }],
      working: expect.stringContaining('105 ml'),
    });
    expect(labelText(args)).toBe('Take 5 ml 3 times a day for 7 days');
    const mlStock = { ...liquid, units: [unit('ml', 1), unit('bottle', 60, false)] };
    expect(quantityFor({ ...args, product: mlStock })).toMatchObject({
      neededBaseUnits: 105,
      totalBaseUnits: 120,
    });
  });

  it('enforces the per-dose and per-day limits before any stock-unit rounding', () => {
    expect(quantityFor(input({ perDoseMax: v({ amount: 99, unit: 'mg' }) }))).toEqual({
      kind: 'refused',
      reason: 'Dose exceeds the reviewed per-dose maximum.',
    });
    expect(quantityFor(input({ perDayMax: v({ amount: 299, unit: 'mg' }) }))).toEqual({
      kind: 'refused',
      reason: 'Dose exceeds the reviewed daily maximum.',
    });
    expect(quantityFor(input({ timesPerDay: v(2), intervalHours: v(6) })).kind).toBe('refused');
  });

  it('rejects unsafe numeric stock quantities and preserves exact decimal conversions', () => {
    const over = input({ durationDays: v(Number.MAX_SAFE_INTEGER) });
    expect(quantityFor(over).kind).toBe('refused');
    expect(
      quantityFor(input({}, { product: { ...product, units: [unit('tablet', 0)] } })).kind,
    ).toBe('refused');
    const decimalProduct = {
      ...product,
      strength: { amounts: [{ ingredient: generic, mg: 0.1 }] },
    };
    expect(
      quantityFor(input({ dose: v({ amount: 0.3, unit: 'mg' }) }, { product: decimalProduct })),
    ).toMatchObject({
      kind: 'ok',
      neededBaseUnits: 63,
      totalBaseUnits: 63,
    });
  });

  it('checks approved warnings only and flags duplicates from exact ingredient names', () => {
    const rows = [{ generic }, { generic: `${generic} + Fakeine` }];
    const pack = fixture();
    const queried = checkCart(loadPack(pack), {
      items: rows,
      patient: { pregnant: true, trimester: 1 },
    });
    expect(queried.hits).toMatchObject([
      { kind: 'guideline', level: 'stop', cite },
      { kind: 'duplicate_ingredient', items: [0, 1], cite: null },
    ]);
    expect(checkCart(loadPack(pack), { items: rows, patient: {} }).needs).toEqual(['pregnant']);
    first(pack.monographs).status.state = 'draft';
    expect(checkCart(loadPack(pack), { items: rows, patient: {} }).hits).toMatchObject([
      { kind: 'duplicate_ingredient' },
    ]);
    expect(PackSchema.safeParse(fixture()).success).toBe(true);
  });
});
