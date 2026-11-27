export type LicenceProfile =
  | 'retail_pharmacy'
  | 'drug_shop'
  | 'wholesale_pharmacy'
  | 'wholesale_and_retail';

export type LicenceType = 'perpetual' | 'subscription';

export interface TenantIdentity {
  legalName: string;
  tradingName: string;
  premisesLicenceNo: string;
  address: string;
  /** Optional: omitted from all printed documents when null (PLAN §3.1 principle 6). */
  tin: string | null;
}

export interface BrandConfig {
  id: string;
  appName: string;
  shortName: string;
  description: string;
  themeColor: string;
  backgroundColor: string;
  licenceProfile: LicenceProfile;
  separateWholesalePool: boolean;
  homeScreen: 'retail_pos' | 'wholesale_desk';
  /**
   * Build-time fallback identity used only before M11 licence verification is wired.
   * From M11 onward, identity fields on all documents come exclusively from the verified licence.
   */
  tenant: TenantIdentity;
}

export function hasWholesaleDesk(profile: LicenceProfile): boolean {
  return profile === 'wholesale_pharmacy' || profile === 'wholesale_and_retail';
}

export function hasRetailPos(profile: LicenceProfile): boolean {
  return (
    profile === 'retail_pharmacy' || profile === 'drug_shop' || profile === 'wholesale_and_retail'
  );
}
