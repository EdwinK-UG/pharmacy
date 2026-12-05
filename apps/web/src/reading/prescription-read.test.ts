import { generateDeviceKeyPair } from '@dawa/licensing';
import { describe, expect, it, vi } from 'vitest';
import type { CloudIdentity } from './cloud-client.js';
import { readPrescriptionForPatient } from './prescription-read.js';

const device = generateDeviceKeyPair();
const identity: CloudIdentity = {
  licenceJson: '{"licenceId":"lic_ABCDEF123456"}',
  licenceId: 'lic_ABCDEF123456',
  deviceId: 'dev-1',
  deviceSecretKeyHex: device.secretKeyHex,
};
const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], { type: 'image/jpeg' });
const base = { baseUrl: 'https://reader.test', resize: (b: Blob) => Promise.resolve(b) };

describe('readPrescriptionForPatient', () => {
  it('asks the consent check about THIS patient and sends nothing when it says no', async () => {
    const f = vi.fn(() => Promise.resolve(new Response('{}')));
    const asked: string[] = [];
    await expect(
      readPrescriptionForPatient(
        [blob],
        'rd-abc12345',
        identity,
        { id: 'pat-7', actorUserId: 'usr-1' },
        {
          ...base,
          fetch: f as typeof fetch,
          readConsent: (id) => {
            asked.push(id);
            return Promise.resolve(false);
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'consent_required' });
    expect(asked).toEqual(['pat-7']);
    expect(f).not.toHaveBeenCalled();
  });
});
