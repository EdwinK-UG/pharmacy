import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import { listAuditEntries } from './audit.js';
import { PermissionDeniedError } from './authorization.js';
import { buildDataExport } from './data-export.js';
import { PatientStateError } from './patient-guards.js';
import {
  findPatientsByPhone,
  loadPatientContacts,
  loadPatientRow,
  openPatientDetails,
  openPatientHistory,
  searchPatients,
  suggestAllergyClasses,
} from './patient-queries.js';
import {
  ageYears,
  approximateDobFromAge,
  buildSmsUrl,
  buildWhatsAppUrl,
  CONTACT_TEMPLATES,
  ERASED_NAME,
  firstName,
  healthFieldsIn,
  matchesPatientScrub,
  normaliseSearchName,
  patientRef,
  renderContactMessage,
  scrubbedUpsertPayload,
} from './patients.js';
import {
  formatUgandaPhone,
  isValidE164Uganda,
  parseUgandaPhone,
  phoneDigits,
  phoneSearchDigits,
} from './phone.js';
import { canonicalJson } from './canonical.js';
import { computeOpHash, GENESIS_HASH, sha256Hex } from './hash-chain.js';
import { formatHlc } from './hlc.js';
import {
  checkpointAfterErasure,
  countOwedErasures,
  exportPatientRecord,
  finishPendingErasures,
  readPatientScrubWitnesses,
} from './patient-maintenance.js';
import type { CommandBus } from './command-bus.js';
import { rebuildProjections, rowToOp, verifyLedgerIntegrity } from './projections.js';
import { generateUlid } from './ulid.js';
import { DEFAULT_ROLE_PERMISSIONS, requiredPermissions, roleDecision } from './permissions.js';
import { SYSTEM_PRINCIPAL_ID, type Role } from './permissions.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const OWNER = 'usr-owner';
const PHARM = 'usr-pharm';
const CASH = 'usr-cash';
const NOW = new Date(TEST_NOW).toISOString();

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
  // Catalogue and stock are set up before the first user exists (after that every actor must sign in).
  await addProduct(h, 'p-1', { brandName: 'Testamol', therapeuticClass: 'Antibiotics' });
  await addProduct(h, 'p-2', { brandName: 'Testofen', therapeuticClass: 'Analgesics' });
  await receiveBatch(h, {
    batchId: 'b-1',
    productId: 'p-1',
    expiryDate: '2028-12-31',
    qtyBase: 100,
  });
  await addUser(h, OWNER, 'owner', 'bootstrap');
  await addUser(h, PHARM, 'pharmacist', OWNER);
  await addUser(h, CASH, 'cashier', OWNER);
  await openTestShift(h, 'shift-t', 0, CASH);
  return h;
}

async function addPatient(
  h: TestHarness,
  id: string,
  fields: { name: string; phone?: string },
  actor = CASH,
): Promise<void> {
  await h.bus.dispatch(
    {
      type: 'patient.upserted',
      payload: { patientId: id, createdAt: NOW, fields: { ...fields } },
    },
    h.ctx({ actorUserId: actor }),
  );
}

async function consent(
  h: TestHarness,
  id: string,
  kind: 'records' | 'contact' | 'cloud_reading',
  granted = true,
  actor = PHARM,
): Promise<void> {
  await h.bus.dispatch(
    {
      type: 'patient.consent_recorded',
      payload: { patientId: id, kind, granted, how: 'verbal', recordedAt: NOW },
    },
    h.ctx({ actorUserId: actor }),
  );
}

describe('Uganda phone numbers', () => {
  it.each([
    ['0772 123 456', '+256772123456'],
    ['0772123456', '+256772123456'],
    ['772123456', '+256772123456'],
    ['+256 772 123456', '+256772123456'],
    ['256772123456', '+256772123456'],
    ['00256772123456', '+256772123456'],
    ['(0701) 234-567', '+256701234567'],
  ])('%s becomes %s', (typed, e164) => {
    const r = parseUgandaPhone(typed);
    expect(r).toEqual({ ok: true, e164, kind: 'mobile' });
  });

  it('accepts a Kampala landline and marks it as one', () => {
    expect(parseUgandaPhone('0414 123 456')).toEqual({
      ok: true,
      e164: '+256414123456',
      kind: 'landline',
    });
  });

  it.each([
    ['', 'Enter a phone number.'],
    ['07721', 'A Uganda number has 10 digits'],
    ['+254 712 345 678', 'Only Uganda numbers'],
    ['0272123456', 'does not look like'],
    ['07721234ab', 'digits only'],
    ['0772 123 4567', 'A Uganda number has 10 digits'],
  ])('refuses %j with a helpful reason', (typed, reason) => {
    const r = parseUgandaPhone(typed);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(reason);
  });

  it('formats for display and for links', () => {
    expect(formatUgandaPhone('+256772123456')).toBe('0772 123 456');
    expect(formatUgandaPhone('not a number')).toBe('not a number');
    expect(phoneDigits('+256772123456')).toBe('256772123456');
    expect(isValidE164Uganda('+256772123456')).toBe(true);
    expect(isValidE164Uganda('0772123456')).toBe(false);
    expect(isValidE164Uganda('+256272123456')).toBe(false);
    expect(phoneSearchDigits('0772 12')).toBe('77212');
    expect(phoneSearchDigits('+256 772')).toBe('772');
  });
});

describe('patient helpers', () => {
  it('prints a short reference with no name or phone', () => {
    expect(patientRef('pat-01JABCDEFGHJKMNPQRSTVWXYZ0')).toMatch(/^P-[0-9A-Z]{5}$/);
  });

  it('works out an age and an approximate date of birth', () => {
    expect(ageYears('1990-06-15', '2026-06-14')).toBe(35);
    expect(ageYears('1990-06-15', '2026-06-15')).toBe(36);
    expect(ageYears('2030-01-01', '2026-01-01')).toBeNull();
    expect(ageYears('garbage', '2026-01-01')).toBeNull();
    expect(approximateDobFromAge(30, '2026-12-04')).toBe('1996-07-01');
    expect(approximateDobFromAge(200, '2026-12-04')).toBeNull();
  });

  it('knows which fields are health data', () => {
    expect(healthFieldsIn({ name: 'A', phone: null, allergiesText: 'x', notes: null })).toEqual([
      'allergiesText',
      'notes',
    ]);
    expect(healthFieldsIn({ name: 'A', address: 'B', dateOfBirth: '2000-01-01' })).toEqual([]);
  });

  it('normalises names for search', () => {
    expect(normaliseSearchName('  Zoë   NAKATO ')).toBe('zoe nakato');
  });
});

describe('contact templates (privacy on shared phones)', () => {
  it('names no medicine, condition or diagnosis in any stock message', () => {
    const banned =
      /\b(malaria|hiv|arv|tb|diabet|hypertens|asthma|cancer|antibiotic|insulin|tablet|capsule|syrup|injection|mg|coartem|amoxicillin|paracetamol|medicine|drug|diagnos)/i;
    for (const t of CONTACT_TEMPLATES) {
      expect(renderContactMessage(t, 'Jane Doe', 'Test Pharmacy')).not.toMatch(banned);
    }
  });

  it('uses the first name and the shop name, and leaves the general message open to editing', () => {
    const tpl = (id: string) =>
      CONTACT_TEMPLATES.find((t) => t.id === id) as (typeof CONTACT_TEMPLATES)[number];
    const [refill, ready, general] = [tpl('refill_due'), tpl('rx_ready'), tpl('general')];
    expect(renderContactMessage(refill, 'Jane Doe', 'Test Pharmacy')).toBe(
      'Hello Jane, this is Test Pharmacy. It may be time for your refill. Please call or visit us when convenient.',
    );
    expect(renderContactMessage(ready, 'Jane Doe', 'Test Pharmacy')).toContain(
      'ready for collection',
    );
    expect(renderContactMessage(general, 'Jane Doe', '').endsWith('your pharmacy. ')).toBe(true);
    expect(firstName('   ')).toBe('there');
  });

  it('builds a wa.me link and an sms link with the text encoded', () => {
    expect(buildWhatsAppUrl('+256772123456', 'Hi Jane & co?')).toBe(
      'https://wa.me/256772123456?text=Hi%20Jane%20%26%20co%3F',
    );
    expect(buildSmsUrl('+256772123456', 'Hi Jane')).toBe('sms:+256772123456?body=Hi%20Jane');
  });
});

describe('who may do what', () => {
  it('gives the owner and pharmacist the records, and the counter name and phone only', () => {
    const role = DEFAULT_ROLE_PERMISSIONS;
    for (const r of ['owner', 'pharmacist'] as const) {
      expect(roleDecision(role, r, 'patients.view')).toBe('allow');
      expect(roleDecision(role, r, 'patients.edit')).toBe('allow');
    }
    expect(roleDecision(role, 'owner', 'patients.erase')).toBe('allow');
    expect(roleDecision(role, 'pharmacist', 'patients.erase')).toBe('needs_approval');
    for (const r of ['cashier', 'dispenser'] as const) {
      expect(roleDecision(role, r, 'patients.lookup')).toBe('allow');
      expect(roleDecision(role, r, 'patients.view')).toBe('deny');
      expect(roleDecision(role, r, 'patients.edit')).toBe('deny');
    }
    for (const r of ['stock_clerk', 'sales_rep', 'credit_controller'] as const) {
      expect(roleDecision(role, r, 'patients.lookup')).toBe('deny');
    }
  });

  it('lookup only creates: any change to an existing patient, even name or phone, needs patients.edit', () => {
    const need = (fields: object, createdAt?: string) =>
      requiredPermissions('patient.upserted', {
        patientId: 'p',
        ...(createdAt ? { createdAt } : {}),
        fields,
      }).map((r) => r.permission);
    expect(need({ name: 'A', phone: '+256772123456' }, NOW)).toEqual(['patients.lookup']);
    expect(need({ name: 'A', phone: '+256772123456' })).toEqual(['patients.edit']); // a change
    expect(need({ phone: '+256772123456' })).toEqual(['patients.edit']);
    expect(need({ name: 'A', address: 'x' }, NOW)).toEqual(['patients.edit']);
    expect(need({ active: false })).toEqual(['patients.edit']);
    expect(need({ notes: 'x' })).toEqual(['patients.edit']);
  });
});

describe('patients in the ledger', () => {
  it('lets a cashier add a patient by name and phone, and nothing more', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    const row = await h.db
      .selectFrom('patients')
      .selectAll()
      .where('id', '=', 'pat-1')
      .executeTakeFirstOrThrow();
    expect(row.name).toBe('Jane Test');
    expect(row.phone).toBe('+256772123456');
    expect(row.phone_search).toBe('772123456');
    expect(row.consent_records).toBe(0);

    await expect(
      h.bus.dispatch(
        {
          type: 'patient.upserted',
          payload: { patientId: 'pat-1', fields: { dateOfBirth: '1990-01-01' } },
        },
        h.ctx({ actorUserId: CASH }),
      ),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    h.close();
  });

  it('refuses a phone that is not a Uganda number in +256 form', async () => {
    const h = await staffed();
    await expect(
      addPatient(h, 'pat-1', { name: 'Jane Test', phone: '0772123456' }),
    ).rejects.toThrow(/Uganda number/);
    h.close();
  });

  it('needs a name to create a patient', async () => {
    const h = await staffed();
    await expect(
      h.bus.dispatch(
        {
          type: 'patient.upserted',
          payload: { patientId: 'pat-x', fields: { address: 'Kampala' } },
        },
        h.ctx({ actorUserId: PHARM }),
      ),
    ).rejects.toMatchObject({ code: 'name_required' });
    h.close();
  });

  it('saves health details only after the consent to keep records, and always lets them be cleared', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test' });
    const health = (fields: object) =>
      h.bus.dispatch(
        { type: 'patient.upserted', payload: { patientId: 'pat-1', fields } },
        h.ctx({ actorUserId: PHARM }),
      );
    await expect(health({ allergiesText: 'penicillin' })).rejects.toBeInstanceOf(PatientStateError);
    await expect(health({ allergiesText: 'penicillin' })).rejects.toMatchObject({
      code: 'consent_required',
    });
    // Other personal fields are not health data and need no consent.
    await health({ address: 'Plot 1, Test Road', sex: 'female', dateOfBirth: '1990-01-01' });

    await consent(h, 'pat-1', 'records');
    await health({
      allergiesText: 'penicillin',
      allergyClasses: ['Antibiotics'],
      chronicConditions: 'asthma',
      notes: 'prefers evening pickup',
    });
    let row = await h.db.selectFrom('patients').selectAll().executeTakeFirstOrThrow();
    expect(row.allergies_text).toBe('penicillin');
    expect(JSON.parse(row.allergy_classes)).toEqual(['Antibiotics']);
    expect(row.consent_records_by).toBe(PHARM);
    expect(row.consent_records_at).toBe(NOW);

    // Withdrawing blocks new health data but lets the old data be removed.
    await consent(h, 'pat-1', 'records', false);
    await expect(health({ notes: 'new note' })).rejects.toMatchObject({ code: 'consent_required' });
    await health({ allergiesText: null, allergyClasses: [], chronicConditions: null, notes: null });
    row = await h.db.selectFrom('patients').selectAll().executeTakeFirstOrThrow();
    expect(row.allergies_text).toBeNull();
    expect(row.consent_records).toBe(0);
    h.close();
  });

  it('keeps the three consents separate, each with who and when', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await consent(h, 'pat-1', 'contact', true, OWNER);
    let row = await h.db.selectFrom('patients').selectAll().executeTakeFirstOrThrow();
    expect([row.consent_records, row.consent_contact, row.consent_cloud_reading]).toEqual([
      0, 1, 0,
    ]);
    expect(row.consent_contact_by).toBe(OWNER);
    await consent(h, 'pat-1', 'cloud_reading');
    row = await h.db.selectFrom('patients').selectAll().executeTakeFirstOrThrow();
    expect([row.consent_records, row.consent_contact, row.consent_cloud_reading]).toEqual([
      0, 1, 1,
    ]);
    expect(row.consent_cloud_reading_by).toBe(PHARM);
    await expect(consent(h, 'pat-1', 'records', true, CASH)).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    h.close();
  });

  it('records a contact only with the contact consent and a number, and never stores the message', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await addPatient(h, 'pat-2', { name: 'No Phone' });
    const contact = (id: string) =>
      h.bus.dispatch(
        {
          type: 'patient.contacted',
          payload: { patientId: id, channel: 'whatsapp', templateId: 'refill_due', at: NOW },
        },
        h.ctx({ actorUserId: CASH }),
      );
    await expect(contact('pat-1')).rejects.toMatchObject({ code: 'contact_consent_required' });
    await consent(h, 'pat-1', 'contact');
    await consent(h, 'pat-2', 'contact');
    await expect(contact('pat-2')).rejects.toMatchObject({ code: 'no_phone' });
    const op = await contact('pat-1');
    expect(Object.keys(op.payload).sort()).toEqual(['at', 'channel', 'patientId', 'templateId']);
    const log = await loadPatientContacts(h.db, PHARM, 'pat-1');
    expect(log).toEqual([
      { channel: 'whatsapp', templateId: 'refill_due', byUserId: CASH, at: NOW },
    ]);
    const row = await h.db
      .selectFrom('patients')
      .select('last_contacted_at')
      .where('id', '=', 'pat-1')
      .executeTakeFirstOrThrow();
    expect(row.last_contacted_at).toBe(NOW);
    h.close();
  });
});

describe('reading patients', () => {
  async function seeded(): Promise<TestHarness> {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await addPatient(h, 'pat-2', { name: 'Mary Ann Sample', phone: '+256701234567' });
    await addPatient(h, 'pat-3', { name: 'Zoë Nakato', phone: '+256414123456' });
    await consent(h, 'pat-1', 'records');
    await h.bus.dispatch(
      {
        type: 'patient.upserted',
        payload: { patientId: 'pat-1', fields: { allergiesText: 'penicillin', notes: 'private' } },
      },
      h.ctx({ actorUserId: PHARM }),
    );
    return h;
  }

  it('finds by name start, any word start, and phone typed in any usual form', async () => {
    const h = await seeded();
    const names = async (q: string) => (await searchPatients(h.db, CASH, q)).map((r) => r.name);
    expect(await names('jan')).toEqual(['Jane Test']);
    expect(await names('ann')).toEqual(['Mary Ann Sample']);
    expect(await names('zoe')).toEqual(['Zoë Nakato']);
    expect(await names('0772 123')).toEqual(['Jane Test']);
    expect(await names('+256701')).toEqual(['Mary Ann Sample']);
    expect(await names('4567')).toEqual(['Mary Ann Sample']); // the end of a number
    expect(await names('4123456')).toEqual(['Zoë Nakato']);
    expect(await names('nobody')).toEqual([]);
    expect((await names('')).length).toBe(3);
    // LIKE wildcards in what is typed are plain characters.
    expect(await names('%')).toEqual([]);
    h.close();
  });

  it('gives a cashier name and phone only, never health columns', async () => {
    const h = await seeded();
    const rows = await searchPatients(h.db, CASH, 'jane');
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
      [
        'active',
        'consentCloudReading',
        'consentContact',
        'erased',
        'id',
        'lastContactedAt',
        'name',
        'phone',
      ].sort(),
    );
    expect(JSON.stringify(rows)).not.toContain('penicillin');
    const ctx = h.ctx({ actorUserId: CASH });
    await expect(openPatientDetails(h.bus, h.db, ctx, 'pat-1')).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    await expect(openPatientHistory(h.bus, h.db, ctx, 'pat-1')).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    await expect(loadPatientContacts(h.db, CASH, 'pat-1')).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    // A stock clerk cannot even look people up.
    await addUser(h, 'usr-clerk-x', 'stock_clerk', OWNER);
    await expect(searchPatients(h.db, 'usr-clerk-x', 'jane')).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    expect((await loadPatientRow(h.db, CASH, 'pat-1'))?.name).toBe('Jane Test');
    expect(await findPatientsByPhone(h.db, CASH, '+256772123456')).toHaveLength(1);
    h.close();
  });

  it('writes a patient.accessed op before showing health details or history, and the audit shows no values', async () => {
    const h = await seeded();
    const before = await h.db
      .selectFrom('ops')
      .select('id')
      .where('type', '=', 'patient.accessed')
      .execute();
    expect(before).toHaveLength(0);
    const details = await openPatientDetails(h.bus, h.db, h.ctx({ actorUserId: PHARM }), 'pat-1');
    expect(details?.allergiesText).toBe('penicillin');
    expect(details?.notes).toBe('private');
    await openPatientHistory(h.bus, h.db, h.ctx({ actorUserId: OWNER }), 'pat-1');
    const accessed = await h.db
      .selectFrom('ops')
      .select(['actor_user_id', 'payload'])
      .where('type', '=', 'patient.accessed')
      .orderBy('seq')
      .execute();
    expect(
      accessed.map((a) => [a.actor_user_id, (JSON.parse(a.payload) as { scope: string }).scope]),
    ).toEqual([
      [PHARM, 'health'],
      [OWNER, 'history'],
    ]);

    const page = await listAuditEntries(h.db, { categories: ['patients'] });
    const text = page.entries.map((e) => e.summary).join('\n');
    expect(text).toContain('Opened health details of patient');
    expect(text).toContain('Opened purchase history of patient');
    expect(text).toContain('health details changed: allergiesText, notes');
    for (const secret of ['Jane', 'penicillin', 'private', '772123456', 'Mary']) {
      expect(text).not.toContain(secret);
    }
    h.close();
  });

  it('shows no details at all when the access cannot be recorded (an erased patient)', async () => {
    const h = await seeded();
    await h.bus.dispatch(
      {
        type: 'patient.erased',
        payload: { patientId: 'pat-1', erasedAt: NOW, basis: 'patient_request', scrubbedOps: {} },
      },
      h.ctx({ actorUserId: OWNER }),
    );
    await expect(
      openPatientDetails(h.bus, h.db, h.ctx({ actorUserId: PHARM }), 'pat-1'),
    ).rejects.toMatchObject({ code: 'erased' });
    h.close();
  });

  it('suggests allergy tags from the classes already in the catalogue', async () => {
    const h = await seeded();
    expect(await suggestAllergyClasses(h.db)).toEqual(['Analgesics', 'Antibiotics']);
    h.close();
  });

  // The 50 ms product target is a timing gate. It is skipped in the parallel unit run (other suites
  // steal the CPU) and runs alone with `pnpm test:perf` (sets DAWA_PERF_CORE=1; CI runs the same
  // script in its own step, which FAILS if no perf test ran). Not related to DAWA_PERF (e2e).
  it.skipIf(process.env['DAWA_PERF_CORE'] !== '1')(
    'perf: searches 20,000 patients within the 50 ms budget (median of 7 runs)',
    async () => {
      const h = await seeded();
      const rows = Array.from({ length: 20_000 }, (_, i) => ({
        id: `pat-bulk-${String(i)}`,
        name: `Bulk Patient ${String(i)}`,
        name_search: `bulk patient ${String(i)}`,
        phone: `+2567${String(10_000_000 + i)}`,
        phone_search: `7${String(10_000_000 + i)}`,
        sex: null,
        date_of_birth: null,
        dob_approximate: 0,
        address: null,
        allergies_text: null,
        allergy_classes: '[]',
        chronic_conditions: null,
        notes: null,
        consent_records: 0,
        consent_records_at: null,
        consent_records_by: null,
        consent_contact: 0,
        consent_contact_at: null,
        consent_contact_by: null,
        consent_cloud_reading: 0,
        consent_cloud_reading_at: null,
        consent_cloud_reading_by: null,
        active: 1,
        erased_at: null,
        created_by: null,
        created_at: NOW,
        last_contacted_at: null,
      }));
      for (let i = 0; i < rows.length; i += 500) {
        await h.db
          .insertInto('patients')
          .values(rows.slice(i, i + 500))
          .execute();
      }
      const queries = ['bulk patient 19', 'patient 1999', '0771 000', 'jane'];
      // Warm-up (statement cache, page cache), then 7 rounds; each query is judged by its median, and the
      // gate is the slowest of those medians against the unchanged 50 ms target.
      for (const q of queries) await searchPatients(h.db, PHARM, q);
      const samples = queries.map((): number[] => []);
      for (let round = 0; round < 7; round += 1) {
        for (const [i, q] of queries.entries()) {
          const t0 = performance.now();
          await searchPatients(h.db, PHARM, q);
          samples[i]?.push(performance.now() - t0);
        }
      }
      const medians = samples.map(
        (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Infinity,
      );
      console.log(
        'patient search median ms per query',
        medians.map((m) => m.toFixed(1)).join(', '),
      );
      expect(
        Math.max(...medians),
        `medians (ms) per query: ${medians.map((m) => m.toFixed(1)).join(', ')}`,
      ).toBeLessThan(50);
      h.close();
    },
  );
});

describe('purchases linked to a patient', () => {
  it('keeps the patient on the sale and lists their purchases for a pharmacist', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test' });
    await h.bus.dispatch(
      {
        type: 'sale.completed',
        payload: {
          saleId: 'sale-1',
          number: 'RCP-1',
          channel: 'retail',
          cashierId: CASH,
          patientId: 'pat-1',
          shiftId: 'shift-t',
          subtotalUgx: 4000,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 4000,
          roundingUgx: 0,
          createdAt: NOW,
          lines: [
            {
              lineId: 'ln-1',
              productId: 'p-1',
              batchId: 'b-1',
              movementId: 'mov-1',
              unitLevel: 'tablet',
              qty: 10,
              qtyBase: 10,
              unitPriceUgx: 400,
              discountUgx: 0,
              costBaseUgx: 200,
            },
          ],
          payments: [{ paymentId: 'pay-1', method: 'cash', amountUgx: 4000 }],
        },
      },
      h.ctx({ actorUserId: CASH }),
    );
    const sale = await h.db
      .selectFrom('sales')
      .select(['patient_id', 'customer_id'])
      .executeTakeFirstOrThrow();
    expect(sale).toEqual({ patient_id: 'pat-1', customer_id: null });
    const history = await openPatientHistory(h.bus, h.db, h.ctx({ actorUserId: PHARM }), 'pat-1');
    expect(history).toHaveLength(1);
    expect(history[0]?.lines).toEqual([{ productName: 'Testamol', qty: 10, unitLevel: 'tablet' }]);
    expect(history[0]?.totalUgx).toBe(4000);
    h.close();
  });
});

describe('erasure on request', () => {
  async function erasable(): Promise<TestHarness> {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await addPatient(h, 'pat-2', { name: 'Mary Keep', phone: '+256701234567' });
    await consent(h, 'pat-1', 'records');
    await consent(h, 'pat-1', 'contact');
    for (const fields of [
      { address: 'Plot 1, Test Road', dateOfBirth: '1990-01-01', allergiesText: 'penicillin' },
      { notes: 'second edit, private' },
    ]) {
      await h.bus.dispatch(
        { type: 'patient.upserted', payload: { patientId: 'pat-1', fields } },
        h.ctx({ actorUserId: PHARM }),
      );
    }
    await h.bus.dispatch(
      {
        type: 'patient.contacted',
        payload: { patientId: 'pat-1', channel: 'sms', templateId: 'general', at: NOW },
      },
      h.ctx({ actorUserId: CASH }),
    );
    return h;
  }

  const erase = (h: TestHarness, id: string, actor = OWNER) =>
    h.bus.dispatch(
      {
        type: 'patient.erased',
        payload: { patientId: id, erasedAt: NOW, basis: 'patient_request', scrubbedOps: {} },
      },
      h.ctx({ actorUserId: actor }),
    );

  it('needs the erase permission: a pharmacist alone is refused, with an owner approving it works', async () => {
    const h = await erasable();
    await expect(erase(h, 'pat-1', PHARM)).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(erase(h, 'pat-1', CASH)).rejects.toBeInstanceOf(PermissionDeniedError);
    await h.bus.dispatch(
      {
        type: 'patient.erased',
        payload: { patientId: 'pat-1', erasedAt: NOW, basis: 'patient_request', scrubbedOps: {} },
      },
      h.ctx({ actorUserId: PHARM, approverUserId: OWNER }),
    );
    h.close();
  });

  it('anonymises the row, scrubs the personal data out of the ops, and leaves other patients alone', async () => {
    const h = await erasable();
    const originals = await h.db
      .selectFrom('ops')
      .select(['id', 'hash', 'prev_hash'])
      .where('type', '=', 'patient.upserted')
      .where(sql<boolean>`json_extract(payload, '$.patientId') = 'pat-1'`)
      .execute();
    const op = await erase(h, 'pat-1');
    const row = await h.db
      .selectFrom('patients')
      .selectAll()
      .where('id', '=', 'pat-1')
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      name: ERASED_NAME,
      phone: null,
      phone_search: null,
      address: null,
      date_of_birth: null,
      allergies_text: null,
      notes: null,
      consent_records: 0,
      consent_contact: 0,
      active: 0,
      erased_at: NOW,
    });
    expect(await h.db.selectFrom('patient_contacts').selectAll().execute()).toEqual([]);

    const scrubbed = Object.keys(op.payload.scrubbedOps);
    expect(scrubbed).toHaveLength(3); // the create and the two edits
    expect(op.payload.scrubbedOpLinks).toEqual(
      Object.fromEntries(originals.map((o) => [o.id, { hash: o.hash, prevHash: o.prev_hash }])),
    );
    const all = await h.db.selectFrom('ops').select('payload').execute();
    const text = all.map((o) => o.payload).join('\n');
    for (const secret of [
      'Jane Test',
      '772123456',
      'Plot 1',
      'penicillin',
      'second edit',
      '1990-01-01',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('Mary Keep'); // another patient is untouched
    expect(text).toContain(ERASED_NAME);
    h.close();
  });

  it('finds the pinned erase for a placeholder only at its original hash and link', async () => {
    const h = await erasable();
    try {
      const eraseOp = await erase(h, 'pat-1');
      const id = Object.keys(eraseOp.payload.scrubbedOps)[0] as string;
      const row = await h.db
        .selectFrom('ops')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const placeholder = rowToOp(row);
      const witnesses = await readPatientScrubWitnesses(h.db, id);
      expect(witnesses.map((w) => w.id)).toEqual([eraseOp.id]);
      const witness = witnesses[0]?.payload;
      if (!witness) throw new Error('Expected the pinned erasure');
      expect(await matchesPatientScrub(witness, placeholder)).toBe(true);
      expect(await matchesPatientScrub(witness, { ...placeholder, hash: '0'.repeat(64) })).toBe(
        false,
      );
      expect(await matchesPatientScrub(witness, { ...placeholder, prevHash: '0'.repeat(64) })).toBe(
        false,
      );
      const { scrubbedOpLinks: _links, ...legacy } = witness;
      expect(await matchesPatientScrub(legacy, placeholder)).toBe(false);
      expect(await readPatientScrubWitnesses(h.db, 'missing-op')).toEqual([]);
    } finally {
      h.close();
    }
  });

  it('keeps the hash chain valid and a rebuild identical after an erasure', async () => {
    const h = await erasable();
    await erase(h, 'pat-1');
    const report = await verifyLedgerIntegrity(h.db);
    expect(report.valid).toBe(true);
    expect(report.linkOnlyOps).toBe(3);

    const snapshot = async () => ({
      patients: await h.db.selectFrom('patients').selectAll().orderBy('id').execute(),
      contacts: await h.db.selectFrom('patient_contacts').selectAll().execute(),
    });
    const before = await snapshot();
    await rebuildProjections(h.db);
    expect(await snapshot()).toEqual(before);
    expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    h.close();
  });

  it('detects someone putting personal data back into a scrubbed op', async () => {
    const h = await erasable();
    const op = await erase(h, 'pat-1');
    const victim = Object.keys(op.payload.scrubbedOps)[0] as string;
    await h.db
      .updateTable('ops')
      .set({
        payload: JSON.stringify({ patientId: 'pat-1', fields: { name: 'Forged Name' } }),
      })
      .where('id', '=', victim)
      .execute();
    const report = await verifyLedgerIntegrity(h.db);
    expect(report.valid).toBe(false);
    expect(report.hashChainErrors[0]).toMatchObject({ opId: victim, reason: 'hash_mismatch' });
    h.close();
  });

  it('refuses any further change, consent, contact or view of an erased patient', async () => {
    const h = await erasable();
    await erase(h, 'pat-1');
    await expect(addPatient(h, 'pat-1', { name: 'Back Again' }, PHARM)).rejects.toMatchObject({
      code: 'erased',
    });
    await expect(consent(h, 'pat-1', 'records')).rejects.toMatchObject({ code: 'erased' });
    await expect(erase(h, 'pat-1')).rejects.toMatchObject({ code: 'erased' });
    expect(await searchPatients(h.db, PHARM, 'jane')).toEqual([]);
    expect(await searchPatients(h.db, PHARM, 'erased')).toEqual([]);
    h.close();
  });

  it('keeps the purchases (business records) linked to the anonymised patient', async () => {
    const h = await erasable();
    await h.bus.dispatch(
      {
        type: 'sale.completed',
        payload: {
          saleId: 'sale-1',
          number: 'RCP-1',
          channel: 'retail',
          cashierId: CASH,
          patientId: 'pat-1',
          shiftId: 'shift-t',
          subtotalUgx: 400,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 400,
          roundingUgx: 0,
          createdAt: NOW,
          lines: [
            {
              lineId: 'ln-1',
              productId: 'p-1',
              batchId: 'b-1',
              movementId: 'mov-1',
              unitLevel: 'tablet',
              qty: 1,
              qtyBase: 1,
              unitPriceUgx: 400,
              discountUgx: 0,
              costBaseUgx: 200,
            },
          ],
          payments: [{ paymentId: 'pay-1', method: 'cash', amountUgx: 400 }],
        },
      },
      h.ctx({ actorUserId: CASH }),
    );
    await erase(h, 'pat-1');
    expect(
      (await h.db.selectFrom('sales').select('patient_id').executeTakeFirstOrThrow()).patient_id,
    ).toBe('pat-1');
    h.close();
  });
});

describe('exports and backups include patients', () => {
  it('puts the patients table in the data export, behind data.export', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    const out = await buildDataExport(h.db, {
      deviceId: 'dev-t-1',
      nowMs: TEST_NOW,
      actorUserId: OWNER,
    });
    const parsed = JSON.parse(out.json) as { tables: Record<string, Array<{ name?: string }>> };
    expect(parsed.tables['patients']?.map((p) => p.name)).toEqual(['Jane Test']);
    expect(parsed.tables['patient_contacts']).toEqual([]);
    await expect(
      buildDataExport(h.db, { deviceId: 'dev-t-1', nowMs: TEST_NOW, actorUserId: CASH }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    h.close();
  });
});

describe('review fixes (PR 82)', () => {
  const rename = (h: TestHarness, fields: object, actor: string, createdAt?: string) =>
    h.bus.dispatch(
      {
        type: 'patient.upserted',
        payload: { patientId: 'pat-1', ...(createdAt ? { createdAt } : {}), fields },
      },
      h.ctx({ actorUserId: actor }),
    );

  it('a cashier cannot rename or re-number an existing patient, nor pass a create over one', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await consent(h, 'pat-1', 'contact');
    await expect(rename(h, { phone: '+256701000999' }, CASH)).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    await expect(rename(h, { name: 'Someone Else' }, CASH)).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    // A "create" of an id that exists is refused, so `createdAt` cannot be used to rewrite a record.
    await expect(
      rename(h, { name: 'Someone Else', phone: '+256701000999' }, CASH, NOW),
    ).rejects.toMatchObject({ code: 'already_exists' });
    const row = await h.db.selectFrom('patients').selectAll().executeTakeFirstOrThrow();
    expect([row.name, row.phone]).toEqual(['Jane Test', '+256772123456']);
    // A pharmacist can.
    await rename(h, { phone: '+256701000999' }, PHARM);
    h.close();
  });

  it('withdrawing the records consent clears the health fields, and a rebuild agrees', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await consent(h, 'pat-1', 'records');
    await rename(
      h,
      {
        address: 'Plot 1',
        allergiesText: 'penicillin',
        allergyClasses: ['Antibiotics'],
        chronicConditions: 'asthma',
        notes: 'private',
      },
      PHARM,
    );
    await consent(h, 'pat-1', 'records', false);
    const health = () =>
      h.db
        .selectFrom('patients')
        .select([
          'allergies_text',
          'allergy_classes',
          'chronic_conditions',
          'notes',
          'address',
          'consent_records',
        ])
        .executeTakeFirstOrThrow();
    expect(await health()).toEqual({
      allergies_text: null,
      allergy_classes: '[]',
      chronic_conditions: null,
      notes: null,
      address: 'Plot 1', // not health data: kept
      consent_records: 0,
    });
    await rebuildProjections(h.db);
    expect((await health()).allergies_text).toBeNull();
    expect((await health()).notes).toBeNull();
    // Withdrawing a different consent leaves health data alone.
    await consent(h, 'pat-1', 'records');
    await rename(h, { notes: 'again' }, PHARM);
    await consent(h, 'pat-1', 'contact', false);
    expect((await health()).notes).toBe('again');
    h.close();
  });

  /** Appends an op the guard never saw (what a rebuild, a restore or a future sync delivers). */
  async function forge(h: TestHarness, type: string, payload: unknown): Promise<void> {
    const last = await h.db
      .selectFrom('ops')
      .selectAll()
      .where('device_id', '=', 'dev-t-1')
      .orderBy('seq', 'desc')
      .executeTakeFirstOrThrow();
    const wall = Number(last.hlc.slice(0, 13)) + 1;
    const op = {
      id: generateUlid(wall),
      tenantId: last.tenant_id,
      branchId: last.branch_id,
      deviceId: 'dev-t-1',
      seq: last.seq + 1,
      hlc: `${String(wall).padStart(13, '0')}-0000-dev-t-1`,
      actorUserId: OWNER,
      type,
      payload,
      schemaVersion: 1,
      prevHash: last.hash,
    };
    await h.db
      .insertInto('ops')
      .values({
        id: op.id,
        tenant_id: op.tenantId,
        branch_id: op.branchId,
        device_id: op.deviceId,
        seq: op.seq,
        hlc: op.hlc,
        actor_user_id: op.actorUserId,
        approver_user_id: null,
        type: op.type,
        payload: JSON.stringify(op.payload),
        schema_version: 1,
        prev_hash: op.prevHash,
        hash: await computeOpHash(op),
      })
      .execute();
  }

  it('a forged erase can never scrub, or excuse from the hash check, a sale, a stock op or another patient’s op (rebuild, restore, sync path)', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await addPatient(h, 'pat-2', { name: 'Mary Keep', phone: '+256701234567' });
    await h.bus.dispatch(
      {
        type: 'sale.completed',
        payload: {
          saleId: 'sale-1',
          number: 'RCP-1',
          channel: 'retail',
          cashierId: CASH,
          patientId: 'pat-1',
          shiftId: 'shift-t',
          subtotalUgx: 400,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 400,
          roundingUgx: 0,
          createdAt: NOW,
          lines: [
            {
              lineId: 'ln-1',
              productId: 'p-1',
              batchId: 'b-1',
              movementId: 'mov-1',
              unitLevel: 'tablet',
              qty: 1,
              qtyBase: 1,
              unitPriceUgx: 400,
              discountUgx: 0,
              costBaseUgx: 200,
            },
          ],
          payments: [{ paymentId: 'pay-1', method: 'cash', amountUgx: 400 }],
        },
      },
      h.ctx({ actorUserId: CASH }),
    );
    const ops = await h.db.selectFrom('ops').select(['id', 'type', 'payload']).execute();
    const idOf = (type: string, needle = '') =>
      ops.find((o) => o.type === type && o.payload.includes(needle))?.id as string;
    const sale = idOf('sale.completed');
    const stock = idOf('batch.received');
    const other = idOf('patient.upserted', 'pat-2');
    const sha = await sha256Of(scrubbedFor('pat-2'));
    const before = Object.fromEntries(ops.map((o) => [o.id, o.payload]));

    await forge(h, 'patient.erased', {
      patientId: 'pat-1',
      erasedAt: NOW,
      basis: 'other',
      // The forger names a sale, a stock op, another patient's op (with that patient's own
      // placeholder digest) and, to look real, the patient's own op.
      scrubbedOps: { [sale]: sha, [stock]: sha, [other]: sha },
    });
    await rebuildProjections(h.db);

    const after = Object.fromEntries(
      (await h.db.selectFrom('ops').select(['id', 'payload']).execute()).map((o) => [
        o.id,
        o.payload,
      ]),
    );
    expect(after[sale]).toBe(before[sale]);
    expect(after[stock]).toBe(before[stock]);
    expect(after[other]).toBe(before[other]);
    expect(after[other]).toContain('Mary Keep');
    expect(
      (
        await h.db
          .selectFrom('patients')
          .select('name')
          .where('id', '=', 'pat-2')
          .executeTakeFirstOrThrow()
      ).name,
    ).toBe('Mary Keep');
    // The sale and stock ops keep their full content-hash check, so the ledger still verifies; the
    // forged names did not make any of them "link only".
    const report = await verifyLedgerIntegrity(h.db);
    expect(report.hashChainErrors).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.linkOnlyOps).toBe(0);
    h.close();
  });

  it('turns secure_delete on and can checkpoint after an erasure', async () => {
    const h = await staffed();
    const r = await sql<{ secure_delete: number }>`PRAGMA secure_delete`.execute(h.db);
    expect(Number(r.rows[0]?.secure_delete)).toBeGreaterThan(0);
    await expect(checkpointAfterErasure(h.db)).resolves.toBeUndefined();
    h.close();
  });

  it('search uses the indexes for the name and phone prefix, and treats * ? [ as plain characters', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await addPatient(h, 'pat-2', { name: 'Ann [x] Star*', phone: '+256701234567' });
    const plan = async (where: string) =>
      (
        await sql<{
          detail: string;
        }>`EXPLAIN QUERY PLAN SELECT id FROM patients WHERE ${sql.raw(where)}`.execute(h.db)
      ).rows
        .map((r) => r.detail)
        .join(' | ');
    expect(await plan("name_search GLOB 'jan*'")).toMatch(
      /SEARCH patients USING (COVERING )?INDEX idx_patients_name/,
    );
    expect(await plan("phone_search GLOB '772*'")).toMatch(
      /SEARCH patients USING (COVERING )?INDEX idx_patients_phone/,
    );
    const names = async (q: string) => (await searchPatients(h.db, CASH, q)).map((r) => r.name);
    expect(await names('[x]')).toEqual(['Ann [x] Star*']);
    expect(await names('star*')).toEqual(['Ann [x] Star*']);
    expect(await names('*')).toEqual([]);
    expect(await names('?')).toEqual([]);
    h.close();
  });

  it('exports one patient’s record for a subject access request, recorded and permission-checked', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await consent(h, 'pat-1', 'records');
    await rename(h, { allergiesText: 'penicillin' }, PHARM);
    await expect(
      exportPatientRecord(h.bus, h.db, h.ctx({ actorUserId: CASH }), 'pat-1'),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    const out = await exportPatientRecord(h.bus, h.db, h.ctx({ actorUserId: PHARM }), 'pat-1');
    expect(out?.patient.allergiesText).toBe('penicillin');
    expect(out?.patient.name).toBe('Jane Test');
    expect(out?.meta.format).toBe('dawa-export');
    const scopes = (
      await h.db
        .selectFrom('ops')
        .select('payload')
        .where('type', '=', 'patient.accessed')
        .execute()
    ).map((o) => (JSON.parse(o.payload) as { scope: string }).scope);
    expect(scopes).toContain('export');
    expect(scopes).toContain('health');
    h.close();
  });
});

function scrubbedFor(id: string) {
  return scrubbedUpsertPayload(id, NOW);
}
async function sha256Of(v: unknown): Promise<string> {
  return sha256Hex(canonicalJson(v));
}

describe('the system principal and erasure (PR 82 review)', () => {
  const asSystem = (h: TestHarness, patientId: string) =>
    h.bus.dispatch(
      {
        type: 'patient.erased',
        payload: { patientId, erasedAt: NOW, basis: 'other', scrubbedOps: {} },
      },
      h.ctx({ actorUserId: SYSTEM_PRINCIPAL_ID }),
    );

  it('may erase only a patient a restore recorded as owed, never on its own initiative', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test', phone: '+256772123456' });
    await addPatient(h, 'pat-2', { name: 'Mary Keep', phone: '+256701234567' });
    await expect(asSystem(h, 'pat-1')).rejects.toBeInstanceOf(PermissionDeniedError);
    await h.db
      .insertInto('pending_erasures')
      .values({ patient_id: 'pat-1', restore_id: 'rs-1' })
      .execute();
    await expect(asSystem(h, 'pat-2')).rejects.toBeInstanceOf(PermissionDeniedError); // not owed
    await asSystem(h, 'pat-1');
    const rows = await h.db
      .selectFrom('patients')
      .select(['id', 'erased_at'])
      .orderBy('id')
      .execute();
    expect(rows.map((r) => [r.id, r.erased_at !== null])).toEqual([
      ['pat-1', true],
      ['pat-2', false],
    ]);
    h.close();
  });

  it('pins a late edit and carries pins for already scrubbed originals into a follow-up erase', async () => {
    const h = await staffed();
    try {
      await addPatient(h, 'pat-1', { name: 'Jane Test' });
      const first = await h.bus.dispatch(
        {
          type: 'patient.erased',
          payload: { patientId: 'pat-1', erasedAt: NOW, basis: 'other', scrubbedOps: {} },
        },
        h.ctx({ actorUserId: OWNER }),
      );
      expect(Object.keys(first.payload.scrubbedOpLinks ?? {})).toHaveLength(1);
      const late = {
        ...first,
        id: 'op-late-patient-edit',
        deviceId: 'dev-late',
        seq: 1,
        hlc: formatHlc(TEST_NOW, 0, 'dev-late'),
        type: 'patient.upserted' as const,
        payload: { patientId: 'pat-1', fields: { name: 'An offline edit' } },
        prevHash: GENESIS_HASH,
      };
      const hash = await computeOpHash(late);
      await h.bus.ingestRemoteOps([{ ...late, hash }], TEST_NOW);
      expect(await countOwedErasures(h.db)).toBe(1);
      const followUp = await asSystem(h, 'pat-1');
      expect(followUp.payload.scrubbedOpLinks).toEqual({
        ...first.payload.scrubbedOpLinks,
        [late.id]: { hash, prevHash: GENESIS_HASH },
      });
      expect(followUp.payload.scrubbedOps).toMatchObject(first.payload.scrubbedOps);
      expect((await verifyLedgerIntegrity(h.db)).valid).toBe(true);
    } finally {
      h.close();
    }
  });

  it('the refusal message names what the system principal may do', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-1', { name: 'Jane Test' });
    await expect(asSystem(h, 'pat-1')).rejects.toThrow(/system principal may only/);
    await expect(
      h.bus.dispatch(
        { type: 'patient.accessed', payload: { patientId: 'pat-1', scope: 'health', at: NOW } },
        h.ctx({ actorUserId: SYSTEM_PRINCIPAL_ID }),
      ),
    ).rejects.toThrow(/backup records and re-applying carried erasures/);
    h.close();
  });
});

describe('owed erasures keep going and stay visible (PR 82 carry-over)', () => {
  it('one failing id does not stall the others; it stays owed and is reported', async () => {
    const h = await staffed();
    await addPatient(h, 'pat-a', { name: 'Ann Aaa' });
    await addPatient(h, 'pat-b', { name: 'Bea Bbb' });
    await addPatient(h, 'pat-c', { name: 'Cy Ccc' });
    for (const id of ['pat-a', 'pat-b', 'pat-c']) {
      await h.db
        .insertInto('pending_erasures')
        .values({ patient_id: id, restore_id: 'rs-1' })
        .execute();
    }
    const flaky = new Proxy(h.bus, {
      get(target, prop) {
        if (prop === 'dispatch') {
          return (cmd: { type: string; payload: { patientId?: string } }, ctx: never) =>
            cmd.type === 'patient.erased' && cmd.payload.patientId === 'pat-a'
              ? Promise.reject(new Error('disk is full'))
              : (target.dispatch as (c: unknown, x: unknown) => Promise<unknown>)(cmd, ctx);
        }
        const v = (target as never as Record<string | symbol, unknown>)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as CommandBus;
    const ids = {
      tenantId: 'ten-pilot',
      branchId: 'br-main',
      deviceId: 'dev-t-1',
      nowMs: TEST_NOW + 99,
    };
    const r = await finishPendingErasures(h.db, flaky, ids);
    expect(r.reapplied).toEqual([patientRef('pat-b'), patientRef('pat-c')]);
    expect(r.failed).toEqual([patientRef('pat-a')]);
    expect(await countOwedErasures(h.db)).toBe(1);
    const rows = await h.db
      .selectFrom('patients')
      .select(['id', 'erased_at'])
      .orderBy('id')
      .execute();
    expect(rows.map((x) => [x.id, x.erased_at !== null])).toEqual([
      ['pat-a', false],
      ['pat-b', true],
      ['pat-c', true],
    ]);
    // The next attempt (every app start) finishes it.
    const again = await finishPendingErasures(h.db, h.bus, { ...ids, nowMs: ids.nowMs + 5 });
    expect(again).toEqual({ reapplied: [patientRef('pat-a')], failed: [] });
    expect(await countOwedErasures(h.db)).toBe(0);
    h.close();
  });
});
