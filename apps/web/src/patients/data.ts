import {
  generateUlid,
  type LedgerOpPayloadMap,
  PATIENT_ID_PREFIX,
  type PatientConsentKind,
  type PatientDetails,
} from '@dawa/core';
import { deskContext } from '../wholesale/ledger-ctx.js';

/**
 * Patient writes for the screens (PT1). Every change is a command on the ledger, issued as the
 * signed-in user; the command bus decides whether they may (permissions, consent, erased records).
 */

export function newPatientId(): string {
  return `${PATIENT_ID_PREFIX}${generateUlid()}`;
}

/** Add a patient by name and phone: all the counter needs (`patients.lookup`). */
export async function addPatientBasics(input: {
  name: string;
  phoneE164: string | null;
}): Promise<string> {
  const { handle, ctx } = await deskContext();
  const patientId = newPatientId();
  await handle.bus.dispatch(
    {
      type: 'patient.upserted',
      payload: {
        patientId,
        createdAt: new Date().toISOString(),
        fields: { name: input.name.trim(), phone: input.phoneE164 },
      },
    },
    ctx,
  );
  return patientId;
}

export async function savePatientFields(
  patientId: string,
  fields: LedgerOpPayloadMap['patient.upserted']['fields'],
): Promise<void> {
  if (Object.keys(fields).length === 0) return;
  const { handle, ctx } = await deskContext();
  await handle.bus.dispatch(
    {
      type: 'patient.upserted',
      payload: { patientId, fields },
    },
    ctx,
  );
}

export async function recordConsent(
  patientId: string,
  kind: PatientConsentKind,
  granted: boolean,
  how: 'verbal' | 'written' | 'on_screen',
): Promise<void> {
  const { handle, ctx } = await deskContext();
  await handle.bus.dispatch(
    {
      type: 'patient.consent_recorded',
      payload: { patientId, kind, granted, how, recordedAt: new Date().toISOString() },
    },
    ctx,
  );
}

export async function recordContact(
  patientId: string,
  channel: 'whatsapp' | 'sms',
  templateId: string,
): Promise<void> {
  const { handle, ctx } = await deskContext();
  await handle.bus.dispatch(
    {
      type: 'patient.contacted',
      payload: { patientId, channel, templateId, at: new Date().toISOString() },
    },
    ctx,
  );
}

export async function erasePatient(
  patientId: string,
  basis: 'patient_request' | 'consent_withdrawn' | 'other',
  approverUserId: string | null,
): Promise<void> {
  const { handle, ctx } = await deskContext(approverUserId ? { approverUserId } : {});
  await handle.bus.dispatch(
    {
      type: 'patient.erased',
      payload: { patientId, erasedAt: new Date().toISOString(), basis, scrubbedOps: {} },
    },
    ctx,
  );
}

/** "12/03/2026 14:05" in Kampala time. */
export function formatWhen(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', {
    timeZone: 'Africa/Kampala',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function todayIsoKampala(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Kampala' });
}

export type { PatientDetails };
