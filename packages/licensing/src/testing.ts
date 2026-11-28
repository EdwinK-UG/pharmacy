import { generateKeyPair } from './keys.js';
import { issueLicence } from './issue.js';
import type { Licence, LicenceType } from './licence.js';

/** Test helper: ephemeral keys only. No key material is ever committed (Q11). */
export const TENANT = {
  legalName: 'SAMPLE PHARMACY LIMITED',
  tradingName: 'Sample Pharmacy',
  premisesLicenceNo: 'NDA/PRE/TEST/0001',
  address: 'Kampala, Uganda',
  tin: null,
} as const;

export function ephemeralIssuer() {
  const kp = generateKeyPair();
  return {
    ...kp,
    issue(
      type: LicenceType,
      extra: {
        maintenanceUntil?: string;
        validUntil?: string;
        seats?: number;
        nowMs?: number;
      } = {},
    ): Licence {
      return issueLicence(
        {
          type,
          tenant: { ...TENANT },
          licenceProfile: 'wholesale_and_retail',
          seats: extra.seats ?? 2,
          ...(extra.maintenanceUntil ? { maintenanceUntil: extra.maintenanceUntil } : {}),
          ...(extra.validUntil ? { validUntil: extra.validUntil } : {}),
          nowMs: extra.nowMs ?? Date.UTC(2026, 0, 1),
        },
        kp.secretKeyHex,
      );
    },
  };
}
