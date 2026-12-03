import { describe, expect, it } from 'vitest';
import { normalizeExpiryYearMonth } from '../normalizers.js';
import { parseCatalogueCsv } from '../eval/catalogue.js';
import { parseTruthInvoice } from '../eval/truth.js';
import {
  buildSyntheticInvoices,
  mulberry32,
  syntheticCatalogueCsv,
  truthFromSpec,
} from './spec.js';

describe('synthetic invoice set', () => {
  const specs = buildSyntheticInvoices();

  it('is deterministic', () => {
    expect(JSON.stringify(buildSyntheticInvoices())).toBe(JSON.stringify(specs));
    const r = mulberry32(1);
    expect(r()).toBeGreaterThanOrEqual(0);
  });

  it('has both layouts, several pages, skew and pen marks', () => {
    expect(
      specs
        .map((s) => s.layout)
        .sort()
        .join(''),
    ).toBe('AAAAAAAAABBBBBBBB');
    expect(specs.some((s) => s.pages.length > 1)).toBe(true);
    expect(specs.some((s) => s.pages.some((p) => !p.header))).toBe(true);
    expect(specs.some((s) => s.photo.rotationDeg !== 0 && s.photo.skew > 0)).toBe(true);
    const pens = specs.flatMap((s) => s.pages.flatMap((p) => p.rows.map((r) => r.pen)));
    expect(pens).toContain('tick');
    expect(pens).toContain('strike_batch');
    expect(
      new Set(specs.flatMap((s) => s.pages.flatMap((p) => p.rows.map((r) => r.penColour)))),
    ).toContain('blue');
  });

  it('includes photos stored sideways and upside down', () => {
    const turns = specs.map((s) => s.photo.quarterTurns ?? 0);
    expect([1, 2, 3].every((t) => turns.includes(t))).toBe(true);
    expect(specs.some((s) => s.photo.landscapeCanvas)).toBe(true);
    expect(specs.some((s) => s.wideDescription)).toBe(true);
    // a 90-turned page whose skew drifts about one row pitch across the table
    expect(
      specs.some(
        (s) => (s.photo.quarterTurns ?? 0) > 0 && s.photo.skew === 0 && s.photo.rotationDeg >= 2.8,
      ),
    ).toBe(true);
    // one photo larger than the OCR cap (1500 x 2000 x 1.7 = 2550 x 3400)
    expect(specs.some((s) => (s.photo.outputScale ?? 1) * 2000 > 2200)).toBe(true);
    // a small rotation without perspective, after a quarter turn
    expect(
      specs.some(
        (s) =>
          (s.photo.quarterTurns ?? 0) > 0 &&
          s.photo.skew === 0 &&
          s.photo.rotationDeg >= 2 &&
          s.photo.folder,
      ),
    ).toBe(true);
    // a continuation page with no header
    expect(specs.some((s) => s.pages.some((p, i) => i > 0 && !p.header))).toBe(true);
  });

  it('keeps every truth file self-consistent (qty x rate = amount, totals, expiry)', () => {
    for (const spec of specs) {
      const truth = parseTruthInvoice(truthFromSpec(spec));
      let sum = 0;
      for (const line of truth.line_items) {
        expect((line.qty ?? 0) * (line.unit_price ?? 0)).toBe(line.amount);
        sum += line.amount ?? 0;
        if (spec.layout === 'A') {
          expect(normalizeExpiryYearMonth(line.expiry_raw ?? '')).toBe(line.expiry);
          expect(line.batch).toBeTruthy();
        } else {
          expect(line.batch).toBeNull();
        }
      }
      expect(sum).toBe(truth.totals?.grand_total);
      expect(truth.images).toHaveLength(spec.pages.length);
      expect(truth.has_batch_numbers).toBe(spec.layout === 'A');
    }
  });

  it('every truth product id is in the catalogue CSV', () => {
    const ids = new Set(parseCatalogueCsv(syntheticCatalogueCsv()).map((p) => p.id));
    for (const spec of specs) {
      for (const l of truthFromSpec(spec).line_items)
        expect(ids.has(l.product_id ?? '')).toBe(true);
    }
  });

  it('contains no real supplier, patient or pilot name', () => {
    const text = JSON.stringify(specs.map(truthFromSpec));
    expect(text).toContain('Synthetic');
    expect(text).not.toMatch(/gmail|@|\bNDA\//);
  });
});
