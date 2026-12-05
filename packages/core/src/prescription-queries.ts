import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { loadRoleTable, loadUser, PermissionDeniedError } from './authorization.js';
import type { CommandBus, CommandContext } from './command-bus.js';
import type { LedgerOpPayloadMap } from './ops.js';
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

/**
 * Records a prescription and its photo **in one transaction**: the photo is written inside the op's
 * own transaction (after the permission check, before the guards), so a refused or failed record
 * leaves no photo behind. `payload.imageSha256` is set here from the photo.
 */
export async function recordPrescription(
  bus: CommandBus,
  ctx: CommandContext,
  payload: Omit<LedgerOpPayloadMap['prescription.recorded'], 'imageSha256'>,
  jpegBase64: string | null,
): Promise<string | null> {
  let sha: string | null = null;
  if (jpegBase64 !== null) {
    if (!looksLikeJpegBase64(jpegBase64) || jpegBase64.length > MAX_PRESCRIPTION_IMAGE_B64) {
      throw new Error('The prescription photo is not a usable JPEG.');
    }
    sha = await sha256Hex(jpegBase64);
  }
  const at = new Date(ctx.nowMs ?? Date.now()).toISOString();
  await bus.dispatch(
    { type: 'prescription.recorded', payload: { ...payload, imageSha256: sha } },
    ctx,
    jpegBase64 === null
      ? undefined
      : async (trx) => {
          await trx
            .insertInto('prescription_images')
            .values({ sha256: sha as string, jpeg_b64: jpegBase64, created_at: at })
            .onConflict((oc) => oc.column('sha256').doNothing())
            .execute();
        },
  );
  return sha;
}

/** A photo younger than this is never swept: a record is written in the same transaction as its photo, so a young orphan is a crash in progress, not a leak. */
export const ORPHAN_IMAGE_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes photos nothing refers to (left by a crash between writing and recording, or by an older
 * build). Run at start-up. Photos are not in the ledger, so a deleted one cannot be rebuilt: this is
 * deliberately hard to trigger by mistake.
 *
 * - It never touches a photo younger than `ORPHAN_IMAGE_GRACE_MS`.
 * - It checks against the **ops** as well as the `prescriptions` projection: a photo named by any
 *   `prescription.recorded` op is kept even if the projection lost its row.
 * - It does nothing at all while the projection has fewer prescriptions than the ledger has
 *   `prescription.recorded` ops (a failed or partial rebuild): nothing is deleted on a doubtful read.
 *
 * Returns how many photos it removed.
 */
// Safety: the count check and the DELETE are separate statements, not one transaction, and that is
// safe only because of the op-name check: a photo is inserted in the SAME transaction as the
// `prescription.recorded` op that names it, so a recording in progress or a rebuild running at the
// same time can never make a named photo look unreferenced. Do not weaken that check.
export async function sweepOrphanPrescriptionImages(
  db: Db,
  nowMs: number = Date.now(),
): Promise<number> {
  const recorded = await sql<{ n: number }>`
    SELECT COUNT(*) AS n FROM ops WHERE type = 'prescription.recorded'
  `.execute(db);
  const projected = await sql<{ n: number }>`SELECT COUNT(*) AS n FROM prescriptions`.execute(db);
  if ((projected.rows[0]?.n ?? 0) < (recorded.rows[0]?.n ?? 0)) return 0;
  const cutoff = new Date(nowMs - ORPHAN_IMAGE_GRACE_MS).toISOString();
  const r = await sql`
    DELETE FROM prescription_images
    WHERE created_at < ${cutoff}
      AND sha256 NOT IN (SELECT image_sha256 FROM prescriptions WHERE image_sha256 IS NOT NULL)
      AND sha256 NOT IN (
        SELECT json_extract(payload, '$.imageSha256') FROM ops
        WHERE type = 'prescription.recorded' AND json_extract(payload, '$.imageSha256') IS NOT NULL
      )
  `.execute(db);
  return Number(r.numAffectedRows ?? 0);
}

/**
 * The stored photo of a prescription, for the pharmacist to look at. Needs `patients.view`, and
 * writes a `patient.accessed` op (scope `prescriptions`) first: the photo is the whole prescription.
 */
export async function viewPrescriptionImage(
  bus: CommandBus,
  db: Db,
  ctx: CommandContext,
  prescriptionId: string,
): Promise<string | null> {
  await need(db, ctx.actorUserId, 'patients.view');
  const rx = await db
    .selectFrom('prescriptions')
    .select(['patient_id', 'image_sha256'])
    .where('id', '=', prescriptionId)
    .executeTakeFirst();
  if (!rx?.image_sha256) return null;
  if (rx.patient_id) {
    await bus.dispatch(
      {
        type: 'patient.accessed',
        payload: {
          patientId: rx.patient_id,
          scope: 'prescriptions',
          at: new Date(ctx.nowMs ?? Date.now()).toISOString(),
        },
      },
      ctx,
    );
  }
  const img = await db
    .selectFrom('prescription_images')
    .select('jpeg_b64')
    .where('sha256', '=', rx.image_sha256)
    .executeTakeFirst();
  return img?.jpeg_b64 ?? null;
}

export interface SimilarPrescription {
  id: string;
  rxDate: string | null;
  prescriberName: string | null;
  timesDispensed: number;
  repeatsAllowed: number;
  status: string;
  /** Why it looks like the same paper. */
  reasons: string[];
}

const norm = (v: string | null | undefined): string =>
  (v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Letters and digits only, lower case: "Co-Artem", "co artem" and "COARTEM" are one word. */
const squash = (v: string): string => norm(v).replace(/[^a-z0-9]/g, '');

function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const v = Math.min(
        (prev[j] ?? 0) + 1,
        (cur[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      cur.push(v);
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > limit) return limit + 1;
    prev = cur;
  }
  return prev[b.length] ?? limit + 1;
}

/**
 * Do two drug names look like the same medicine misspelled ("Amoxicilin" and "Amoxicillin")? Strict,
 * because a wrong yes can read as "already supplied" and turn away a different medicine:
 * - letters and digits only, lower case, then equal, or
 * - **one** edit at most, only for names of 7 or more letters (shorter names, and any name with a
 *   digit, must match exactly), and
 * - the first three letters must be identical, and the last letter too (or one name is the other
 *   plus one letter at the end: "Paracetamole").
 * So Amoxicillin/Ampicillin, Prednisone/Prednisolone, Nifedipine/Nimodipine, Cloxacillin/
 * Dicloxacillin and Omeprazole/Esomeprazole are different medicines. Advice only: nothing is merged
 * or blocked on it.
 */
export function sameDrugName(a: string, b: string): boolean {
  const x = squash(a);
  const y = squash(b);
  if (x === '' || y === '') return false;
  if (x === y) return true;
  if (Math.min(x.length, y.length) < 7) return false;
  if (/\d/.test(x) || /\d/.test(y)) return false;
  if (x.slice(0, 3) !== y.slice(0, 3)) return false;
  if (editDistance(x, y, 1) > 1) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  const extendsByOneAtEnd = long.length === short.length + 1 && long.startsWith(short);
  return x.slice(-1) === y.slice(-1) || extendsByOneAtEnd;
}

/**
 * Prescriptions this patient already has that look like the one being recorded: the same date and
 * prescriber, or the same medicines. The software cannot know a paper was supplied before unless it
 * has seen it, so this is the only warning it can give for "not already fully dispensed". Needs
 * `patients.view`.
 */
export async function findSimilarPrescriptions(
  db: Db,
  actorUserId: string | null | undefined,
  probe: {
    patientId: string;
    rxDate: string | null;
    prescriberName: string;
    drugs: readonly string[];
  },
): Promise<SimilarPrescription[]> {
  await need(db, actorUserId, 'patients.view');
  const existing = await readPrescriptions(db, 'patient_id', probe.patientId);
  const wanted = new Set(probe.drugs.map(norm).filter((d) => d !== ''));
  const out: SimilarPrescription[] = [];
  for (const r of existing) {
    const reasons: string[] = [];
    if (
      probe.rxDate &&
      r.rxDate === probe.rxDate &&
      norm(r.prescriberName) === norm(probe.prescriberName) &&
      norm(probe.prescriberName) !== ''
    ) {
      reasons.push('same date and prescriber');
    }
    const have = r.items.map((i) => i.drug);
    const overlap = [...wanted].filter((d) => have.some((h) => sameDrugName(h, d)));
    if (wanted.size > 0 && overlap.length === wanted.size) reasons.push('same medicines');
    if (reasons.length > 0) {
      out.push({
        id: r.id,
        rxDate: r.rxDate,
        prescriberName: r.prescriberName,
        timesDispensed: r.timesDispensed,
        repeatsAllowed: r.repeatsAllowed,
        status: r.status,
        reasons,
      });
    }
  }
  return out;
}

/** The photo of a recorded prescription WITHOUT an audit op. Internal and tests only: the screens use `viewPrescriptionImage`. */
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
