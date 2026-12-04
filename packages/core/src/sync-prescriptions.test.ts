import { describe, expect, it } from 'vitest';
import { footprintsCommute, opFootprint } from './sync-order.js';

const fp = (type: string, payload: Record<string, unknown>) =>
  opFootprint({ type, payload } as never);

describe('prescription op footprints (ADR-024 part B, ADR-025)', () => {
  const recorded = fp('prescription.recorded', { prescriptionId: 'rx-1', patientId: 'pat-1' });
  const dispensed = fp('prescription.dispensed', { prescriptionId: 'rx-1' });

  it('no prescription op is "global": each names the rows it touches', () => {
    for (const f of [
      recorded,
      dispensed,
      fp('prescription.items_matched', {
        prescriptionId: 'rx-1',
        matches: [{ lineNo: 1, productId: 'p-1' }],
      }),
    ]) {
      expect(f).not.toBe('global');
    }
  });

  it('a supply needs its prescription, so it is ordered after the record', () => {
    expect(footprintsCommute(recorded, dispensed)).toBe(false);
  });

  it('two supplies of one prescription commute (a count only goes up)', () => {
    expect(footprintsCommute(dispensed, dispensed)).toBe(true);
  });

  it('a record for a patient is ordered against an erase of that patient, not another patient', () => {
    const erase = fp('patient.erased', { patientId: 'pat-1' });
    const eraseOther = fp('patient.erased', { patientId: 'pat-2' });
    expect(footprintsCommute(recorded, erase)).toBe(false);
    expect(footprintsCommute(recorded, eraseOther)).toBe(true);
  });

  it('two matches on one prescription are ordered (the last one wins); on different ones they are not', () => {
    const m = (id: string) =>
      fp('prescription.items_matched', {
        prescriptionId: id,
        matches: [{ lineNo: 1, productId: 'p-1' }],
      });
    expect(footprintsCommute(m('rx-1'), m('rx-1'))).toBe(false);
    expect(footprintsCommute(m('rx-1'), m('rx-2'))).toBe(true);
  });

  it('a record without a patient does not touch any patient row', () => {
    const manual = fp('prescription.recorded', { prescriptionId: 'rx-9', patientId: null });
    expect(manual).toEqual([['rx:rx-9', 'create']]);
  });
});
