import { describe, expect, it } from 'vitest';
import { listAuditEntries } from './audit.js';
import { buildUserCreatedPayload } from './auth.js';
import { PermissionDeniedError } from './authorization.js';
import { buildDataExport } from './data-export.js';
import { PatientStateError } from './patient-guards.js';
import {
  loadPrescription,
  findSimilarPrescriptions,
  loadPrescriptionImage,
  openPatientPrescriptions,
  recordPrescription,
  ORPHAN_IMAGE_GRACE_MS,
  sameDrugName,
  sweepOrphanPrescriptionImages,
  viewPrescriptionImage,
  retainedPrescriptionNotice,
  storePrescriptionImage,
} from './prescription-queries.js';
import { exportPatientRecord } from './patient-maintenance.js';
import { readCloudReadingConsent } from './patient-queries.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import type { Role } from './permissions.js';
import { checkPrescription, retainUntil, type PrescriptionDraft } from './rx-checklist.js';
import { addProduct, setupHarness, TEST_NOW, type TestHarness } from './test-harness.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const OWNER = 'usr-owner';
const PHARM = 'usr-pharm';
const CASH = 'usr-cash';
const NOW = new Date(TEST_NOW).toISOString();
/** The base64 of a tiny JPEG-looking payload (starts with the JPEG magic, /9j/). */
const JPEG_B64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/';

async function addUser(h: TestHarness, id: string, role: Role, actor: string): Promise<void> {
  const payload = await buildUserCreatedPayload(
    {
      userId: id,
      displayName: id,
      role,
      pin: '1234',
      password: role === 'owner' || role === 'pharmacist' ? 'password-123' : null,
      createdAt: NOW,
    },
    { pin: FAST, password: FAST },
  );
  await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
}

async function staffed(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p-1', { brandName: 'Testamol' });
  await addUser(h, OWNER, 'owner', 'bootstrap');
  await addUser(h, PHARM, 'pharmacist', OWNER);
  await addUser(h, CASH, 'cashier', OWNER);
  await h.bus.dispatch(
    {
      type: 'patient.upserted',
      payload: {
        patientId: 'pat-1',
        createdAt: NOW,
        fields: { name: 'Jane Testperson', phone: '+256772000111' },
      },
    },
    h.ctx({ actorUserId: PHARM }),
  );
  return h;
}

const rx = (over: Record<string, unknown> = {}) => ({
  prescriptionId: 'rx-0001',
  patientId: 'pat-1',
  recordedAt: NOW,
  source: 'manual' as const,
  rxDate: '2026-11-27',
  prescriberName: 'Dr Test Prescriber',
  prescriberQualification: 'MBChB',
  prescriberAddress: 'Test Clinic, Kampala',
  patientName: 'Jane Testperson',
  patientAge: 34,
  patientAddress: 'Plot 1, Test Road',
  signed: true,
  repeatsAllowed: 0,
  repeatIntervalDays: null,
  items: [
    {
      drug: 'Testamol',
      strength: '500 mg',
      form: 'tablet',
      dose: '1 tablet',
      frequency: '3 times a day',
      duration: '5 days',
      quantity: 15,
      repeats: 0,
    },
  ],
  checklist: {
    indelible: true,
    dated: true,
    signed: true,
    prescriber: true,
    patient: true,
    totals: true,
    notFullyDispensed: true,
    repeatsStated: true,
  },
  ...over,
});

const record = (h: TestHarness, over: Record<string, unknown> = {}, actor = PHARM) =>
  h.bus.dispatch(
    { type: 'prescription.recorded', payload: rx(over) as never },
    h.ctx({ actorUserId: actor }),
  );

const draft = (over: Partial<PrescriptionDraft> = {}): PrescriptionDraft => ({
  rxDate: '2026-11-27',
  signed: true,
  indelible: true,
  prescriberName: 'Dr Test Prescriber',
  prescriberQualification: 'MBChB',
  prescriberAddress: 'Test Clinic',
  patientName: 'Jane Testperson',
  patientAddress: 'Plot 1',
  items: [{ drug: 'Testamol', dose: '1 tablet', quantity: 15 }],
  repeatsAllowed: 0,
  repeatIntervalDays: null,
  notAlreadySupplied: true,
  timesDispensed: 0,
  ...over,
});

describe('the s.20 checklist', () => {
  const status = (d: PrescriptionDraft) =>
    Object.fromEntries(checkPrescription(d, '2026-12-04').map((r) => [r.id, r.ok]));

  it('passes a complete prescription on every line', () => {
    expect(Object.values(status(draft())).every(Boolean)).toBe(true);
    expect(checkPrescription(draft(), '2026-12-04')).toHaveLength(8);
  });

  it.each([
    ['dated', { rxDate: null }],
    ['dated', { rxDate: '2027-01-01' }],
    ['signed', { signed: false }],
    ['indelible', { indelible: false }],
    ['prescriber', { prescriberQualification: ' ' }],
    ['prescriber', { prescriberAddress: '' }],
    ['patient', { patientAddress: '' }],
    ['patient', { patientName: '' }],
    ['totals', { items: [] }],
    ['totals', { items: [{ drug: 'X', dose: '', quantity: 5 }] }],
    ['totals', { items: [{ drug: 'X', dose: '1', quantity: null }] }],
    ['totals', { items: [{ drug: 'X', dose: '1', quantity: 0 }] }],
    ['not_fully_dispensed', { timesDispensed: 1 }],
    ['not_fully_dispensed', { notAlreadySupplied: false }],
    ['repeats', { repeatsAllowed: 2, repeatIntervalDays: null }],
  ] as const)('fails %s for %j', (id, over) => {
    expect(status(draft(over as Partial<PrescriptionDraft>))[id]).toBe(false);
  });

  it('allows repeats when the interval is stated, and counts them against "fully dispensed"', () => {
    expect(status(draft({ repeatsAllowed: 2, repeatIntervalDays: 30 }))['repeats']).toBe(true);
    expect(status(draft({ repeatsAllowed: 1, timesDispensed: 1 }))['not_fully_dispensed']).toBe(
      true,
    );
    expect(status(draft({ repeatsAllowed: 1, timesDispensed: 2 }))['not_fully_dispensed']).toBe(
      false,
    );
  });

  it('retains for five years, and a leap day becomes 28 February', () => {
    expect(retainUntil('2026-12-04')).toBe('2031-12-04');
    expect(retainUntil('2028-02-29')).toBe('2033-02-28');
  });
});

describe('recording a prescription', () => {
  it('stores the structured prescription and its items, linked to the patient, with a retention date', async () => {
    const h = await staffed();
    await record(h);
    const row = await h.db.selectFrom('prescriptions').selectAll().executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      patient_id: 'pat-1',
      recorded_by: PHARM,
      source: 'manual',
      prescriber_name: 'Dr Test Prescriber',
      patient_address: 'Plot 1, Test Road',
      signed: 1,
      times_dispensed: 0,
      status: 'active',
      retain_until: retainUntil(NOW.slice(0, 10)),
    });
    const items = await h.db.selectFrom('prescription_items').selectAll().execute();
    expect(items.map((i) => [i.line_no, i.drug, i.quantity, i.dose])).toEqual([
      [1, 'Testamol', 15, '1 tablet'],
    ]);
    h.close();
  });

  it('needs patients.edit: a cashier cannot record one, a pharmacist can', async () => {
    const h = await staffed();
    await expect(record(h, {}, CASH)).rejects.toBeInstanceOf(PermissionDeniedError);
    await record(h);
    h.close();
  });

  it('a prescription read online needs the patient’s cloud-reading consent in the command layer', async () => {
    const h = await staffed();
    await expect(record(h, { source: 'cloud' })).rejects.toMatchObject({
      code: 'cloud_consent_required',
    });
    await expect(record(h, { source: 'cloud', patientId: null })).rejects.toBeInstanceOf(
      PatientStateError,
    );
    await h.bus.dispatch(
      {
        type: 'patient.consent_recorded',
        payload: {
          patientId: 'pat-1',
          kind: 'cloud_reading',
          granted: true,
          how: 'verbal',
          recordedAt: NOW,
        },
      },
      h.ctx({ actorUserId: PHARM }),
    );
    await record(h, { source: 'cloud' });
    // Withdrawn again: the next online-read one is refused; a manual one is fine.
    await h.bus.dispatch(
      {
        type: 'patient.consent_recorded',
        payload: {
          patientId: 'pat-1',
          kind: 'cloud_reading',
          granted: false,
          how: 'verbal',
          recordedAt: NOW,
        },
      },
      h.ctx({ actorUserId: PHARM }),
    );
    await expect(record(h, { source: 'cloud', prescriptionId: 'rx-0002' })).rejects.toMatchObject({
      code: 'cloud_consent_required',
    });
    await record(h, { source: 'manual', prescriptionId: 'rx-0003' });
    h.close();
  });

  it('can be recorded with no patient (manual), and refuses an erased or unknown patient', async () => {
    const h = await staffed();
    await record(h, { prescriptionId: 'rx-nopat', patientId: null });
    await expect(
      record(h, { prescriptionId: 'rx-x', patientId: 'pat-nobody' }),
    ).rejects.toMatchObject({
      code: 'unknown_patient',
    });
    h.close();
  });

  it('the photo is stored once, by its hash, and an op may only name a photo that is there', async () => {
    const h = await staffed();
    await expect(record(h, { imageSha256: 'a'.repeat(64) })).rejects.toMatchObject({
      code: 'image_missing',
    });
    await expect(storePrescriptionImage(h.db, CASH, JPEG_B64)).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    await expect(storePrescriptionImage(h.db, PHARM, 'not a jpeg')).rejects.toThrow(/usable JPEG/);
    const sha = await storePrescriptionImage(h.db, PHARM, JPEG_B64);
    expect(await storePrescriptionImage(h.db, PHARM, JPEG_B64)).toBe(sha);
    expect(await h.db.selectFrom('prescription_images').selectAll().execute()).toHaveLength(1);
    await record(h, { imageSha256: sha });
    expect(await loadPrescriptionImage(h.db, PHARM, sha)).toBe(JPEG_B64);
    await expect(loadPrescriptionImage(h.db, CASH, sha)).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    // The ledger holds the hash only, never the photo.
    const ops = (await h.db.selectFrom('ops').select('payload').execute())
      .map((o) => o.payload)
      .join('\n');
    expect(ops).toContain(sha);
    expect(ops).not.toContain(JPEG_B64);
    h.close();
  });

  it('counts supplies and refuses one past the last repeat', async () => {
    const h = await staffed();
    await record(h, { repeatsAllowed: 1, repeatIntervalDays: 30 });
    const supply = (actor = CASH) =>
      h.bus.dispatch(
        {
          type: 'prescription.dispensed',
          payload: { prescriptionId: 'rx-0001', saleId: null, at: NOW },
        },
        h.ctx({ actorUserId: actor }),
      );
    await supply();
    let row = await h.db.selectFrom('prescriptions').selectAll().executeTakeFirstOrThrow();
    expect([row.times_dispensed, row.status]).toEqual([1, 'active']);
    await supply();
    row = await h.db.selectFrom('prescriptions').selectAll().executeTakeFirstOrThrow();
    expect([row.times_dispensed, row.status]).toEqual([2, 'fully_dispensed']);
    await expect(supply()).rejects.toMatchObject({ code: 'fully_dispensed' });
    await expect(
      h.bus.dispatch(
        { type: 'prescription.dispensed', payload: { prescriptionId: 'rx-none', at: NOW } },
        h.ctx({ actorUserId: CASH }),
      ),
    ).rejects.toMatchObject({ code: 'unknown_prescription' });
    h.close();
  });

  it('rebuilds to the same rows, keeps the photo, and the chain verifies', async () => {
    const h = await staffed();
    const sha = await storePrescriptionImage(h.db, PHARM, JPEG_B64);
    await record(h, { imageSha256: sha });
    await h.bus.dispatch(
      { type: 'prescription.dispensed', payload: { prescriptionId: 'rx-0001', at: NOW } },
      h.ctx({ actorUserId: CASH }),
    );
    const snap = async () => ({
      rx: await h.db.selectFrom('prescriptions').selectAll().execute(),
      items: await h.db.selectFrom('prescription_items').selectAll().orderBy('id').execute(),
    });
    const before = await snap();
    await rebuildProjections(h.db);
    expect(await snap()).toEqual(before);
    expect(await h.db.selectFrom('prescription_images').selectAll().execute()).toHaveLength(1);
    expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    h.close();
  });
});

describe('prescriptions and privacy', () => {
  it('opening a patient’s prescriptions is recorded and needs patients.view', async () => {
    const h = await staffed();
    await record(h);
    await expect(
      openPatientPrescriptions(h.bus, h.db, h.ctx({ actorUserId: CASH }), 'pat-1'),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    const list = await openPatientPrescriptions(
      h.bus,
      h.db,
      h.ctx({ actorUserId: PHARM }),
      'pat-1',
    );
    expect(list).toHaveLength(1);
    expect(list[0]?.items[0]?.drug).toBe('Testamol');
    expect(
      (
        await h.db
          .selectFrom('ops')
          .select('payload')
          .where('type', '=', 'patient.accessed')
          .execute()
      ).map((o) => (JSON.parse(o.payload) as { scope: string }).scope),
    ).toEqual(['prescriptions']);
    expect((await loadPrescription(h.db, PHARM, 'rx-0001'))?.prescriberName).toBe(
      'Dr Test Prescriber',
    );
    h.close();
  });

  it('the audit trail names no person and no medicine', async () => {
    const h = await staffed();
    await record(h);
    await h.bus.dispatch(
      { type: 'prescription.dispensed', payload: { prescriptionId: 'rx-0001', at: NOW } },
      h.ctx({ actorUserId: CASH }),
    );
    const text = (await listAuditEntries(h.db, { categories: ['patients'] })).entries
      .map((e) => e.summary)
      .join('\n');
    expect(text).toContain('Recorded prescription RX-');
    expect(text).toContain('Supplied against prescription RX-');
    for (const secret of ['Jane', 'Testamol', 'Prescriber', 'Test Road'])
      expect(text).not.toContain(secret);
    h.close();
  });

  it('an erased patient’s prescription records are kept, with the retention date', async () => {
    const h = await staffed();
    await record(h);
    await h.bus.dispatch(
      {
        type: 'patient.erased',
        payload: { patientId: 'pat-1', erasedAt: NOW, basis: 'patient_request', scrubbedOps: {} },
      },
      h.ctx({ actorUserId: OWNER }),
    );
    const kept = await h.db.selectFrom('prescriptions').selectAll().executeTakeFirstOrThrow();
    expect(kept.patient_name).toBe('Jane Testperson'); // as written: the Prescription Book entry the law requires
    expect(await retainedPrescriptionNotice(h.db, PHARM, 'pat-1')).toEqual({
      count: 1,
      until: retainUntil(NOW.slice(0, 10)),
    });
    expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    // A new prescription cannot be linked to the erased person.
    await expect(record(h, { prescriptionId: 'rx-late' })).rejects.toMatchObject({
      code: 'erased',
    });
    h.close();
  });

  it('is in the data export (without the photos) behind data.export', async () => {
    const h = await staffed();
    const sha = await storePrescriptionImage(h.db, PHARM, JPEG_B64);
    await record(h, { imageSha256: sha });
    const out = await buildDataExport(h.db, {
      deviceId: 'dev-t-1',
      nowMs: TEST_NOW,
      actorUserId: OWNER,
    });
    const parsed = JSON.parse(out.json) as { tables: Record<string, unknown[]> };
    expect(parsed.tables['prescriptions']).toHaveLength(1);
    expect(parsed.tables['prescription_items']).toHaveLength(1);
    expect(parsed.tables['prescription_images']).toBeUndefined();
    h.close();
  });

  it('the per-patient record file includes the patient’s prescriptions (not the photo)', async () => {
    const h = await staffed();
    const sha = await storePrescriptionImage(h.db, PHARM, JPEG_B64);
    await record(h, { imageSha256: sha });
    const out = await exportPatientRecord(h.bus, h.db, h.ctx({ actorUserId: PHARM }), 'pat-1');
    expect(out?.prescriptions).toHaveLength(1);
    expect(out?.prescriptions[0]?.items[0]?.drug).toBe('Testamol');
    expect(JSON.stringify(out)).not.toContain(JPEG_B64);
    h.close();
  });
});

describe('review fixes (PR 87)', () => {
  const payload = (over: Record<string, unknown> = {}) => {
    const { imageSha256: _ignored, ...rest } = rx(over) as Record<string, unknown>;
    void _ignored;
    return rest as never;
  };

  it('the photo is stored in the same transaction as the record: a refused record leaves no photo', async () => {
    const h = await staffed();
    // Refused: an online read with no consent. The photo must not be left behind.
    await expect(
      recordPrescription(
        h.bus,
        h.ctx({ actorUserId: PHARM }),
        payload({ source: 'cloud' }),
        JPEG_B64,
      ),
    ).rejects.toMatchObject({ code: 'cloud_consent_required' });
    expect(await h.db.selectFrom('prescription_images').selectAll().execute()).toEqual([]);
    // A cashier is refused before anything is written.
    await expect(
      recordPrescription(h.bus, h.ctx({ actorUserId: CASH }), payload(), JPEG_B64),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await h.db.selectFrom('prescription_images').selectAll().execute()).toEqual([]);
    // Accepted: both land together.
    const sha = await recordPrescription(h.bus, h.ctx({ actorUserId: PHARM }), payload(), JPEG_B64);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect(await h.db.selectFrom('prescription_images').select('sha256').execute()).toHaveLength(1);
    expect(
      (await h.db.selectFrom('prescriptions').select('image_sha256').executeTakeFirstOrThrow())
        .image_sha256,
    ).toBe(sha);
    h.close();
  });

  it('sweeps photos no prescription refers to, and keeps the referenced one', async () => {
    const h = await staffed();
    await recordPrescription(h.bus, h.ctx({ actorUserId: PHARM }), payload(), JPEG_B64);
    await storePrescriptionImage(h.db, PHARM, JPEG_B64.replace('AAMCAgMC', 'AAMCAgMD')); // an orphan
    expect(await h.db.selectFrom('prescription_images').selectAll().execute()).toHaveLength(2);
    // A young orphan is a crash in progress: kept for the grace period.
    expect(await sweepOrphanPrescriptionImages(h.db)).toBe(0);
    const later = Date.now() + ORPHAN_IMAGE_GRACE_MS + 60_000;
    expect(await sweepOrphanPrescriptionImages(h.db, later)).toBe(1);
    expect(await h.db.selectFrom('prescription_images').selectAll().execute()).toHaveLength(1);
    h.close();
  });

  it('never sweeps on a doubtful read: an incomplete projection, or a photo an op still names', async () => {
    const h = await staffed();
    await recordPrescription(h.bus, h.ctx({ actorUserId: PHARM }), payload(), JPEG_B64);
    const later = Date.now() + ORPHAN_IMAGE_GRACE_MS + 60_000;
    // The projection lost the prescription (a failed rebuild) while the ledger still has the op.
    await h.db.deleteFrom('prescription_items').execute();
    await h.db.deleteFrom('prescriptions').execute();
    expect(await sweepOrphanPrescriptionImages(h.db, later)).toBe(0);
    expect(await h.db.selectFrom('prescription_images').selectAll().execute()).toHaveLength(1);
    // A rebuild brings it back; if the row exists but lost its photo link, the op still names it.
    await rebuildProjections(h.db);
    await h.db.updateTable('prescriptions').set({ image_sha256: null }).execute();
    expect(await sweepOrphanPrescriptionImages(h.db, later)).toBe(0);
    expect(await h.db.selectFrom('prescription_images').selectAll().execute()).toHaveLength(1);
    h.close();
  });

  it('the stored photo can be viewed by a pharmacist, and the view is recorded', async () => {
    const h = await staffed();
    await recordPrescription(h.bus, h.ctx({ actorUserId: PHARM }), payload(), JPEG_B64);
    await expect(
      viewPrescriptionImage(h.bus, h.db, h.ctx({ actorUserId: CASH }), 'rx-0001'),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(
      await h.db.selectFrom('ops').select('id').where('type', '=', 'patient.accessed').execute(),
    ).toHaveLength(0);
    expect(await viewPrescriptionImage(h.bus, h.db, h.ctx({ actorUserId: PHARM }), 'rx-0001')).toBe(
      JPEG_B64,
    );
    const scopes = (
      await h.db
        .selectFrom('ops')
        .select('payload')
        .where('type', '=', 'patient.accessed')
        .execute()
    ).map((o) => (JSON.parse(o.payload) as { scope: string }).scope);
    expect(scopes).toEqual(['prescriptions']);
    h.close();
  });

  it('records which product the person confirmed for a line (never set on its own)', async () => {
    const h = await staffed();
    await record(h);
    expect(
      (await h.db.selectFrom('prescription_items').select('product_id').executeTakeFirstOrThrow())
        .product_id,
    ).toBeNull();
    await h.bus.dispatch(
      {
        type: 'prescription.items_matched',
        payload: { prescriptionId: 'rx-0001', matches: [{ lineNo: 1, productId: 'p-1' }] },
      },
      h.ctx({ actorUserId: CASH }),
    );
    expect(
      (await h.db.selectFrom('prescription_items').select('product_id').executeTakeFirstOrThrow())
        .product_id,
    ).toBe('p-1');
    await expect(
      h.bus.dispatch(
        {
          type: 'prescription.items_matched',
          payload: { prescriptionId: 'rx-0001', matches: [{ lineNo: 1, productId: 'p-nope' }] },
        },
        h.ctx({ actorUserId: CASH }),
      ),
    ).rejects.toBeInstanceOf(PatientStateError);
    await rebuildProjections(h.db);
    expect(
      (await h.db.selectFrom('prescription_items').select('product_id').executeTakeFirstOrThrow())
        .product_id,
    ).toBe('p-1');
    h.close();
  });

  it('warns about a prescription that looks like one already kept: same date and prescriber, or the same medicines', async () => {
    const h = await staffed();
    await record(h);
    const probe = (over: object = {}) =>
      findSimilarPrescriptions(h.db, PHARM, {
        patientId: 'pat-1',
        rxDate: '2026-11-27',
        prescriberName: ' dr TEST prescriber ',
        drugs: ['Testamol'],
        ...over,
      });
    const hit = await probe();
    expect(hit).toHaveLength(1);
    expect(hit[0]?.reasons).toEqual(['same date and prescriber', 'same medicines']);
    expect((await probe({ rxDate: '2026-01-01', drugs: ['Other'] })).length).toBe(0);
    expect((await probe({ rxDate: '2026-01-01', prescriberName: 'Dr Else' }))[0]?.reasons).toEqual([
      'same medicines',
    ]);
    expect((await probe({ patientId: 'pat-2' })).length).toBe(0);
    // A spelling variant still finds it; a different medicine does not.
    expect(
      (await probe({ rxDate: '2026-01-01', prescriberName: 'x', drugs: ['Testamoll'] }))[0]
        ?.reasons,
    ).toEqual(['same medicines']);
    expect(
      (await probe({ rxDate: '2026-01-01', prescriberName: 'x', drugs: ['Testamex'] })).length,
    ).toBe(0);
    await expect(
      findSimilarPrescriptions(h.db, CASH, {
        patientId: 'pat-1',
        rxDate: null,
        prescriberName: '',
        drugs: [],
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    h.close();
  });

  it('a cloud-sourced record is refused with the cloud_consent_required code once consent was withdrawn (the screen relies on that code), and manual entry is not', async () => {
    const h = await staffed();
    const consent = (granted: boolean) =>
      h.bus.dispatch(
        {
          type: 'patient.consent_recorded',
          payload: {
            patientId: 'pat-1',
            kind: 'cloud_reading',
            granted,
            how: 'verbal',
            recordedAt: NOW,
          },
        },
        h.ctx({ actorUserId: PHARM }),
      );
    await consent(true);
    await consent(false); // withdrawn after a read, before Confirm
    await expect(
      recordPrescription(
        h.bus,
        h.ctx({ actorUserId: PHARM }),
        payload({ source: 'cloud' }),
        JPEG_B64,
      ),
    ).rejects.toMatchObject({ code: 'cloud_consent_required' });
    // Nothing was kept, not even the photo.
    expect(await h.db.selectFrom('prescription_images').selectAll().execute()).toEqual([]);
    expect(await h.db.selectFrom('prescriptions').selectAll().execute()).toEqual([]);
    // "Keep as manual entry": the same prescription typed by hand is accepted.
    await recordPrescription(
      h.bus,
      h.ctx({ actorUserId: PHARM }),
      payload({ source: 'manual' }),
      JPEG_B64,
    );
    expect(
      (await h.db.selectFrom('prescriptions').select('source').executeTakeFirstOrThrow()).source,
    ).toBe('manual');
    h.close();
  });

  it('reads the cloud-reading consent from the ledger every time, and an erased patient has none', async () => {
    const h = await staffed();
    expect(await readCloudReadingConsent(h.db, PHARM, 'pat-1')).toBe(false);
    const give = (granted: boolean) =>
      h.bus.dispatch(
        {
          type: 'patient.consent_recorded',
          payload: {
            patientId: 'pat-1',
            kind: 'cloud_reading',
            granted,
            how: 'verbal',
            recordedAt: NOW,
          },
        },
        h.ctx({ actorUserId: PHARM }),
      );
    await give(true);
    expect(await readCloudReadingConsent(h.db, CASH, 'pat-1')).toBe(true);
    await give(false);
    expect(await readCloudReadingConsent(h.db, CASH, 'pat-1')).toBe(false);
    await give(true);
    await h.bus.dispatch(
      {
        type: 'patient.erased',
        payload: { patientId: 'pat-1', erasedAt: NOW, basis: 'other', scrubbedOps: {} },
      },
      h.ctx({ actorUserId: OWNER }),
    );
    expect(await readCloudReadingConsent(h.db, PHARM, 'pat-1')).toBe(false);
    expect(await readCloudReadingConsent(h.db, PHARM, 'pat-unknown')).toBe(false);
    h.close();
  });
});

describe('drug names that are the same medicine written differently', () => {
  it('matches real misspellings and punctuation', () => {
    for (const [a, b] of [
      ['Amoxicillin', 'Amoxicilin'],
      ['Paracetamol', 'Paracetamole'],
      ['Paracetamol', 'paracetamol '],
      ['Metformin', 'Metformine'],
      ['Nevirapine', 'Nevirapin'],
      ['Cetirizine', 'Cetirizin'],
      ['Co-Artem', 'co artem'],
    ] as const) {
      expect(sameDrugName(a, b), `${a} / ${b}`).toBe(true);
    }
  });

  it('never merges different medicines, even close ones', () => {
    for (const [a, b] of [
      ['Amoxicillin', 'Ampicillin'],
      ['Prednisone', 'Prednisolone'],
      ['Nifedipine', 'Nimodipine'],
      ['Cloxacillin', 'Dicloxacillin'],
      ['Omeprazole', 'Esomeprazole'],
      ['Amlodipine', 'Amiloride'],
      ['Metformin', 'Metronidazole'],
      ['Lisinopril', 'Losartan'],
      ['Hydralazine', 'Hydroxyzine'],
      ['Zinc', 'Zine'],
      ['Vitamin B1', 'Vitamin B2'],
      ['', 'Zinc'],
    ] as const) {
      expect(sameDrugName(a, b), `${a} / ${b}`).toBe(false);
    }
  });
});
