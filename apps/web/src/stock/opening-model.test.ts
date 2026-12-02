import { buildNdaEntries, type NdaRegisterRow } from '@dawa/core/nda-dictionary';
import { describe, expect, it } from 'vitest';
import {
  doubleCountWarning,
  expiryLabel,
  mergeSuggestions,
  nameKey,
  parseOptionalUgx,
  parseQty,
  readExpiry,
} from './opening-model.js';

const row = (over: Partial<NdaRegisterRow>): NdaRegisterRow => ({
  nda: 'NDA/MAL/HDP/0001',
  licenceHolder: 'A',
  brand: 'AMOXYL',
  generic: 'AMOXICILLIN',
  strength: '500MG',
  site: 'ACME LTD',
  country: 'INDIA',
  form: 'ORAL SOLID ORDINARY CAPSULES',
  pack: '1.0X10.0X10.0 CAPSULE BLISTER',
  registeredSerial: 41821,
  ...over,
});
const nda = (rows: Partial<NdaRegisterRow>[]) => buildNdaEntries(rows.map(row)).entries;

describe('opening count: suggestions', () => {
  it('lists the shop catalogue first, and register entries only when not already in it', () => {
    const entries = nda([
      { nda: 'NDA/1', brand: 'AMOXYL', strength: '500MG' }, // same as a catalogue product
      { nda: 'NDA/2', brand: 'AMOXYL', strength: '250MG' },
      { nda: 'NDA/3', brand: 'MOXICLAV', strength: '625MG' }, // known by NDA number
      { nda: 'NDA/4', brand: 'NEWDRUG', strength: '10MG' },
    ]);
    const s = mergeSuggestions(
      [{ productId: 'p1', brandName: 'Amoxyl', strengthLabel: '500 mg' }],
      entries,
      { ndaNumbers: new Set(['NDA/3']) },
    );
    expect(
      s.map((x) =>
        x.kind === 'product' ? `P:${x.brandName}` : x.kind === 'nda' ? `N:${x.entry.nda}` : 'D',
      ),
    ).toEqual(['P:Amoxyl', 'N:NDA/2', 'N:NDA/4']);
  });

  it('adds common non-drug items after the register, unless the shop already has one by that name', () => {
    const item = (name: string) => ({
      id: `nd-${name}`,
      name,
      kind: 'medical_device_consumable' as const,
      units: ['piece', 'box'],
    });
    const s = mergeSuggestions(
      [{ productId: 'p9', brandName: 'IV cannula 22G', strengthLabel: '' }],
      [],
      { ndaNumbers: new Set() },
      8,
      [item('IV cannula 22G'), item('IV cannula 20G')],
    );
    expect(
      s.map((x) =>
        x.kind === 'product'
          ? `P:${x.brandName}`
          : x.kind === 'non_drug'
            ? `D:${x.item.name}`
            : 'N',
      ),
    ).toEqual(['P:IV cannula 22G', 'D:IV cannula 20G']);
  });

  it('caps the list', () => {
    const many = nda(
      Array.from({ length: 20 }, (_, i) => ({
        nda: `NDA/${String(i)}`,
        brand: `DRUG${String(i)}`,
      })),
    );
    expect(mergeSuggestions([], many, { ndaNumbers: new Set() }, 5)).toHaveLength(5);
  });

  it('compares names without case, spaces or punctuation', () => {
    expect(nameKey('Amoxyl 500 mg')).toBe(nameKey('AMOXYL-500MG'));
  });
});

describe('opening count: quantity, cost and expiry', () => {
  it('quantity is a whole number above zero', () => {
    expect(parseQty('3')).toBe(3);
    expect(parseQty(' 12 ')).toBe(12);
    for (const bad of ['', '0', '-1', '2.5', 'abc', '1e3']) expect(parseQty(bad)).toBeNull();
  });

  it('cost is optional, whole UGX only', () => {
    expect(parseOptionalUgx('')).toBeNull();
    expect(parseOptionalUgx('20,000')).toBe(20_000);
    expect(parseOptionalUgx('1.5')).toBe('bad');
    expect(parseOptionalUgx('x')).toBe('bad');
  });

  it('expiry is required and read as a month end', () => {
    expect(readExpiry('', '2026-12-02')).toMatchObject({ iso: null, expired: false });
    expect(readExpiry('', '2026-12-02').problem).toMatch(/required/);
    expect(readExpiry('06/2028', '2026-12-02')).toEqual({
      iso: '2028-06-30',
      problem: null,
      expired: false,
    });
    expect(readExpiry('2027-02', '2026-12-02').iso).toBe('2027-02-28');
    expect(readExpiry('nonsense', '2026-12-02').problem).toMatch(/MM\/YYYY/);
    expect(readExpiry('03/2026', '2026-12-02')).toMatchObject({ iso: '2026-03-31', expired: true });
    expect(expiryLabel('2028-06-30')).toBe('06/2028');
    // A non-medicine may have none.
    expect(readExpiry('', '2026-12-02', true)).toEqual({
      iso: '9999-12-31',
      problem: null,
      expired: false,
    });
    expect(expiryLabel('9999-12-31')).toBe('No expiry');
    // A non-medicine may have none.
    expect(readExpiry('', '2026-12-02', true)).toEqual({
      iso: '9999-12-31',
      problem: null,
      expired: false,
    });
    expect(expiryLabel('9999-12-31')).toBe('No expiry');
  });
});

describe('opening count: double counting', () => {
  it('names where a product was already counted, and what the system already holds', () => {
    expect(doubleCountWarning({ onHandBase: 0, counted: [] }, null)).toBeNull();
    expect(doubleCountWarning({ onHandBase: 40, counted: [] }, null)).toMatch(/already holds 40/);
    const w = doubleCountWarning(
      {
        onHandBase: 100,
        counted: [{ entryId: 'e1', sectionLabel: 'Shelf A', unitQty: 2, unitLevel: 'box' }],
      },
      null,
    );
    expect(w).toContain('2 box in Shelf A');
    // The line being edited does not warn about itself.
    expect(
      doubleCountWarning(
        {
          onHandBase: 100,
          counted: [{ entryId: 'e1', sectionLabel: null, unitQty: 2, unitLevel: 'box' }],
        },
        'e1',
      ),
    ).toMatch(/already holds/);
  });
});
