import { describe, expect, it } from 'vitest';
import {
  evaluatePharmacistOnDuty,
  isPomRegClass,
  PHARMACIST_ON_DUTY_CITE,
  PHARMACIST_ON_DUTY_PACK_ID,
} from './pharmacist-on-duty.js';
import { DEFAULT_COMPLIANCE_SETTINGS } from './index.js';

describe('rule pack UG-pharmacist-on-duty-v1', () => {
  it('is off by default and an off rule produces no finding at all', () => {
    expect(DEFAULT_COMPLIANCE_SETTINGS.pharmacistOnDuty).toBe('off');
    expect(
      evaluatePharmacistOnDuty({
        mode: 'off',
        lineRegClasses: ['ClassA', 'Controlled'],
        pharmacistPresent: false,
      }),
    ).toBeNull();
  });

  it('flags a POM sale with no pharmacist, as warn or block, with its citation', () => {
    for (const mode of ['warn', 'block'] as const) {
      const f = evaluatePharmacistOnDuty({
        mode,
        lineRegClasses: ['OTC', 'ClassB'],
        pharmacistPresent: false,
      });
      expect(f).toMatchObject({ mode, ruleId: 'pharmacist_on_duty' });
      expect(f?.cite).toBe(PHARMACIST_ON_DUTY_CITE);
    }
    expect(PHARMACIST_ON_DUTY_PACK_ID).toBe('UG-pharmacist-on-duty-v1');
  });

  it('does not flag OTC or unclassified goods, or any sale when a pharmacist is present', () => {
    expect(
      evaluatePharmacistOnDuty({
        mode: 'block',
        lineRegClasses: ['OTC', 'Unclassified'],
        pharmacistPresent: false,
      }),
    ).toBeNull();
    expect(
      evaluatePharmacistOnDuty({
        mode: 'block',
        lineRegClasses: ['ClassA'],
        pharmacistPresent: true,
      }),
    ).toBeNull();
    expect(['ClassA', 'ClassB', 'ClassC', 'Controlled'].every(isPomRegClass)).toBe(true);
    expect(['OTC', 'Unclassified', 'x'].some(isPomRegClass)).toBe(false);
  });
});
