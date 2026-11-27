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

export interface PilotProfileConfig {
  tenant: TenantIdentity;
  licenceProfile: LicenceProfile;
  separateWholesalePool: boolean;
  homeScreen: 'retail_pos' | 'wholesale_desk';
}

export const TITANIUM_PILOT_PROFILE: PilotProfileConfig = {
  tenant: {
    legalName: 'TITANIUM FAMILY MEDICARE LIMITED',
    tradingName: 'Titanium Family Medicare',
    premisesLicenceNo: 'NDA/PRE/WHP/0020',
    address: 'Masanafu, Sentema Road, Kampala',
    tin: null,
  },
  licenceProfile: 'wholesale_and_retail',
  separateWholesalePool: false,
  homeScreen: 'retail_pos',
};
