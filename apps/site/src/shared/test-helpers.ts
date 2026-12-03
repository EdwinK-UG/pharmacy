import {
  computeFingerprintHash,
  createActivationRequestCode,
  generateDeviceKeyPair,
} from '@dawa/licensing';

/** A genuine activation request code from a throw-away device key (tests only; never a vendor key). */
export function makeRealRequestCode(licenceId: string | null = null): string {
  const key = generateDeviceKeyPair();
  return createActivationRequestCode(
    {
      deviceId: 'dev-test-1',
      secretKeyHex: key.secretKeyHex,
      fingerprintHash: computeFingerprintHash(['win10', 'dev-test-1']),
    },
    { licenceId, nowMs: Date.UTC(2026, 11, 2, 9), nonceHex: '0123456789abcdef' },
  );
}

export const GOOD_FORM = (code: string): Record<string, unknown> => ({
  requestCode: code,
  pharmacyName: 'Sunrise Pharmacy',
  town: 'Ntinda',
  district: 'Kampala',
  contactName: 'Jane Example',
  phone: '0700 000 000',
  email: 'jane@example.com',
  ndaLicenceNo: '',
  computers: '2',
  heardFrom: 'whatsapp',
  notes: 'Please call after 2pm.',
  consent: true,
});
