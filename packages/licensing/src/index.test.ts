import { describe, expect, it } from 'vitest';
import { TITANIUM_PILOT_PROFILE } from './index.js';

describe('@dawa/licensing pilot profile', () => {
  it('matches Titanium Family Medicare Limited configuration with no TIN', () => {
    expect(TITANIUM_PILOT_PROFILE.tenant.legalName).toBe('TITANIUM FAMILY MEDICARE LIMITED');
    expect(TITANIUM_PILOT_PROFILE.tenant.premisesLicenceNo).toBe('NDA/PRE/WHP/0020');
    expect(TITANIUM_PILOT_PROFILE.tenant.tin).toBeNull();
    expect(TITANIUM_PILOT_PROFILE.licenceProfile).toBe('wholesale_and_retail');
    expect(TITANIUM_PILOT_PROFILE.separateWholesalePool).toBe(false);
    expect(TITANIUM_PILOT_PROFILE.homeScreen).toBe('retail_pos');
  });
});
