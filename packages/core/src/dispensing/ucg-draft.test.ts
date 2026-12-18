import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SAMPLE_RULES } from '../guided-sale/rules.js';
import { baseQty } from '../units.js';
import { CitationSchema, contentHash, loadPack, PackSchema, quantityFor } from './index.js';
import type { Citation, DispensingProduct, Patient } from './index.js';
import rawPack from './packs/ug-ucg-2023.json';

const pack = PackSchema.parse(rawPack);
const clinicalItems = [
  ...pack.conditions,
  ...pack.monographs,
  ...pack.monographs.flatMap((mono) => mono.regimens),
];

interface PharmacistCase {
  id: string;
  state: 'draft' | 'approved';
  regimenId: string;
  patient: Patient;
  confirmedContext: boolean;
  product: Omit<DispensingProduct, 'units'> & {
    units: Array<{ level: string; name: string; baseQty: number; splittable: boolean }>;
  };
  expectedQuantity: { value: number; unit: string; working: string };
  expected: Record<string, unknown>;
  cite: Citation;
}

const cases = JSON.parse(
  readFileSync(
    new URL('../../../../docs/clinical/ug-ucg-2023/cases.draft.json', import.meta.url),
    'utf8',
  ),
) as PharmacistCase[];

describe('Uganda Clinical Guidelines draft pack', () => {
  it('keeps every version 1 item and real case in draft with no runtime regimens', () => {
    if (pack.packVersion !== 1) return;
    expect(pack.label).toBe('TEST ONLY — NOT FOR CLINICAL USE');
    expect(clinicalItems.length).toBeGreaterThan(0);
    for (const item of clinicalItems) {
      expect(item.status.state, item.id).toBe('draft');
      expect(item.status.contentHash, item.id).toBe(contentHash(item));
    }
    expect(cases.every(({ state }) => state === 'draft')).toBe(true);
    expect(loadPack(rawPack)).toMatchObject({ conditions: [], monographs: [], regimens: [] });
  });

  it('reuses the existing guided-sale condition IDs', () => {
    expect(pack.conditions.map(({ id }) => id)).toEqual(
      expect.arrayContaining(SAMPLE_RULES.map(({ id }) => id)),
    );
  });

  it('requires every numeric clinical value to be cited and every unknown to have a reason', () => {
    function visit(value: unknown, inCitation = false, path = 'item'): void {
      if (typeof value === 'number') expect(inCitation, path).toBe(true);
      if (!value || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      const source = node.cite ?? (path.endsWith('.source') ? node : null);
      if (source) {
        const citation = CitationSchema.parse(source);
        expect(citation.pdfPage, path).toBeLessThanOrEqual(pack.source.pages);
      }
      if (node.unknown === true) expect(node.why, path).toEqual(expect.any(String));
      for (const [key, child] of Object.entries(node)) {
        if (key === 'status' || key === 'cite' || key === 'source' || key === 'regimens') continue;
        visit(child, (key === 'value' && Boolean(node.cite)) || inCitation, `${path}.${key}`);
      }
    }
    clinicalItems.forEach((item) => visit(item, false, item.id));
  });

  const regimens = new Map(loadPack(rawPack).regimens.map((regimen) => [regimen.id, regimen]));
  const approved = cases.filter(({ regimenId }) => regimens.has(regimenId));
  it(`${String(approved.length)} approved cases`, () => {
    expect(cases.length).toBeGreaterThan(0);
    const authored = new Set(pack.monographs.flatMap((mono) => mono.regimens.map(({ id }) => id)));
    for (const scenario of cases) {
      expect(authored.has(scenario.regimenId), scenario.id).toBe(true);
      expect(CitationSchema.safeParse(scenario.cite).success, scenario.id).toBe(true);
    }
    for (const scenario of approved) {
      const regimen = regimens.get(scenario.regimenId);
      if (!regimen) throw new Error('Approved case has no loaded regimen');
      const units = scenario.product.units.map((unit) => ({
        ...unit,
        baseQty: baseQty(unit.baseQty),
      }));
      expect(
        quantityFor({
          ...scenario,
          regimen,
          product: { ...scenario.product, units },
        }),
        scenario.id,
      ).toMatchObject(scenario.expected);
    }
  });
});
