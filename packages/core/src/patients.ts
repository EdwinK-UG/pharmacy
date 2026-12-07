import { canonicalJson } from './canonical.js';
import { sha256Hex, type ChainedOp } from './hash-chain.js';
import { phoneDigits } from './phone.js';
import {
  PATIENT_HEALTH_FIELDS,
  type LedgerOpPayloadMap,
  type PatientConsentKind,
  type PatientHealthField,
} from './ops.js';

/**
 * Patients (retail clients), PT1 (ADR-024). Pure helpers: no database, no UI.
 *
 * Health details are DPPA 2019 "special personal data". The rules that live here and in the
 * command layer (`patient-guards.ts`):
 * - saving a health field needs the person's **consent to keep records**;
 * - viewing health details or purchase history writes a `patient.accessed` op (no values);
 * - a message is only prepared if the person agreed to be **contacted**;
 * - erasure anonymises the row and scrubs the personal data out of the earlier ops.
 */

export const PATIENT_ID_PREFIX = 'pat-';

/** A short reference safe to print in logs and the audit trail: no name, no phone. */
export function patientRef(patientId: string): string {
  const tail = patientId.replace(/[^0-9A-Za-z]/g, '').slice(-5);
  return `P-${tail.toUpperCase()}`;
}

/** A short reference for a prescription, safe in logs: no name, no drug. */
export function rxRef(prescriptionId: string): string {
  const tail = prescriptionId.replace(/[^0-9A-Za-z]/g, '').slice(-5);
  return `RX-${tail.toUpperCase()}`;
}

export const CONSENT_LABELS: Record<PatientConsentKind, string> = {
  records: 'Keep my records',
  contact: 'Contact me by WhatsApp or SMS',
  cloud_reading: 'Read my prescriptions with the online reader',
};

/** Fields in an update that are health data (the ones the records consent covers). */
export function healthFieldsIn(fields: object): PatientHealthField[] {
  const keys = Object.keys(fields);
  return PATIENT_HEALTH_FIELDS.filter((f) => keys.includes(f));
}

/** Age in whole years on `todayIso` (YYYY-MM-DD), or null when the date is not usable. */
export function ageYears(dateOfBirth: string, todayIso: string): number | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOfBirth);
  const t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayIso);
  if (!d || !t) return null;
  let age = Number(t[1]) - Number(d[1]);
  const beforeBirthday =
    Number(t[2]) < Number(d[2]) || (Number(t[2]) === Number(d[2]) && Number(t[3]) < Number(d[3]));
  if (beforeBirthday) age -= 1;
  return age < 0 || age > 130 ? null : age;
}

/** When only an age is known: 1 July of the matching year (the middle of the year, so within 6 months). */
export function approximateDobFromAge(age: number, todayIso: string): string | null {
  if (!Number.isInteger(age) || age < 0 || age > 130) return null;
  const year = Number(todayIso.slice(0, 4));
  if (!Number.isFinite(year)) return null;
  return `${String(year - age).padStart(4, '0')}-07-01`;
}

// ---------------------------------------------------------------------------------------------
// Contact: the staff's own WhatsApp or SMS app, nothing sent by our servers (ADR-024 section 4)
// ---------------------------------------------------------------------------------------------

export type ContactChannel = 'whatsapp' | 'sms';

export interface ContactTemplate {
  id: 'refill_due' | 'rx_ready' | 'general';
  label: string;
  /** `{name}` is the first name, `{shop}` the pharmacy's name. Never a diagnosis or a drug. */
  text: string;
}

/**
 * Privacy on shared phones: a message may be read by someone other than the patient, so the stock
 * wording names no medicine and no condition. Staff can type more before sending.
 */
export const CONTACT_TEMPLATES: readonly ContactTemplate[] = [
  {
    id: 'refill_due',
    label: 'Refill due',
    text: 'Hello {name}, this is {shop}. It may be time for your refill. Please call or visit us when convenient.',
  },
  {
    id: 'rx_ready',
    label: 'Prescription ready',
    text: 'Hello {name}, this is {shop}. Your prescription is ready for collection.',
  },
  {
    id: 'general',
    label: 'General',
    text: 'Hello {name}, this is {shop}. ',
  },
];

export function firstName(fullName: string): string {
  const first = fullName.trim().split(/\s+/)[0];
  return first && first.length > 0 ? first : 'there';
}

export function renderContactMessage(
  template: ContactTemplate,
  patientName: string,
  shopName: string,
): string {
  return template.text
    .replaceAll('{name}', firstName(patientName))
    .replaceAll('{shop}', shopName.trim() || 'your pharmacy');
}

/** `https://wa.me/<digits>?text=...`: opens the staff's own WhatsApp with the text ready to edit. */
export function buildWhatsAppUrl(e164: string, text: string): string {
  return `https://wa.me/${phoneDigits(e164)}?text=${encodeURIComponent(text)}`;
}

/** `sms:<number>?body=...`: opens the staff's own messaging app with the text ready to edit. */
export function buildSmsUrl(e164: string, text: string): string {
  return `sms:${e164}?body=${encodeURIComponent(text)}`;
}

// ---------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------

/** Lower-case, accent-free, single-spaced: what `patients.name_search` stores and queries use. */
export function normaliseSearchName(name: string): string {
  return name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------------------------
// Erasure
// ---------------------------------------------------------------------------------------------

export const ERASED_NAME = 'Erased patient';

/**
 * What an erased `patient.upserted` op keeps. It is a valid payload of the same type, so a rebuild
 * of the projections replays it without special cases, and it carries no personal data.
 */
export function scrubbedUpsertPayload(
  patientId: string,
  createdAt: string | undefined,
): LedgerOpPayloadMap['patient.upserted'] {
  return {
    patientId,
    ...(createdAt ? { createdAt } : {}),
    fields: {
      name: ERASED_NAME,
      phone: null,
      sex: null,
      dateOfBirth: null,
      dobApproximate: false,
      address: null,
      allergiesText: null,
      allergyClasses: [],
      chronicConditions: null,
      notes: null,
    },
  };
}

/** True when `payload` is exactly the erased placeholder of its own patient. */
export function isScrubPlaceholder(payload: unknown): boolean {
  const p = payload as { patientId?: unknown; createdAt?: unknown } | null;
  if (typeof p?.patientId !== 'string') return false;
  const placeholder = scrubbedUpsertPayload(
    p.patientId,
    typeof p.createdAt === 'string' ? p.createdAt : undefined,
  );
  return canonicalJson(payload) === canonicalJson(placeholder);
}

type ErasePayload = LedgerOpPayloadMap['patient.erased'];
type ScrubbedOpIdentity = Pick<ChainedOp, 'id' | 'hash' | 'prevHash'>;

/** Whether an erase pins this exact original op and its link. */
export function hasPatientScrubLink(erase: ErasePayload, op: ScrubbedOpIdentity): boolean {
  const link = erase.scrubbedOpLinks?.[op.id];
  return link !== undefined && link.hash === op.hash && link.prevHash === op.prevHash;
}

/** Match a verified erase against a placeholder. The caller must authenticate the erase's author. */
export async function matchesPatientScrub(
  erase: ErasePayload,
  op: ScrubbedOpIdentity & Pick<ChainedOp, 'type' | 'payload'>,
): Promise<boolean> {
  return (
    op.type === 'patient.upserted' &&
    hasPatientScrubLink(erase, op) &&
    (op.payload as { patientId?: string } | null)?.patientId === erase.patientId &&
    isScrubPlaceholder(op.payload) &&
    (await sha256Hex(canonicalJson(op.payload))) === erase.scrubbedOps[op.id]
  );
}
