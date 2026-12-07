import {
  approximateDobFromAge,
  checkPrescription,
  type ChecklistRow,
  type LedgerOpPayloadMap,
} from '@dawa/core';
import type { CloudField, CloudPrescriptionResponse } from '@dawa/cloud-reading';

/**
 * The prescription review form (PT1 part B, ADR-024), as plain data so every rule is unit tested
 * without a browser. Nothing is saved until the pharmacist confirms; a field the reader was unsure
 * of is `amber` until the pharmacist touches it.
 */

export interface RxItemForm {
  key: string;
  drug: string;
  strength: string;
  form: string;
  dose: string;
  frequency: string;
  duration: string;
  quantity: string;
  repeats: string;
  /** Field names (of this item) the reader was not sure of. */
  amber: string[];
}

export interface RxForm {
  prescriberName: string;
  prescriberQualification: string;
  prescriberAddress: string;
  rxDate: string;
  patientName: string;
  patientAge: string;
  patientAddress: string;
  /** The pharmacist's own ticks: the reader never ticks these. */
  signed: boolean;
  indelible: boolean;
  /** The pharmacist's tick: no "supplied" or endorsement mark on the paper. Never ticked for them. */
  notSupplied: boolean;
  repeatsAllowed: string;
  repeatIntervalDays: string;
  notes: string;
  items: RxItemForm[];
  /** Header fields the reader was not sure of. */
  amber: string[];
  source: 'cloud' | 'manual';
  readerNotes: string[];
  /** The reader saw a signature plainly. Shown as a hint next to the "signed" tick, never ticked for them. */
  readerSawSignature: boolean;
}

let seq = 0;
const key = () => `i${String((seq += 1))}`;

export function emptyItem(): RxItemForm {
  return {
    key: key(),
    drug: '',
    strength: '',
    form: '',
    dose: '',
    frequency: '',
    duration: '',
    quantity: '',
    repeats: '',
    amber: [],
  };
}

export function emptyForm(): RxForm {
  return {
    prescriberName: '',
    prescriberQualification: '',
    prescriberAddress: '',
    rxDate: '',
    patientName: '',
    patientAge: '',
    patientAddress: '',
    signed: false,
    indelible: false,
    notSupplied: false,
    repeatsAllowed: '0',
    repeatIntervalDays: '',
    notes: '',
    items: [emptyItem()],
    amber: [],
    source: 'manual',
    readerNotes: [],
    readerSawSignature: false,
  };
}

const s = (f: CloudField<string>): string => f.value ?? '';
const n = (f: CloudField<number>): string => (f.value === null ? '' : String(f.value));
const amberIf = (name: string, f: CloudField<unknown>, out: string[]): void => {
  if (f.uncertain) out.push(name);
};

/** The form the reader's answer fills. The pharmacist's two ticks stay off. */
export function formFromCloud(r: CloudPrescriptionResponse): RxForm {
  const amber: string[] = [];
  amberIf('prescriberName', r.prescriber.name, amber);
  amberIf('prescriberQualification', r.prescriber.qualification, amber);
  amberIf('prescriberAddress', r.prescriber.address, amber);
  amberIf('rxDate', r.date, amber);
  amberIf('patientName', r.patient.name, amber);
  amberIf('patientAge', r.patient.age, amber);
  amberIf('patientAddress', r.patient.address, amber);
  const items = r.items.map((it): RxItemForm => {
    const a: string[] = [];
    for (const k of [
      'drug',
      'strength',
      'form',
      'dose',
      'frequency',
      'duration',
      'quantity',
      'repeats',
    ] as const) {
      amberIf(k, it[k], a);
    }
    return {
      key: key(),
      drug: s(it.drug),
      strength: s(it.strength),
      form: s(it.form),
      dose: s(it.dose),
      frequency: s(it.frequency),
      duration: s(it.duration),
      quantity: n(it.quantity),
      repeats: n(it.repeats),
      amber: a,
    };
  });
  const repeats = Math.max(0, ...r.items.map((i) => i.repeats.value ?? 0));
  return {
    ...emptyForm(),
    prescriberName: s(r.prescriber.name),
    prescriberQualification: s(r.prescriber.qualification),
    prescriberAddress: s(r.prescriber.address),
    rxDate: s(r.date),
    patientName: s(r.patient.name),
    patientAge: n(r.patient.age),
    patientAddress: s(r.patient.address),
    repeatsAllowed: String(repeats),
    items: items.length > 0 ? items : [emptyItem()],
    amber,
    source: 'cloud',
    readerNotes: r.notes,
    readerSawSignature: r.signature === 'yes',
  };
}

const int = (v: string): number | null => {
  const t = v.trim();
  return /^\d+$/.test(t) ? Number(t) : null;
};
const text = (v: string): string | null => (v.trim() === '' ? null : v.trim());

export function draftFromForm(f: RxForm, timesDispensed = 0) {
  return {
    rxDate: f.rxDate.trim() === '' ? null : f.rxDate.trim(),
    signed: f.signed,
    indelible: f.indelible,
    prescriberName: f.prescriberName,
    prescriberQualification: f.prescriberQualification,
    prescriberAddress: f.prescriberAddress,
    patientName: f.patientName,
    patientAddress: f.patientAddress,
    items: f.items
      .filter((i) => i.drug.trim() !== '')
      .map((i) => ({ drug: i.drug, dose: i.dose, quantity: int(i.quantity) })),
    repeatsAllowed: int(f.repeatsAllowed) ?? 0,
    repeatIntervalDays: int(f.repeatIntervalDays),
    timesDispensed,
    notAlreadySupplied: f.notSupplied,
  };
}

export function checklistOf(f: RxForm, todayIso: string): ChecklistRow[] {
  return checkPrescription(draftFromForm(f), todayIso);
}

/** Why the form cannot be saved yet (the s.20 list advises; only these stop a save). */
export function saveProblem(f: RxForm): string | null {
  if (f.items.every((i) => i.drug.trim() === '')) return 'Add at least one medicine.';
  if (f.repeatsAllowed.trim() !== '' && int(f.repeatsAllowed) === null)
    return 'Repeats must be a whole number.';
  if (f.rxDate.trim() !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(f.rxDate.trim()))
    return 'The date must be a real date.';
  for (const i of f.items) {
    if (i.quantity.trim() !== '' && int(i.quantity) === null)
      return `Quantity of ${i.drug || 'an item'} must be a whole number.`;
  }
  return null;
}

export function payloadFromForm(
  f: RxForm,
  opts: {
    prescriptionId: string;
    patientId: string | null;
    imageSha256: string | null;
    nowIso: string;
    todayIso: string;
  },
): LedgerOpPayloadMap['prescription.recorded'] {
  const list = checklistOf(f, opts.todayIso);
  const ok = (id: ChecklistRow['id']) => list.find((r) => r.id === id)?.ok ?? false;
  return {
    prescriptionId: opts.prescriptionId,
    patientId: opts.patientId,
    recordedAt: opts.nowIso,
    source: f.source,
    imageSha256: opts.imageSha256,
    rxDate: f.rxDate.trim() === '' ? null : f.rxDate.trim(),
    prescriberName: text(f.prescriberName),
    prescriberQualification: text(f.prescriberQualification),
    prescriberAddress: text(f.prescriberAddress),
    patientName: text(f.patientName),
    patientAge: int(f.patientAge),
    patientAddress: text(f.patientAddress),
    signed: f.signed,
    repeatsAllowed: int(f.repeatsAllowed) ?? 0,
    repeatIntervalDays: int(f.repeatIntervalDays),
    notes: text(f.notes),
    items: f.items
      .filter((i) => i.drug.trim() !== '')
      .map((i) => ({
        drug: i.drug.trim(),
        strength: text(i.strength),
        form: text(i.form),
        dose: text(i.dose),
        frequency: text(i.frequency),
        duration: text(i.duration),
        quantity: int(i.quantity),
        repeats: int(i.repeats),
      })),
    checklist: {
      indelible: ok('indelible'),
      dated: ok('dated'),
      signed: ok('signed'),
      prescriber: ok('prescriber'),
      patient: ok('patient'),
      totals: ok('totals'),
      notFullyDispensed: ok('not_fully_dispensed'),
      repeatsStated: ok('repeats'),
    },
  };
}

export interface PatientSuggestion {
  field: 'address' | 'age';
  label: string;
  current: string;
  proposed: string;
}

/**
 * What the prescription says about the patient that the record does not: an address the record
 * lacks or differs on, an age when no date of birth is on file. Offered as tick boxes (default OFF):
 * the record is never overwritten silently.
 */
export function patientSuggestions(
  f: RxForm,
  patient: { address: string | null; dateOfBirth: string | null } | null,
): PatientSuggestion[] {
  if (!patient) return [];
  const out: PatientSuggestion[] = [];
  const addr = f.patientAddress.trim();
  if (addr !== '' && addr !== (patient.address ?? '').trim()) {
    out.push({
      field: 'address',
      label: 'Address',
      current: patient.address ?? 'none',
      proposed: addr,
    });
  }
  const age = int(f.patientAge);
  if (age !== null && patient.dateOfBirth === null) {
    out.push({ field: 'age', label: 'Age', current: 'none', proposed: `${String(age)} years` });
  }
  return out;
}

/** The `patient.upserted` fields for the suggestions the pharmacist ticked. */
export function patientFieldsFor(
  ticked: readonly PatientSuggestion['field'][],
  f: RxForm,
  todayIso: string,
): LedgerOpPayloadMap['patient.upserted']['fields'] {
  const fields: LedgerOpPayloadMap['patient.upserted']['fields'] = {};
  if (ticked.includes('address')) fields.address = f.patientAddress.trim();
  if (ticked.includes('age')) {
    const age = int(f.patientAge);
    const dob = age === null ? null : approximateDobFromAge(age, todayIso);
    if (dob) {
      fields.dateOfBirth = dob;
      fields.dobApproximate = true;
    }
  }
  return fields;
}

/** A prescription line that can be matched to a product (`lineNo` is its 1-based place on the saved prescription). */
export interface RxCartRequest {
  lineNo: number;
  query: string;
  qty: number;
  label: string;
  drug: string;
  strength: string;
  form: string;
  instructions: string;
}

/** Items that have a drug and a quantity: what "Add items to cart" can use. `lineNo` matches the saved items. */
export function cartRequests(f: RxForm): RxCartRequest[] {
  return f.items
    .filter((i) => i.drug.trim() !== '')
    .flatMap((i, idx) => {
      const qty = int(i.quantity);
      if (qty === null || qty <= 0) return [];
      const query = [i.drug, i.strength]
        .map((x) => x.trim())
        .filter(Boolean)
        .join(' ');
      const instructions = [i.dose, i.frequency, i.duration]
        .map((x) => x.trim())
        .filter(Boolean)
        .join(', ');
      return [
        {
          lineNo: idx + 1,
          query,
          qty,
          label: `${i.drug.trim()} ${i.strength.trim()}`.trim(),
          drug: i.drug.trim(),
          strength: i.strength.trim(),
          form: i.form.trim(),
          instructions,
        },
      ];
    });
}

/** True when both names are known and, ignoring case, spacing and word order, they are not the same. */
export function namesDiffer(onPaper: string, selected: string | null): boolean {
  if (!selected) return false;
  const words = (v: string) =>
    v
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
      .sort()
      .join(' ');
  const a = words(onPaper);
  const b = words(selected);
  if (a === '' || b === '') return false;
  if (a === b) return false;
  // A shared word (a first or last name written alone) is close enough not to nag.
  const aw = new Set(a.split(' '));
  return !b.split(' ').some((w) => aw.has(w));
}

/** The command layer refused a cloud-sourced prescription: the patient's online-reading consent is gone. */
export function isCloudConsentRefusal(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'cloud_consent_required'
  );
}

/**
 * "Keep as manual entry" after the patient withdrew online-reading consent: nothing read online
 * survives. The form is a fresh by-hand form (`source: manual`, no amber, no reader notes, no
 * signature hint), and no patient-record update stays ticked. The photos are not part of the form
 * and stay beside it.
 */
export function keepAsManualEntry(): { form: RxForm; ticked: PatientSuggestion['field'][] } {
  return { form: emptyForm(), ticked: [] };
}
