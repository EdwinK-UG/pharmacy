import { describe, expect, it } from 'vitest';
import { hasRetailPos, hasWholesaleDesk, type BrandConfig } from './index.js';

describe('@dawa/licensing profile helpers', () => {
  it('maps licence profiles to enabled counters', () => {
    expect(hasRetailPos('retail_pharmacy')).toBe(true);
    expect(hasWholesaleDesk('retail_pharmacy')).toBe(false);

    expect(hasRetailPos('drug_shop')).toBe(true);
    expect(hasWholesaleDesk('drug_shop')).toBe(false);

    expect(hasRetailPos('wholesale_pharmacy')).toBe(false);
    expect(hasWholesaleDesk('wholesale_pharmacy')).toBe(true);

    expect(hasRetailPos('wholesale_and_retail')).toBe(true);
    expect(hasWholesaleDesk('wholesale_and_retail')).toBe(true);
  });

  it('allows null TIN in BrandConfig tenant identity', () => {
    const sample: BrandConfig = {
      id: 'sample',
      appName: 'Sample Pharmacy POS',
      shortName: 'Sample POS',
      description: 'Test profile',
      themeColor: '#0f766e',
      backgroundColor: '#f8fafc',
      licenceProfile: 'wholesale_and_retail',
      separateWholesalePool: false,
      homeScreen: 'retail_pos',
      tenant: {
        legalName: 'SAMPLE PHARMACY LIMITED',
        tradingName: 'Sample Pharmacy',
        premisesLicenceNo: 'NDA/PRE/TEST/0001',
        address: 'Kampala, Uganda',
        tin: null,
      },
    };
    expect(sample.tenant.tin).toBeNull();
  });
});
