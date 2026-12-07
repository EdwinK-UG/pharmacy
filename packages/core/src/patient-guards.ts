import type { LedgerDatabase } from '@dawa/db';
import { sql, type Transaction } from 'kysely';
import { PermissionDeniedError } from './authorization.js';
import { canonicalJson } from './canonical.js';
import { isSystemPrincipal } from './permissions.js';
import { computeOpHash, sha256Hex } from './hash-chain.js';
import type { LedgerOpPayloadMap, LedgerOpType } from './ops.js';
import {
  healthFieldsIn,
  isScrubPlaceholder,
  matchesPatientScrub,
  scrubbedUpsertPayload,
} from './patients.js';
import { rowToOp } from './projections.js';

type Trx = Transaction<LedgerDatabase>;

/** A patient command that the current record does not allow (the message is shown to staff). */
export class PatientStateError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'unknown_patient'
      | 'erased'
      | 'name_required'
      | 'consent_required'
      | 'contact_consent_required'
      | 'no_phone'
      | 'cloud_consent_required'
      | 'image_missing'
      | 'unknown_prescription'
      | 'fully_dispensed'
      | 'already_exists',
  ) {
    super(message);
    this.name = 'PatientStateError';
  }
}

function hasValue(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

/**
 * Validates the patient ops against the stored record, inside the dispatch transaction (PT1,
 * ADR-024). This is the command layer, so the rules hold whatever the UI does:
 *
 * - a new patient needs a name;
 * - an erased patient takes nothing further (no data, consent, contact or access);
 * - **health fields can only be saved with the "keep records" consent on file** (clearing one is
 *   always allowed: a withdrawal must be able to remove what was kept);
 * - a contact is only recorded if the contact consent is on file and there is a number;
 * - an erase lists the earlier ops it scrubs, chaining their placeholder digests and verified
 *   original links.
 *
 * Returns the payload to store (only an erase changes it).
 */
export async function guardPatientOp<T extends LedgerOpType>(
  trx: Trx,
  type: T,
  payload: LedgerOpPayloadMap[T],
  actorUserId: string,
  trustedEraseAuthors: () => Promise<readonly string[]>,
): Promise<LedgerOpPayloadMap[T]> {
  switch (type) {
    case 'patient.upserted': {
      const p = payload as LedgerOpPayloadMap['patient.upserted'];
      const row = await trx
        .selectFrom('patients')
        .select(['erased_at', 'consent_records'])
        .where('id', '=', p.patientId)
        .executeTakeFirst();
      if (row?.erased_at) {
        throw new PatientStateError('This patient record was erased and cannot change.', 'erased');
      }
      if (row && p.createdAt !== undefined) {
        // `createdAt` marks a create, which is all `patients.lookup` allows: it may not be used to
        // rewrite a patient that already exists.
        throw new PatientStateError('This patient already exists.', 'already_exists');
      }
      if (!row && (p.fields.name === undefined || p.fields.name.trim() === '')) {
        throw new PatientStateError('A patient needs a name.', 'name_required');
      }
      const health = healthFieldsIn(p.fields).filter((f) =>
        hasValue((p.fields as Record<string, unknown>)[f]),
      );
      if (health.length > 0 && (!row || row.consent_records !== 1)) {
        throw new PatientStateError(
          "Health details can only be saved after the patient's consent to keep records is recorded.",
          'consent_required',
        );
      }
      return payload;
    }
    case 'patient.consent_recorded':
    case 'patient.accessed': {
      const p = payload as { patientId: string };
      await requireLivePatient(trx, p.patientId);
      return payload;
    }
    case 'patient.contacted': {
      const p = payload as LedgerOpPayloadMap['patient.contacted'];
      const row = await requireLivePatient(trx, p.patientId);
      if (row.consent_contact !== 1) {
        throw new PatientStateError(
          'This patient has not agreed to be contacted by WhatsApp or SMS.',
          'contact_consent_required',
        );
      }
      if (!row.phone) throw new PatientStateError('This patient has no phone number.', 'no_phone');
      return payload;
    }
    case 'patient.erased': {
      const p = payload as LedgerOpPayloadMap['patient.erased'];
      let followUp = false;
      if (isSystemPrincipal(actorUserId)) {
        // Upkeep may only finish an erasure recorded as owed (ADR-024 section 6): by a restore, or
        // by sync when an edit from another device reached an already erased patient (ADR-025).
        // It can never erase a patient on its own initiative.
        const owed = await trx
          .selectFrom('pending_erasures')
          .select('patient_id')
          .where('patient_id', '=', p.patientId)
          .executeTakeFirst();
        if (!owed) {
          throw new PermissionDeniedError(
            'denied',
            'The system principal may only erase a patient that a restore recorded as erased on this computer',
          );
        }
        followUp = true;
      }
      if (followUp) {
        // A follow-up erase of a patient already erased: it scrubs what the first one could not
        // list. Two devices writing one each is harmless (each lists the same placeholders).
        const known = await trx
          .selectFrom('patients')
          .select('id')
          .where('id', '=', p.patientId)
          .executeTakeFirst();
        if (!known) throw new PatientStateError('Unknown patient.', 'unknown_patient');
      } else {
        await requireLivePatient(trx, p.patientId);
      }
      const ops = await trx
        .selectFrom('ops')
        .selectAll()
        .where('type', '=', 'patient.upserted')
        .where(sql<boolean>`json_extract(payload, '$.patientId') = ${p.patientId}`)
        .execute();
      const scrubbedOps = new Map<string, string>();
      const scrubbedOpLinks = new Map<string, { hash: string; prevHash: string }>();
      let priorByOp: Map<string, LedgerOpPayloadMap['patient.erased'][]> | undefined;
      for (const row of ops) {
        const o = rowToOp(row);
        const current = o.payload as { patientId?: string; createdAt?: string };
        if (current.patientId !== p.patientId) continue;
        scrubbedOps.set(
          o.id,
          await sha256Hex(canonicalJson(scrubbedUpsertPayload(p.patientId, current.createdAt))),
        );
        if (isScrubPlaceholder(current)) {
          // Carry an existing pin only from a trusted erase for this exact placeholder. A
          // follow-up must not certify an unvouched or legacy placeholder as original content.
          priorByOp ??= await pinnedPatientErases(trx, p.patientId, await trustedEraseAuthors());
          for (const witness of priorByOp.get(o.id) ?? []) {
            if (await matchesPatientScrub(witness, o)) {
              scrubbedOpLinks.set(o.id, { hash: o.hash, prevHash: o.prevHash });
              break;
            }
          }
        } else if ((await computeOpHash(o)) === o.hash) {
          scrubbedOpLinks.set(o.id, { hash: o.hash, prevHash: o.prevHash });
        }
      }
      return {
        ...p,
        scrubbedOps: Object.fromEntries(scrubbedOps),
        scrubbedOpLinks: Object.fromEntries(scrubbedOpLinks),
      } as LedgerOpPayloadMap[T];
    }
    case 'prescription.recorded': {
      const p = payload as LedgerOpPayloadMap['prescription.recorded'];
      if (p.patientId) {
        const patient = await requireLivePatient(trx, p.patientId);
        if (p.source === 'cloud' && patient.consent_cloud_reading !== 1) {
          throw new PatientStateError(
            "This prescription was read online, but the patient's consent to online reading is not on file.",
            'cloud_consent_required',
          );
        }
      } else if (p.source === 'cloud') {
        throw new PatientStateError(
          'A prescription read online must be linked to a patient who agreed to online reading.',
          'cloud_consent_required',
        );
      }
      if (p.imageSha256) {
        const img = await trx
          .selectFrom('prescription_images')
          .select('sha256')
          .where('sha256', '=', p.imageSha256)
          .executeTakeFirst();
        if (!img) {
          throw new PatientStateError(
            'The prescription photo is not in the image store.',
            'image_missing',
          );
        }
      }
      return payload;
    }
    case 'prescription.items_matched': {
      const p = payload as LedgerOpPayloadMap['prescription.items_matched'];
      const rx = await trx
        .selectFrom('prescriptions')
        .select('id')
        .where('id', '=', p.prescriptionId)
        .executeTakeFirst();
      if (!rx) throw new PatientStateError('Unknown prescription.', 'unknown_prescription');
      for (const m of p.matches) {
        const product = await trx
          .selectFrom('products')
          .select('id')
          .where('id', '=', m.productId)
          .executeTakeFirst();
        if (!product) throw new PatientStateError('Unknown product.', 'unknown_prescription');
      }
      return payload;
    }
    case 'prescription.dispensed': {
      const p = payload as LedgerOpPayloadMap['prescription.dispensed'];
      const rx = await trx
        .selectFrom('prescriptions')
        .select(['status'])
        .where('id', '=', p.prescriptionId)
        .executeTakeFirst();
      if (!rx) throw new PatientStateError('Unknown prescription.', 'unknown_prescription');
      if (rx.status === 'fully_dispensed') {
        throw new PatientStateError(
          'This prescription has already been fully dispensed.',
          'fully_dispensed',
        );
      }
      return payload;
    }
    default:
      return payload;
  }
}

async function pinnedPatientErases(
  trx: Trx,
  patientId: string,
  authors: readonly string[],
): Promise<Map<string, LedgerOpPayloadMap['patient.erased'][]>> {
  const byOp = new Map<string, LedgerOpPayloadMap['patient.erased'][]>();
  if (authors.length === 0) return byOp;
  const rows = await trx
    .selectFrom('ops')
    .selectAll()
    .where('type', '=', 'patient.erased')
    .where('device_id', 'in', authors)
    .where(sql<boolean>`json_extract(payload, '$.patientId') = ${patientId}`)
    .where(sql<boolean>`json_type(payload, '$.scrubbedOpLinks') = 'object'`)
    .execute();
  for (const row of rows) {
    const erase = rowToOp(row);
    if ((await computeOpHash(erase)) !== erase.hash) continue;
    const payload = erase.payload as LedgerOpPayloadMap['patient.erased'];
    for (const opId of Object.keys(payload.scrubbedOpLinks ?? {})) {
      const prior = byOp.get(opId);
      if (prior) prior.push(payload);
      else byOp.set(opId, [payload]);
    }
  }
  return byOp;
}

async function requireLivePatient(
  trx: Trx,
  patientId: string,
): Promise<{ consent_contact: number; phone: string | null; consent_cloud_reading: number }> {
  const row = await trx
    .selectFrom('patients')
    .select(['erased_at', 'consent_contact', 'phone', 'consent_cloud_reading'])
    .where('id', '=', patientId)
    .executeTakeFirst();
  if (!row) throw new PatientStateError('Unknown patient.', 'unknown_patient');
  if (row.erased_at) {
    throw new PatientStateError('This patient record was erased.', 'erased');
  }
  return row;
}
