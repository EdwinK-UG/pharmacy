import { generateDeviceKeyPair } from '@dawa/licensing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudIdentity } from './cloud-client.js';

const consent =
  vi.fn<(db: unknown, actor: string | undefined, patientId: string) => Promise<boolean>>();
vi.mock('@dawa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dawa/core')>()),
  readCloudReadingConsent: (db: unknown, actor: string | undefined, patientId: string) =>
    consent(db, actor, patientId),
}));
vi.mock('../db/client.js', () => ({ getAppLedger: () => Promise.resolve({ db: 'the-ledger' }) }));

const { readPrescriptionForPatient } = await import('./prescription-read.js');

const device = generateDeviceKeyPair();
const identity: CloudIdentity = {
  licenceJson: '{"licenceId":"lic_ABCDEF123456"}',
  licenceId: 'lic_ABCDEF123456',
  deviceId: 'dev-1',
  deviceSecretKeyHex: device.secretKeyHex,
};
const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], { type: 'image/jpeg' });
const rx = {
  kind: 'prescription',
  prescriber: {},
  date: { value: null, confidence: 0, uncertain: false },
  patient: {},
  items: [],
  signature: 'unclear',
  notes: [],
  meta: { model: 'm', latencyMs: 1, images: 1, promptVersion: 'rx', allowance: { entitled: true } },
};
const ok = () =>
  Promise.resolve(
    new Response(JSON.stringify(rx), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
const transport = (f: ReturnType<typeof vi.fn>) => ({
  baseUrl: 'https://reader.test',
  resize: (b: Blob) => Promise.resolve(b),
  fetch: f as unknown as typeof fetch,
});

beforeEach(() => consent.mockReset());

describe('readPrescriptionForPatient binds the consent check to the ledger', () => {
  it('asks the ledger about THIS patient as THIS user and sends nothing when it says no', async () => {
    consent.mockResolvedValue(false);
    const f = vi.fn(ok);
    await expect(
      readPrescriptionForPatient(
        [blob],
        'rd-abc12345',
        identity,
        { id: 'pat-7', actorUserId: 'usr-1' },
        transport(f),
      ),
    ).rejects.toMatchObject({ code: 'consent_required' });
    expect(consent).toHaveBeenCalledWith('the-ledger', 'usr-1', 'pat-7');
    expect(f).not.toHaveBeenCalled();
  });

  it('reads once before the upload and once after the answer, and returns the answer when both say yes', async () => {
    consent.mockResolvedValue(true);
    const f = vi.fn(ok);
    const r = await readPrescriptionForPatient(
      [blob],
      'rd-abc12345',
      identity,
      { id: 'pat-7', actorUserId: 'usr-1' },
      transport(f),
    );
    expect(r.kind).toBe('prescription');
    expect(consent).toHaveBeenCalledTimes(2);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('drops the answer when the ledger says the consent was withdrawn while the read ran', async () => {
    consent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const f = vi.fn(ok);
    await expect(
      readPrescriptionForPatient(
        [blob],
        'rd-abc12345',
        identity,
        { id: 'pat-7', actorUserId: 'usr-1' },
        transport(f),
      ),
    ).rejects.toMatchObject({ code: 'consent_withdrawn' });
    expect(f).toHaveBeenCalledTimes(1);
  });
});
