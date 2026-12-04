import type { LedgerDatabase, PatientsTable } from '@dawa/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import { loadRoleTable, loadUser, PermissionDeniedError } from './authorization.js';
import type { CommandBus, CommandContext } from './command-bus.js';
import { PERMISSION_LABELS, roleCan, type Permission } from './permissions.js';
import { normaliseSearchName } from './patients.js';
import { phoneSearchDigits } from './phone.js';

type Db = Kysely<LedgerDatabase> | Transaction<LedgerDatabase>;

/**
 * Reading patients (PT1, ADR-024). Reads do not go through the command bus, so each reader here
 * checks the permission itself: who may look at what is decided in the core, not by the screen.
 *
 * - `patients.lookup` (cashier, dispenser): name and phone only. `searchPatients` never selects a
 *   health column.
 * - `patients.view` (owner, pharmacist): the full record and the purchase history. Opening either
 *   goes through `openPatientDetails` / `openPatientHistory`, which write the `patient.accessed`
 *   op FIRST: if the access cannot be recorded, nothing is shown.
 */

/** Everything a lookup user may see. No date of birth, no health, no consent detail. */
export interface PatientListRow {
  id: string;
  name: string;
  phone: string | null;
  active: boolean;
  consentContact: boolean;
  /** Whether the patient agreed to online reading of their prescriptions (a consent flag, not health data). */
  consentCloudReading: boolean;
  lastContactedAt: string | null;
  erased: boolean;
}

export interface PatientDetails extends PatientListRow {
  sex: string | null;
  dateOfBirth: string | null;
  dobApproximate: boolean;
  address: string | null;
  allergiesText: string | null;
  allergyClasses: string[];
  chronicConditions: string | null;
  notes: string | null;
  consents: Record<
    'records' | 'contact' | 'cloud_reading',
    { granted: boolean; at: string | null; byUserId: string | null }
  >;
  createdAt: string;
  createdBy: string | null;
}

async function requirePermission(
  db: Db,
  actorUserId: string | null | undefined,
  anyOf: readonly Permission[],
): Promise<void> {
  const anyUser = await db.selectFrom('users').select('id').limit(1).executeTakeFirst();
  if (!anyUser) return; // a brand-new ledger is open, as the command bus is (ADR-009)
  const actor = actorUserId ? await loadUser(db as Transaction<LedgerDatabase>, actorUserId) : null;
  if (!actor || !actor.active) {
    throw new PermissionDeniedError('unknown_actor', 'Sign in to open patient records');
  }
  const table = await loadRoleTable(db);
  if (anyOf.some((p) => roleCan(table, actor.role, p))) return;
  const first = anyOf[0] as Permission;
  throw new PermissionDeniedError(
    'denied',
    `${actor.displayName} is not allowed to: ${PERMISSION_LABELS[first]}`,
    first,
  );
}

function toListRow(
  r: Pick<
    PatientsTable,
    | 'id'
    | 'name'
    | 'phone'
    | 'active'
    | 'consent_contact'
    | 'consent_cloud_reading'
    | 'last_contacted_at'
    | 'erased_at'
  >,
): PatientListRow {
  return {
    id: r.id,
    name: r.name,
    phone: r.phone,
    active: r.active === 1,
    consentContact: r.consent_contact === 1,
    consentCloudReading: r.consent_cloud_reading === 1,
    lastContactedAt: r.last_contacted_at,
    erased: r.erased_at !== null,
  };
}

/**
 * Find patients by name (start of the name or of any word in it) or by phone (digits typed from
 * the start of the number, with or without the leading 0 or +256). Name and phone only.
 */
export async function searchPatients(
  db: Db,
  actorUserId: string | null | undefined,
  query: string,
  opts: { limit?: number; includeInactive?: boolean } = {},
): Promise<PatientListRow[]> {
  await requirePermission(db, actorUserId, ['patients.lookup', 'patients.view']);
  const limit = Math.min(Math.max(opts.limit ?? 25, 1), 200);
  const q = normaliseSearchName(query);
  const digits = query.replace(/\D/g, '');
  const cols = [
    'id',
    'name',
    'phone',
    'active',
    'consent_contact',
    'consent_cloud_reading',
    'last_contacted_at',
    'erased_at',
  ] as const;
  const base = () => {
    let sel = db.selectFrom('patients').select(cols).where('erased_at', 'is', null);
    if (!opts.includeInactive) sel = sel.where('active', '=', 1);
    return sel;
  };
  if (q === '') {
    return (await base().orderBy('name_search', 'asc').limit(limit).execute()).map(toListRow);
  }
  // GLOB is case-sensitive, so it can use the BINARY indexes (`name_search` is already lower case,
  // `phone_search` is digits). Its special characters are made literal with a one-character class.
  const lit = q.replace(/[*?[\]]/g, (c) => `[${c}]`);
  const phoneDigits = digits.length >= 3 ? phoneSearchDigits(query) : '';
  const found = new Map<string, PatientListRow>();
  const add = (rows: Parameters<typeof toListRow>[0][]) => {
    for (const r of rows) if (!found.has(r.id)) found.set(r.id, toListRow(r));
  };
  // 1. Fast arms, index range scans: the start of the name, the start of the phone number.
  add(
    await base()
      .where(sql<boolean>`name_search GLOB ${`${lit}*`}`)
      .orderBy('name_search', 'asc')
      .limit(limit)
      .execute(),
  );
  if (phoneDigits !== '' && found.size < limit) {
    add(
      await base()
        .where(sql<boolean>`phone_search GLOB ${`${phoneDigits}*`}`)
        .orderBy('phone_search', 'asc')
        .limit(limit)
        .execute(),
    );
  }
  // 2. Slower arms (any later word; the END of a number), only if the fast ones did not fill the list.
  if (found.size < limit) {
    add(
      await base()
        .where(sql<boolean>`name_search GLOB ${`* ${lit}*`}`)
        .orderBy('name_search', 'asc')
        .limit(limit)
        .execute(),
    );
  }
  if (phoneDigits.length >= 4 && found.size < limit) {
    add(
      await base()
        .where(sql<boolean>`phone_search GLOB ${`*${phoneDigits}`}`)
        .limit(limit)
        .execute(),
    );
  }
  return [...found.values()]
    .sort((x, y) => normaliseSearchName(x.name).localeCompare(normaliseSearchName(y.name)))
    .slice(0, limit);
}

/** Name and phone for one patient (the Sell customer bar). */
export async function loadPatientRow(
  db: Db,
  actorUserId: string | null | undefined,
  patientId: string,
): Promise<PatientListRow | null> {
  await requirePermission(db, actorUserId, ['patients.lookup', 'patients.view']);
  const r = await db
    .selectFrom('patients')
    .select([
      'id',
      'name',
      'phone',
      'active',
      'consent_contact',
      'consent_cloud_reading',
      'last_contacted_at',
      'erased_at',
    ])
    .where('id', '=', patientId)
    .executeTakeFirst();
  return r ? toListRow(r) : null;
}

/** Whether a phone number already belongs to a live patient (a family may share one: a warning, not a block). */
export async function findPatientsByPhone(
  db: Db,
  actorUserId: string | null | undefined,
  e164: string,
): Promise<PatientListRow[]> {
  await requirePermission(db, actorUserId, ['patients.lookup', 'patients.view']);
  const rows = await db
    .selectFrom('patients')
    .select([
      'id',
      'name',
      'phone',
      'active',
      'consent_contact',
      'consent_cloud_reading',
      'last_contacted_at',
      'erased_at',
    ])
    .where('phone', '=', e164)
    .where('erased_at', 'is', null)
    .execute();
  return rows.map(toListRow);
}

/** The full record, WITHOUT writing the access op. Only `openPatientDetails` and edits use it. */
async function readDetails(db: Db, patientId: string): Promise<PatientDetails | null> {
  const r = await db
    .selectFrom('patients')
    .selectAll()
    .where('id', '=', patientId)
    .executeTakeFirst();
  if (!r) return null;
  let classes: string[] = [];
  try {
    classes = (JSON.parse(r.allergy_classes) as unknown[]).filter(
      (x): x is string => typeof x === 'string',
    );
  } catch {
    classes = [];
  }
  return {
    ...toListRow(r),
    sex: r.sex,
    dateOfBirth: r.date_of_birth,
    dobApproximate: r.dob_approximate === 1,
    address: r.address,
    allergiesText: r.allergies_text,
    allergyClasses: classes,
    chronicConditions: r.chronic_conditions,
    notes: r.notes,
    consents: {
      records: {
        granted: r.consent_records === 1,
        at: r.consent_records_at,
        byUserId: r.consent_records_by,
      },
      contact: {
        granted: r.consent_contact === 1,
        at: r.consent_contact_at,
        byUserId: r.consent_contact_by,
      },
      cloud_reading: {
        granted: r.consent_cloud_reading === 1,
        at: r.consent_cloud_reading_at,
        byUserId: r.consent_cloud_reading_by,
      },
    },
    createdAt: r.created_at,
    createdBy: r.created_by,
  };
}

/**
 * Opens a patient's health details. Needs `patients.view`. The `patient.accessed` op is written
 * first, in its own transaction; if it fails (no permission, erased patient) the details are not
 * read.
 */
export async function openPatientDetails(
  bus: CommandBus,
  db: Kysely<LedgerDatabase>,
  ctx: CommandContext,
  patientId: string,
): Promise<PatientDetails | null> {
  await requirePermission(db, ctx.actorUserId, ['patients.view']);
  const exists = await db
    .selectFrom('patients')
    .select('id')
    .where('id', '=', patientId)
    .executeTakeFirst();
  if (!exists) return null;
  await bus.dispatch(
    {
      type: 'patient.accessed',
      payload: {
        patientId,
        scope: 'health',
        at: new Date(ctx.nowMs ?? Date.now()).toISOString(),
      },
    },
    ctx,
  );
  return readDetails(db, patientId);
}

/** Reads the record again after the person's own edit, without logging a second "view". */
export async function reloadPatientDetails(
  db: Kysely<LedgerDatabase>,
  actorUserId: string | null | undefined,
  patientId: string,
): Promise<PatientDetails | null> {
  await requirePermission(db, actorUserId, ['patients.view']);
  return readDetails(db, patientId);
}

export interface PatientPurchase {
  saleId: string;
  number: string;
  createdAt: string;
  status: string;
  totalUgx: number;
  lines: Array<{ productName: string; qty: number; unitLevel: string }>;
}

/** Purchase history. Needs `patients.view` (what a person bought can say what they are treated for). */
export async function openPatientHistory(
  bus: CommandBus,
  db: Kysely<LedgerDatabase>,
  ctx: CommandContext,
  patientId: string,
  limit = 50,
): Promise<PatientPurchase[]> {
  await requirePermission(db, ctx.actorUserId, ['patients.view']);
  await bus.dispatch(
    {
      type: 'patient.accessed',
      payload: {
        patientId,
        scope: 'history',
        at: new Date(ctx.nowMs ?? Date.now()).toISOString(),
      },
    },
    ctx,
  );
  const sales = await db
    .selectFrom('sales')
    .select(['id', 'number', 'created_at', 'status', 'total'])
    .where('patient_id', '=', patientId)
    .orderBy('created_at', 'desc')
    .limit(Math.min(Math.max(limit, 1), 200))
    .execute();
  if (sales.length === 0) return [];
  const lines = await db
    .selectFrom('sale_lines as l')
    .innerJoin('products as p', 'p.id', 'l.product_id')
    .select(['l.sale_id', 'p.brand_name', 'l.qty', 'l.unit_level'])
    .where(
      'l.sale_id',
      'in',
      sales.map((s) => s.id),
    )
    .execute();
  const bySale = new Map<string, PatientPurchase['lines']>();
  for (const l of lines) {
    const list = bySale.get(l.sale_id) ?? [];
    list.push({ productName: l.brand_name, qty: l.qty, unitLevel: l.unit_level });
    bySale.set(l.sale_id, list);
  }
  return sales.map((s) => ({
    saleId: s.id,
    number: s.number,
    createdAt: s.created_at,
    status: s.status,
    totalUgx: s.total,
    lines: bySale.get(s.id) ?? [],
  }));
}

/** Allergy tag suggestions: the therapeutic classes already in the catalogue (no class list is invented). */
export async function suggestAllergyClasses(db: Db): Promise<string[]> {
  const rows = await db
    .selectFrom('products')
    .select('therapeutic_class')
    .distinct()
    .where('therapeutic_class', 'is not', null)
    .execute();
  return rows
    .map((r) => (r.therapeutic_class ?? '').trim())
    .filter((c) => c !== '')
    .sort((a, b) => a.localeCompare(b));
}

/** Contact history for one patient (who, when, how; never the message). Needs `patients.view`. */
export async function loadPatientContacts(
  db: Db,
  actorUserId: string | null | undefined,
  patientId: string,
): Promise<Array<{ channel: string; templateId: string; byUserId: string; at: string }>> {
  await requirePermission(db, actorUserId, ['patients.view']);
  const rows = await db
    .selectFrom('patient_contacts')
    .select(['channel', 'template_id', 'by_user_id', 'at'])
    .where('patient_id', '=', patientId)
    .orderBy('at', 'desc')
    .limit(50)
    .execute();
  return rows.map((r) => ({
    channel: r.channel,
    templateId: r.template_id,
    byUserId: r.by_user_id,
    at: r.at,
  }));
}

/**
 * Whether the patient's consent to online reading of their prescriptions is on file RIGHT NOW (read
 * from the ledger, not from anything the screen cached) and the record is not erased. The online
 * reader is called only after this says yes, and again after the answer comes back (ADR-024 section
 * 9). Needs `patients.lookup` or `patients.view`.
 */
export async function readCloudReadingConsent(
  db: Db,
  actorUserId: string | null | undefined,
  patientId: string,
): Promise<boolean> {
  await requirePermission(db, actorUserId, ['patients.lookup', 'patients.view']);
  const r = await db
    .selectFrom('patients')
    .select(['consent_cloud_reading', 'erased_at'])
    .where('id', '=', patientId)
    .executeTakeFirst();
  return r !== undefined && r.consent_cloud_reading === 1 && r.erased_at === null;
}
