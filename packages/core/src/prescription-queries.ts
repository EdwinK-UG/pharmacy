import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { loadRoleTable, loadUser, PermissionDeniedError } from './authorization.js';
import type { CommandBus, CommandContext } from './command-bus.js';
import { sha256Hex } from './hash-chain.js';
import { PERMISSION_LABELS, roleCan, type Permission } from './permissions.js';

type Db = Kysely<LedgerDatabase>;

/**
 * Prescriptions and their photos (PT1 part B, ADR-024). As for patients, reads do not pass through
 * the command bus, so each reader checks the permission itself. Saving needs `patients.edit`;
 * reading needs `patients.view`, and listing a patient's prescriptions writes a `patient.accessed`
 * op first (they name the medicines a person takes).
 */

async function need(db: Db, actorUserId: string | null | undefined, p: Permission): Promise<void> {
  const anyUser = await db.selectFrom('users').select('id').limit(1).executeTakeFirst();
  if (!anyUser) return;
  const actor = actorUserId ? await loadUser(db as never, actorUserId) : null;
  if (!actor || !actor.active) {
    throw new PermissionDeniedError('unknown_actor', 'Sign in to open prescriptions');
  }
  if (roleCan(await loadRoleTable(db), actor.role, p)) return;
  throw new PermissionDeniedError(
    'denied',
    `${actor.displayName} is not allowed to: ${PERMISSION_LABELS[p]}`,
    p,
  );
}

/** A resized JPEG as base64 is a few hundred KB; anything near this is not a prescription photo. */
export const MAX_PRESCRIPTION_IMAGE_B64 = 4_000_000;

function looksLikeJpegBase64(b64: string): boolean {
  // /9j/ is the base64 of the JPEG start-of-image bytes FF D8 FF.
  return /^[A-Za-z0-9+/]+={0,2}$/.test(b64) && b64.startsWith('/9j/');
}

/** Stores the photo and returns its SHA-256 (the name `prescription.recorded` refers to). Needs `patients.edit`. */
export async function storePrescriptionImage(
  db: Db,
  actorUserId: string | null | undefined,
  jpegBase64: string,
  nowIso: string = new Date().toISOString(),
): Promise<string> {
  await need(db, actorUserId, 'patients.edit');
  if (!looksLikeJpegBase64(jpegBase64) || jpegBase64.length > MAX_PRESCRIPTION_IMAGE_B64) {
    throw new Error('The prescription photo is not a usable JPEG.');
  }
  const sha = await sha256Hex(jpegBase64);
  await db
    .insertInto('prescription_images')
    .values({ sha256: sha, jpeg_b64: jpegBase64, created_at: nowIso })
    .onConflict((oc) => oc.column('sha256').doNothing())
    .execute();
  return sha;
}

/** The photo of a recorded prescription. Needs `patients.view`. */
export async function loadPrescriptionImage(
  db: Db,
  actorUserId: string | null | undefined,
  sha256: string,
): Promise<string | null> {
  await need(db, actorUserId, 'patients.view');
  const r = await db
    .selectFrom('prescription_images')
    .select('jpeg_b64')
    .where('sha256', '=', sha256)
    .executeTakeFirst();
  return r?.jpeg_b64 ?? null;
}

export interface StoredPrescription {
  id: string;
  patientId: string | null;
  recordedAt: string;
  source: string;
  imageSha256: string | null;
  rxDate: string | null;
  prescriberName: string | null;
  patientName: string | null;
  repeatsAllowed: number;
  repeatIntervalDays: number | null;
  timesDispensed: number;
  status: string;
  retainUntil: string;
  items: Array<{
    drug: string;
    strength: string | null;
    form: string | null;
    dose: string | null;
    frequency: string | null;
    duration: string | null;
    quantity: number | null;
    productId: string | null;
  }>;
}

/** A patient's prescriptions, newest first. Needs `patients.view`; the opening is recorded. */
export async function openPatientPrescriptions(
  bus: CommandBus,
  db: Db,
  ctx: CommandContext,
  patientId: string,
): Promise<StoredPrescription[]> {
  await need(db, ctx.actorUserId, 'patients.view');
  await bus.dispatch(
    {
      type: 'patient.accessed',
      payload: {
        patientId,
        scope: 'prescriptions',
        at: new Date(ctx.nowMs ?? Date.now()).toISOString(),
      },
    },
    ctx,
  );
  return readPrescriptions(db, 'patient_id', patientId);
}

/** One prescription by id (to put its items in a cart). Needs `patients.view`. */
export async function loadPrescription(
  db: Db,
  actorUserId: string | null | undefined,
  prescriptionId: string,
): Promise<StoredPrescription | null> {
  await need(db, actorUserId, 'patients.view');
  return (await readPrescriptions(db, 'id', prescriptionId))[0] ?? null;
}

async function readPrescriptions(
  db: Db,
  by: 'patient_id' | 'id',
  value: string,
): Promise<StoredPrescription[]> {
  const rows = await db
    .selectFrom('prescriptions')
    .selectAll()
    .where(by, '=', value)
    .orderBy('recorded_at', 'desc')
    .limit(100)
    .execute();
  if (rows.length === 0) return [];
  const items = await db
    .selectFrom('prescription_items')
    .selectAll()
    .where(
      'prescription_id',
      'in',
      rows.map((r) => r.id),
    )
    .orderBy('line_no')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    patientId: r.patient_id,
    recordedAt: r.recorded_at,
    source: r.source,
    imageSha256: r.image_sha256,
    rxDate: r.rx_date,
    prescriberName: r.prescriber_name,
    patientName: r.patient_name,
    repeatsAllowed: r.repeats_allowed,
    repeatIntervalDays: r.repeat_interval_days,
    timesDispensed: r.times_dispensed,
    status: r.status,
    retainUntil: r.retain_until,
    items: items
      .filter((i) => i.prescription_id === r.id)
      .map((i) => ({
        drug: i.drug,
        strength: i.strength,
        form: i.form,
        dose: i.dose,
        frequency: i.frequency,
        duration: i.duration,
        quantity: i.quantity,
        productId: i.product_id,
      })),
  }));
}

/** How many prescription records an erasure of this patient keeps, and until when. Needs `patients.view`. */
export async function retainedPrescriptionNotice(
  db: Db,
  actorUserId: string | null | undefined,
  patientId: string,
): Promise<{ count: number; until: string | null }> {
  await need(db, actorUserId, 'patients.view');
  const rows = await db
    .selectFrom('prescriptions')
    .select('retain_until')
    .where('patient_id', '=', patientId)
    .execute();
  const until =
    rows
      .map((r) => r.retain_until)
      .sort()
      .pop() ?? null;
  return { count: rows.length, until };
}
