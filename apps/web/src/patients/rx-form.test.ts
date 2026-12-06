import type { CloudField, CloudPrescriptionResponse } from '@dawa/cloud-reading';
import { describe, expect, it } from 'vitest';
import {
  cartRequests,
  checklistOf,
  isCloudConsentRefusal,
  keepAsManualEntry,
  namesDiffer,
  emptyForm,
  formFromCloud,
  patientFieldsFor,
  patientSuggestions,
  payloadFromForm,
  saveProblem,
} from './rx-form.js';

const f = <T>(value: T | null, confidence = 0.97): CloudField<T> => ({
  value,
  confidence,
  uncertain: value !== null && confidence < 0.85,
});

const CLOUD: CloudPrescriptionResponse = {
  kind: 'prescription',
  prescriber: {
    name: f('Dr Test Prescriber'),
    qualification: f('MBChB', 0.6),
    address: f('Test Clinic'),
  },
  date: f('2026-11-27'),
  patient: { name: f('Jane Testperson'), age: f(34), address: f('Plot 1, Test Road', 0.7) },
  items: [
    {
      drug: f('Testamol'),
      strength: f('500 mg'),
      form: f('tablet'),
      dose: f('1 tablet'),
      frequency: f('3 times a day'),
      duration: f('5 days'),
      quantity: f(15, 0.7),
      repeats: f(1),
    },
  ],
  signature: 'yes',
  notes: ['Repeat every 30 days'],
  meta: { model: 'm', latencyMs: 1, images: 1, promptVersion: 'v', allowance: { entitled: true } },
};

const TODAY = '2026-12-04';

/** The first medicine line of a form (every test form has one). */
function first(form: ReturnType<typeof emptyForm>) {
  const it = form.items[0];
  if (!it) throw new Error('no item');
  return it;
}

describe('the review form from an online read', () => {
  it('fills the fields, marks the doubtful ones amber, and never ticks signed or indelible', () => {
    const form = formFromCloud(CLOUD);
    expect(form.source).toBe('cloud');
    expect(form.prescriberName).toBe('Dr Test Prescriber');
    expect(form.amber.sort()).toEqual(['patientAddress', 'prescriberQualification']);
    expect(form.items[0]?.amber).toEqual(['quantity']);
    expect(form.items[0]?.quantity).toBe('15');
    expect(form.repeatsAllowed).toBe('1');
    expect(form.readerSawSignature).toBe(true);
    expect(form.signed).toBe(false);
    expect(form.indelible).toBe(false);
    expect(form.readerNotes).toEqual(['Repeat every 30 days']);
  });

  it('an empty read leaves one blank line to type into', () => {
    const form = formFromCloud({ ...CLOUD, items: [] });
    expect(form.items).toHaveLength(1);
    expect(form.items[0]?.drug).toBe('');
  });
});

describe('the s.20 checklist on the form', () => {
  it('starts with signed and indelible unticked, so those two are never assumed', () => {
    const rows = checklistOf(formFromCloud(CLOUD), TODAY);
    const ok = Object.fromEntries(rows.map((r) => [r.id, r.ok]));
    expect(ok).toMatchObject({
      signed: false,
      indelible: false,
      dated: true,
      prescriber: true,
      patient: true,
      totals: true,
    });
    // Repeats written (1) but no interval: not valid until the pharmacist adds it.
    expect(ok['repeats']).toBe(false);
    const done = {
      ...formFromCloud(CLOUD),
      signed: true,
      indelible: true,
      notSupplied: true,
      repeatIntervalDays: '30',
    };
    expect(checklistOf(done, TODAY).every((r) => r.ok)).toBe(true);
  });

  it('"not already dispensed" is the pharmacist\'s tick: never on after a read, and the row fails without it', () => {
    const read = formFromCloud(CLOUD);
    expect(read.notSupplied).toBe(false);
    expect(emptyForm().notSupplied).toBe(false);
    const row = (f: typeof read) =>
      checklistOf(f, TODAY).find((r) => r.id === 'not_fully_dispensed');
    expect(row(read)?.ok).toBe(false);
    expect(row({ ...read, notSupplied: true })?.ok).toBe(true);
  });

  it('a by-hand form fails the checklist until it is filled, and saving only needs a medicine', () => {
    const form = emptyForm();
    expect(checklistOf(form, TODAY).filter((r) => !r.ok).length).toBeGreaterThan(4);
    expect(saveProblem(form)).toBe('Add at least one medicine.');
    first(form).drug = 'Testamol';
    expect(saveProblem(form)).toBeNull(); // the checklist advises, it does not block
    form.rxDate = '2026-1-5';
    expect(saveProblem(form)).toMatch(/real date/);
    form.rxDate = '';
    first(form).quantity = '1.5';
    expect(saveProblem(form)).toMatch(/whole number/);
  });
});

describe('what is saved', () => {
  it('builds the op payload with what the pharmacist confirmed, including the checklist ticks', () => {
    const form = {
      ...formFromCloud(CLOUD),
      signed: true,
      indelible: true,
      notSupplied: true,
      repeatIntervalDays: '30',
    };
    const p = payloadFromForm(form, {
      prescriptionId: 'rx-1',
      patientId: 'pat-1',
      imageSha256: 'a'.repeat(64),
      nowIso: '2026-12-04T10:00:00.000Z',
      todayIso: TODAY,
    });
    expect(p).toMatchObject({
      prescriptionId: 'rx-1',
      patientId: 'pat-1',
      source: 'cloud',
      rxDate: '2026-11-27',
      signed: true,
      repeatsAllowed: 1,
      repeatIntervalDays: 30,
      patientAge: 34,
      items: [{ drug: 'Testamol', strength: '500 mg', quantity: 15, repeats: 1 }],
    });
    expect(p.checklist).toEqual({
      indelible: true,
      dated: true,
      signed: true,
      prescriber: true,
      patient: true,
      totals: true,
      notFullyDispensed: true,
      repeatsStated: true,
    });
  });

  it('drops blank lines and turns blanks into null', () => {
    const form = emptyForm();
    first(form).drug = 'Testamol';
    form.items.push({ ...first(form), key: 'x', drug: '  ' });
    const p = payloadFromForm(form, {
      prescriptionId: 'r',
      patientId: null,
      imageSha256: null,
      nowIso: '2026-12-04T10:00:00.000Z',
      todayIso: TODAY,
    });
    expect(p.items).toHaveLength(1);
    expect(p.items[0]?.strength).toBeNull();
    expect(p.prescriberName).toBeNull();
    expect(p.source).toBe('manual');
  });
});

describe('updating the patient record: only what is ticked, never silently', () => {
  const form = formFromCloud(CLOUD);

  it('offers an address that differs and an age when no date of birth is on file', () => {
    const s = patientSuggestions(form, { address: null, dateOfBirth: null });
    expect(s.map((x) => x.field)).toEqual(['address', 'age']);
    expect(s[0]).toMatchObject({ current: 'none', proposed: 'Plot 1, Test Road' });
  });

  it('offers nothing that is already the same, nothing for an age when a date of birth exists, and nothing with no patient', () => {
    expect(
      patientSuggestions(form, { address: 'Plot 1, Test Road', dateOfBirth: '1990-01-01' }),
    ).toEqual([]);
    expect(patientSuggestions(form, null)).toEqual([]);
  });

  it('writes only the ticked fields', () => {
    expect(patientFieldsFor([], form, TODAY)).toEqual({});
    expect(patientFieldsFor(['address'], form, TODAY)).toEqual({ address: 'Plot 1, Test Road' });
    expect(patientFieldsFor(['age'], form, TODAY)).toEqual({
      dateOfBirth: '1992-07-01',
      dobApproximate: true,
    });
    expect(Object.keys(patientFieldsFor(['address', 'age'], form, TODAY)).sort()).toEqual([
      'address',
      'dateOfBirth',
      'dobApproximate',
    ]);
  });
});

describe('add items to cart', () => {
  it('lists the lines that have a medicine and a quantity, with a search text and the dose as instructions', () => {
    const form = formFromCloud(CLOUD);
    form.items.push({ ...first(form), key: 'y', drug: 'No quantity', quantity: '' });
    expect(cartRequests(form)).toEqual([
      {
        lineNo: 1,
        query: 'Testamol 500 mg',
        qty: 15,
        label: 'Testamol 500 mg',
        drug: 'Testamol',
        strength: '500 mg',
        form: expect.any(String) as string,
        instructions: '1 tablet, 3 times a day, 5 days',
      },
    ]);
  });
});

describe('patient name on the paper vs the selected patient', () => {
  it('warns only when no word of the names is shared', () => {
    expect(namesDiffer('Mary Akello', 'Akello Mary')).toBe(false);
    expect(namesDiffer('Akello', 'Mary Akello')).toBe(false);
    expect(namesDiffer('John Okello', 'Mary Akello')).toBe(true);
    expect(namesDiffer('', 'Mary Akello')).toBe(false);
    expect(namesDiffer('John Okello', null)).toBe(false);
  });
});

describe('a withdrawn consent after the read', () => {
  it('is recognised from the command layer refusal, and nothing else', () => {
    expect(
      isCloudConsentRefusal(Object.assign(new Error('x'), { code: 'cloud_consent_required' })),
    ).toBe(true);
    expect(isCloudConsentRefusal(Object.assign(new Error('x'), { code: 'erased' }))).toBe(false);
    expect(isCloudConsentRefusal(new Error('x'))).toBe(false);
    expect(isCloudConsentRefusal(null)).toBe(false);
  });
});

describe('keep as manual entry', () => {
  it('leaves nothing from the online read: an empty, manual form with no ticks', () => {
    const read = formFromCloud(CLOUD);
    expect(read.source).toBe('cloud');
    const { form, ticked } = keepAsManualEntry();
    expect(ticked).toEqual([]);
    expect(form).toMatchObject({
      source: 'manual',
      prescriberName: '',
      patientName: '',
      rxDate: '',
      amber: [],
      readerNotes: [],
      readerSawSignature: false,
      signed: false,
      indelible: false,
      notSupplied: false,
    });
    expect(form.items).toHaveLength(1);
    expect(form.items[0]).toMatchObject({ drug: '', strength: '', quantity: '' });
    // What would be saved from it is a manual record.
    expect(
      payloadFromForm(form, {
        prescriptionId: 'rx-1',
        patientId: 'pat-1',
        imageSha256: null,
        nowIso: '2026-12-04T10:00:00.000Z',
        todayIso: TODAY,
      }).source,
    ).toBe('manual');
  });
});
