import type { LedgerDatabase } from '@dawa/db';
import { evaluatePharmacistOnDuty } from '@dawa/rules';
import { sql, type Kysely, type Transaction } from 'kysely';
import { hasUsableCredentialHash } from './credentials.js';
import type { LedgerOpPayloadMap, LedgerOpType } from './ops.js';
import {
  isPermission,
  isRole,
  isSystemPrincipal,
  PASSWORD_ROLES,
  PHARMACIST_ROLES,
  mayChangeSetClass,
  requiredPermissions,
  resolveRolePermissions,
  roleCan,
  roleDecision,
  ROLE_LABELS,
  PERMISSION_LABELS,
  selfTarget,
  SYSTEM_PRINCIPAL_OPS,
  type Permission,
  type PermissionRequirement,
  type Role,
  type RolePermissionSet,
  type RolePermissionTable,
} from './permissions.js';
import { loadSettings, type AppSettings } from './settings.js';
import { findWholesalePriceCuts } from './wholesale-guards.js';

type Trx = Transaction<LedgerDatabase>;

export type PermissionDeniedCode =
  | 'unknown_actor'
  | 'inactive_actor'
  | 'denied'
  | 'approval_required'
  | 'invalid_approver';

/**
 * Thrown by the command bus when the acting user may not issue an op. `approvalPermission` is set
 * when a user with the right permission could approve it: the UI then asks for their PIN and
 * retries with `approverUserId`.
 */
export class PermissionDeniedError extends Error {
  constructor(
    readonly code: PermissionDeniedCode,
    message: string,
    readonly permission: Permission | null = null,
    readonly approvalPermission: Permission | null = null,
    readonly approvalRoles?: readonly Role[],
  ) {
    super(message);
    this.name = 'PermissionDeniedError';
  }
}

/** A guard that is not about who is acting: a user-management rule that would lock people out. */
export class UserRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserRuleError';
  }
}

/** The pharmacist-on-duty rule (owner setting `compliance.pharmacistOnDuty = block`) stopped a sale. */
export class PharmacistRequiredError extends Error {
  constructor(
    message: string,
    readonly cite: string,
  ) {
    super(message);
    this.name = 'PharmacistRequiredError';
  }
}

export interface AuthUser {
  id: string;
  displayName: string;
  role: Role;
  active: boolean;
}

export interface AuthorizationContext {
  actorUserId: string;
  approverUserId?: string | null;
  deviceId: string;
}

export interface AuthorizationResult {
  /** No users exist yet (a brand-new ledger): the first-run setup runs without sign-in. */
  bootstrap: boolean;
  actor: AuthUser | null;
  approver: AuthUser | null;
  table: RolePermissionTable;
  /** True when the actor holds `permission` outright, or the named approver does. */
  holds(permission: Permission): boolean;
}

function toAuthUser(row: {
  id: string;
  display_name: string;
  role: string;
  active: number;
}): AuthUser | null {
  if (!isRole(row.role)) return null;
  return { id: row.id, displayName: row.display_name, role: row.role, active: row.active === 1 };
}

export async function loadUser(trx: Trx, userId: string): Promise<AuthUser | null> {
  const row = await trx
    .selectFrom('users')
    .select(['id', 'display_name', 'role', 'active'])
    .where('id', '=', userId)
    .executeTakeFirst();
  return row ? toAuthUser(row) : null;
}

export async function loadRoleTable(
  trx: Trx | Kysely<LedgerDatabase>,
): Promise<RolePermissionTable> {
  return roleTableFrom(await trx.selectFrom('role_permissions').selectAll().execute());
}

function roleTableFrom(
  rows: ReadonlyArray<{ role: string; allow_json: string; request_json: string }>,
): RolePermissionTable {
  const overrides = new Map<string, RolePermissionSet>();
  for (const r of rows) {
    try {
      const allow = (JSON.parse(r.allow_json) as string[]).filter(isPermission);
      const request = (JSON.parse(r.request_json) as string[]).filter(isPermission);
      overrides.set(r.role, { allow, request });
    } catch {
      // A damaged row falls back to the built-in role.
    }
  }
  return resolveRolePermissions(overrides);
}

/** What `authorizeOp` reads: how many users there are, the role table and the users' rows. */
export interface AuthFacts {
  userCount: number;
  table: RolePermissionTable;
  users: ReadonlyMap<string, AuthUser | null>;
}

/**
 * Reads the users and roles in one round trip (R1-P5: each statement is an IPC hop on the PWA and
 * the desktop): the rows of `userIds` only, or every user when it is not given.
 */
export async function loadAuthFacts(trx: Trx, userIds?: readonly string[]): Promise<AuthFacts> {
  const who = userIds ? sql`WHERE id IN (${sql.join(userIds.map((id) => sql`${id}`))})` : sql``;
  const { rows } = await sql<{
    k: 'n' | 'role' | 'user';
    a: string | null;
    b: string | null;
    c: string | null;
    d: number | null;
  }>`
    SELECT 'n' AS k, NULL AS a, NULL AS b, NULL AS c, (SELECT COUNT(*) FROM users) AS d
    UNION ALL
    SELECT 'role', role, allow_json, request_json, NULL FROM role_permissions
    UNION ALL
    SELECT 'user', id, display_name, role, active FROM users ${who}
  `.execute(trx);
  const userCount = Number(rows.find((r) => r.k === 'n')?.d ?? 0);
  const table = roleTableFrom(
    rows
      .filter((r) => r.k === 'role')
      .map((r) => ({ role: r.a ?? '', allow_json: r.b ?? '[]', request_json: r.c ?? '[]' })),
  );
  const users = new Map(
    rows
      .filter((r) => r.k === 'user')
      .map((r) => [
        r.a ?? '',
        toAuthUser({
          id: r.a ?? '',
          display_name: r.b ?? '',
          role: r.c ?? '',
          active: Number(r.d),
        }),
      ]),
  );
  return { userCount, table, users };
}

/**
 * Decides whether `ctx.actorUserId` may issue this op, with `ctx.approverUserId` approving the
 * parts that need it (PLAN §2.1, §13). Runs inside the dispatch transaction, before any other
 * guard. Throws `PermissionDeniedError`; never writes.
 *
 * A ledger with no users at all is brand new (first-run setup, seeding, tests): it is allowed
 * through, but the first user created must be an owner, so the system cannot stay open.
 */
export async function authorizeOp(
  trx: Trx,
  type: LedgerOpType,
  payload: unknown,
  ctx: AuthorizationContext,
  /** Users and roles already read (a replay keeps them until a user or role op changes them). */
  facts?: AuthFacts,
): Promise<AuthorizationResult> {
  const {
    userCount,
    table,
    users: userRows,
  } = facts ?? (await loadAuthFacts(trx, [ctx.actorUserId, ctx.approverUserId ?? ctx.actorUserId]));

  if (userCount === 0) {
    return {
      bootstrap: true,
      actor: null,
      approver: null,
      table,
      holds: () => Boolean(ctx.approverUserId),
    };
  }

  if (isSystemPrincipal(ctx.actorUserId)) {
    // Background upkeep only. Never a sign-in, an approval or anything else (REVIEW_GUIDE §7).
    if (ctx.approverUserId || !SYSTEM_PRINCIPAL_OPS.includes(type)) {
      throw new PermissionDeniedError(
        'denied',
        'The system principal may only do background upkeep: alerts, notifications, backup records and re-applying carried erasures',
      );
    }
    return { bootstrap: false, actor: null, approver: null, table, holds: () => false };
  }

  const actor = userRows.get(ctx.actorUserId) ?? null;
  if (!actor) {
    throw new PermissionDeniedError('unknown_actor', 'Sign in to continue: this user is not known');
  }
  if (!actor.active) {
    throw new PermissionDeniedError('inactive_actor', `${actor.displayName} no longer has access`);
  }

  let approver: AuthUser | null = null;
  if (ctx.approverUserId) {
    approver = userRows.get(ctx.approverUserId) ?? null;
    if (!approver || !approver.active || approver.id === actor.id) {
      throw new PermissionDeniedError(
        'invalid_approver',
        'The approver must be a different, active user',
      );
    }
  }

  // Self-service ops: a user may change their own PIN, preferences and read marks.
  let requirements = requiredPermissions(type, payload);
  const target = selfTarget(type, payload);
  if (target !== null) {
    if (target === actor.id) {
      requirements = requirements.filter(
        (r) => !(type === 'user.credential_set' && r.permission === 'users.manage'),
      );
    } else if (type === 'duty.started') {
      throw new PermissionDeniedError(
        'denied',
        'A pharmacist can only sign in on duty as themselves',
        'duty.sign_in',
      );
    } else if (requirements.every((r) => r.permission !== 'users.manage')) {
      requirements = [
        ...requirements,
        { permission: 'users.manage', reason: 'Act for another user' },
      ];
    }
  }

  // Whether a pack price is a change only matters to someone who may not change prices; for
  // anyone else it reads nothing (pack prices are also checked again on every device, ADR-033).
  const holdsAll = requirements.every(
    (r) => roleDecision(table, actor.role, r.permission) === 'allow',
  );
  if (!(type === 'product_unit.upserted' && holdsAll))
    requirements = await refinePriceRequirements(trx, type, payload, requirements);
  requirements = await refineReleaseRequirements(trx, type, payload, requirements);
  requirements = await refineWholesalePriceRequirements(trx, type, payload, requirements);

  for (const req of requirements) {
    const decision = roleDecision(table, actor.role, req.permission);
    if (decision === 'allow') continue;
    const label = PERMISSION_LABELS[req.permission];
    if (decision === 'needs_approval') {
      if (approver && roleCan(table, approver.role, req.permission)) continue;
      throw new PermissionDeniedError(
        'approval_required',
        approver
          ? `${approver.displayName} (${ROLE_LABELS[approver.role]}) cannot approve: ${label}`
          : `${req.reason}: approval needed. ${ROLE_LABELS[actor.role]} may "${label}" only with an approver`,
        req.permission,
        req.permission,
      );
    }
    throw new PermissionDeniedError(
      'denied',
      `${actor.displayName} (${ROLE_LABELS[actor.role]}) is not allowed to: ${label}`,
      req.permission,
    );
  }

  return {
    bootstrap: false,
    actor,
    approver,
    table,
    holds: (permission) =>
      roleCan(table, actor.role, permission) ||
      (approver !== null && roleCan(table, approver.role, permission)),
  };
}

/**
 * A selling price is only a *change* when the unit already has a different price. Adding a new
 * product or unit at the counter (quick-add, receiving a new item) sets a first price and needs
 * only `catalogue.edit`; changing an existing price, including a GRN markup suggestion the owner
 * accepted, needs `catalogue.price`. Price changes stay in the ledger as business records.
 */
async function refinePriceRequirements(
  trx: Trx,
  type: LedgerOpType,
  payload: unknown,
  requirements: PermissionRequirement[],
): Promise<PermissionRequirement[]> {
  if (type === 'product_unit.upserted') {
    const p = payload as LedgerOpPayloadMap['product_unit.upserted'];
    const existing = await trx
      .selectFrom('product_units')
      .select('sell_price')
      .where('product_id', '=', p.productId)
      .where('level', '=', p.level)
      .executeTakeFirst();
    const isChange = existing !== undefined && existing.sell_price !== p.sellPriceUgx;
    return isChange ? requirements : requirements.filter((r) => r.permission !== 'catalogue.price');
  }
  if (type === 'grn.posted') {
    const p = payload as LedgerOpPayloadMap['grn.posted'];
    for (const line of p.lines) {
      if (line.newSellPriceUgx === undefined || line.newSellPriceUgx === null) continue;
      const existing = await trx
        .selectFrom('product_units')
        .select('sell_price')
        .where('product_id', '=', line.productId)
        .where('level', '=', line.unitLevel)
        .executeTakeFirst();
      if (existing && existing.sell_price !== line.newSellPriceUgx) {
        return [
          ...requirements,
          { permission: 'catalogue.price', reason: 'Accept a new selling price' },
        ];
      }
    }
  }
  return requirements;
}

/**
 * Moving a batch OUT of a blocked status (recalled, quarantined, expired, damaged) back to
 * `available` puts stock the system had stopped selling on the shelf again. That is a patient
 * safety decision, so it needs `stock.release` on top of `stock.adjust`: owner and pharmacist
 * outright, a stock clerk only with an approver, nobody else. Quarantining or recalling a batch
 * stays an ordinary `stock.adjust`.
 */
export const BLOCKED_BATCH_STATUSES: readonly string[] = [
  'recalled',
  'quarantined',
  'expired',
  'damaged',
];

async function refineReleaseRequirements(
  trx: Trx,
  type: LedgerOpType,
  payload: unknown,
  requirements: PermissionRequirement[],
): Promise<PermissionRequirement[]> {
  if (type !== 'batch.status_changed') return requirements;
  const p = payload as LedgerOpPayloadMap['batch.status_changed'];
  if (p.status !== 'available') return requirements;
  const batch = await trx
    .selectFrom('batches')
    .select('status')
    .where('id', '=', p.batchId)
    .executeTakeFirst();
  if (!batch || !BLOCKED_BATCH_STATUSES.includes(batch.status)) return requirements;
  return [
    ...requirements,
    { permission: 'stock.release', reason: `Release a ${batch.status} batch back to sale` },
  ];
}

/**
 * A unit price typed below what the wholesale desk would charge, or below the owner's minimum
 * margin, is a discount by another name (review R4-M1): it needs `sale.discount`, exactly as a
 * discount on the line does, so a sales rep or dispenser asks for a PIN. The prices are read from
 * the ledger (`findWholesalePriceCuts`). Like everything here this runs for a new local invoice
 * only: a synced op or a replay never comes through `authorizeOp`.
 */
async function refineWholesalePriceRequirements(
  trx: Trx,
  type: LedgerOpType,
  payload: unknown,
  requirements: PermissionRequirement[],
): Promise<PermissionRequirement[]> {
  if (type !== 'wholesale.invoice_issued') return requirements;
  const settings = await loadSettings(trx);
  const cuts = await findWholesalePriceCuts(
    trx,
    payload as LedgerOpPayloadMap['wholesale.invoice_issued'],
    settings.wholesale.minMarginPercent,
  );
  const out = [...requirements];
  if (cuts.some((c) => c.kind === 'below_list')) {
    out.push({ permission: 'sale.discount', reason: 'Price lower than the usual price' });
  }
  if (cuts.some((c) => c.kind === 'below_margin')) {
    out.push({ permission: 'sale.discount', reason: 'Price below the minimum margin' });
  }
  return out;
}

// ---- user-management guards --------------------------------------------------------------

/** The actor, or the person approving, must be an owner (the owner role is the root of trust). */
function requireOwner(auth: AuthorizationResult, message: string): void {
  if (auth.bootstrap) return;
  if (auth.actor?.role === 'owner' || auth.approver?.role === 'owner') return;
  throw new PermissionDeniedError('denied', message, 'users.manage');
}

/** Rules that keep the user list safe: a first owner, no duplicates, nobody locked out. */
export async function guardUserOp(
  trx: Trx,
  type: LedgerOpType,
  payload: unknown,
  auth: AuthorizationResult,
  actorUserId: string,
): Promise<void> {
  if (type === 'sync.device_removed') {
    // Removing a device cuts a till off the pharmacy (ADR-026): the owner's call, never delegated.
    requireOwner(auth, 'Only an owner can remove a device');
    return;
  }
  if (type === 'user.created') {
    const p = payload as LedgerOpPayloadMap['user.created'];
    if (auth.bootstrap && p.role !== 'owner') {
      throw new UserRuleError('The first user must be the owner');
    }
    if (isSystemPrincipal(p.userId)) {
      throw new UserRuleError('That user id is reserved for the system');
    }
    if (p.role === 'owner' && !auth.bootstrap) requireOwner(auth, 'Only an owner can add an owner');
    if (PASSWORD_ROLES.includes(p.role) && !p.passwordHash) {
      throw new UserRuleError(`${ROLE_LABELS[p.role]} needs a password as well as a PIN`);
    }
    const existing = await trx.selectFrom('users').select(['id', 'display_name']).execute();
    if (existing.some((u) => u.id === p.userId)) {
      throw new UserRuleError(`User ${p.userId} already exists`);
    }
    const wanted = p.displayName.trim().toLowerCase();
    if (existing.some((u) => u.display_name.trim().toLowerCase() === wanted)) {
      throw new UserRuleError(`There is already a user named "${p.displayName}"`);
    }
    return;
  }

  if (type === 'user.updated') {
    const p = payload as LedgerOpPayloadMap['user.updated'];
    const row = await trx
      .selectFrom('users')
      .select(['id', 'role', 'active', 'password_hash', 'display_name'])
      .where('id', '=', p.userId)
      .executeTakeFirst();
    if (!row) throw new UserRuleError(`Unknown user: ${p.userId}`);
    const f = p.fields;
    if (f.role === 'owner' && row.role !== 'owner') {
      requireOwner(auth, 'Only an owner can make someone an owner');
    }
    if (row.role === 'owner' && (f.role !== undefined || f.active !== undefined)) {
      requireOwner(auth, "Only an owner can change an owner's role or access");
    }
    if (f.displayName !== undefined) {
      const clash = await trx
        .selectFrom('users')
        .select(['id', 'display_name'])
        .where('id', '<>', p.userId)
        .execute();
      const wanted = f.displayName.trim().toLowerCase();
      if (clash.some((u) => u.display_name.trim().toLowerCase() === wanted)) {
        throw new UserRuleError(`There is already a user named "${f.displayName}"`);
      }
    }
    const losesOwner =
      row.role === 'owner' &&
      row.active === 1 &&
      ((f.role !== undefined && f.role !== 'owner') || f.active === false);
    if (losesOwner) {
      const owners = await trx
        .selectFrom('users')
        .select('id')
        .where('role', '=', 'owner')
        .where('active', '=', 1)
        .execute();
      if (owners.length <= 1) {
        throw new UserRuleError('There must always be at least one active owner');
      }
    }
    if (f.active === false && p.userId === actorUserId) {
      throw new UserRuleError('You cannot deactivate your own account');
    }
    if (
      f.role !== undefined &&
      PASSWORD_ROLES.includes(f.role) &&
      !hasUsableCredentialHash(row.password_hash)
    ) {
      throw new UserRuleError(
        `Set a password for ${row.display_name} before making them ${ROLE_LABELS[f.role]}`,
      );
    }
    return;
  }

  if (type === 'user.credential_set') {
    const p = payload as LedgerOpPayloadMap['user.credential_set'];
    const row = await trx
      .selectFrom('users')
      .select(['id', 'active', 'role'])
      .where('id', '=', p.userId)
      .executeTakeFirst();
    if (!row) throw new UserRuleError(`Unknown user: ${p.userId}`);
    if (row.active !== 1) throw new UserRuleError('That user is inactive');
    // A user changes their own PIN or password; anyone else's owner credentials need an owner.
    if (row.role === 'owner' && auth.actor?.id !== p.userId) {
      requireOwner(auth, "Only an owner can reset an owner's PIN or password");
    }
  }
}

// ---- pharmacist on duty -------------------------------------------------------------------

async function lineRegClasses(trx: Trx, productIds: readonly string[]): Promise<string[]> {
  if (productIds.length === 0) return [];
  const rows = await trx
    .selectFrom('products')
    .select(['id', 'reg_class'])
    .where('id', 'in', [...new Set(productIds)])
    .execute();
  return rows.map((r) => r.reg_class);
}

/** A pharmacist's duty at a till lasts at most this long; signing in on duty again starts a new one. */
export const DUTY_HOURS_LIMIT = 12;

export interface CurrentDuty {
  id: string;
  userId: string;
  name: string;
  role: string;
  active: boolean;
  startedAt: string;
}

/**
 * The duty sessions that still count at this till now: not signed out, started less than
 * `DUTY_HOURS_LIMIT` hours ago, and no shift closed on this till since they started (duty ends at
 * shift close). An older session stays open in the records until someone signs it out, but no
 * longer covers sales.
 */
export async function currentDutySessions(
  db: Pick<Kysely<LedgerDatabase>, 'selectFrom'>,
  deviceId: string,
  nowMs: number,
): Promise<CurrentDuty[]> {
  const rows = await db
    .selectFrom('duty_sessions')
    .innerJoin('users', 'users.id', 'duty_sessions.user_id')
    .select([
      'duty_sessions.id as id',
      'duty_sessions.started_at as started_at',
      'users.id as user_id',
      'users.display_name as name',
      'users.role as role',
      'users.active as active',
    ])
    .where('duty_sessions.device_id', '=', deviceId)
    .where('duty_sessions.ended_at', 'is', null)
    .execute();
  if (rows.length === 0) return [];
  const lastClose = await db
    .selectFrom('shifts')
    .select((eb) => eb.fn.max('closed_at').as('closed_at'))
    .where('device_id', '=', deviceId)
    .where('closed_at', 'is not', null)
    .executeTakeFirst();
  const lastCloseMs = lastClose?.closed_at ? Date.parse(lastClose.closed_at) : Number.NaN;
  const limitMs = DUTY_HOURS_LIMIT * 60 * 60 * 1000;
  return rows
    .filter((r) => {
      const startMs = Date.parse(r.started_at);
      if (!Number.isFinite(startMs) || nowMs - startMs >= limitMs) return false;
      return !(Number.isFinite(lastCloseMs) && lastCloseMs > startMs);
    })
    .map((r) => ({
      id: r.id,
      userId: r.user_id,
      name: r.name,
      role: r.role,
      active: r.active === 1,
      startedAt: r.started_at,
    }));
}

/** Is a pharmacist on duty at this till now (see `currentDutySessions`)? */
export async function dutyPharmacistPresent(
  db: Pick<Kysely<LedgerDatabase>, 'selectFrom'>,
  deviceId: string,
  nowMs: number,
): Promise<boolean> {
  const rows = await currentDutySessions(db, deviceId, nowMs);
  return rows.some((r) => r.active && isRole(r.role) && PHARMACIST_ROLES.includes(r.role));
}

/**
 * The pharmacist-on-duty rule (owner setting `compliance.pharmacistOnDuty`, default `off`).
 * `off`: nothing happens, nothing is recorded. `warn`: the sale goes through (the UI warned). `block`:
 * a sale with a prescription-only line needs a pharmacist present: the acting user, the approver,
 * or a pharmacist signed in on duty at this device. Throws `PharmacistRequiredError` on a block.
 */
export async function guardPharmacistOnDuty(
  trx: Trx,
  productIds: readonly string[],
  auth: AuthorizationResult,
  deviceId: string,
  settings: AppSettings,
  nowMs: number,
): Promise<void> {
  const mode = settings.compliance.pharmacistOnDuty;
  if (mode === 'off') return;
  const actingPharmacist = [auth.actor, auth.approver].some(
    (u) => u !== null && PHARMACIST_ROLES.includes(u.role),
  );
  const present = actingPharmacist || (await dutyPharmacistPresent(trx, deviceId, nowMs));
  const finding = evaluatePharmacistOnDuty({
    mode,
    scope: settings.compliance.pharmacistOnDutyScope,
    lineRegClasses: await lineRegClasses(trx, productIds),
    pharmacistPresent: present,
  });
  if (finding?.mode === 'block') {
    throw new PharmacistRequiredError(finding.message, finding.cite);
  }
}

/**
 * A retail sale keeps `complianceOverrides` only when the owner switched the rule on AND asked for
 * override logging (`compliance.logOverrides`). Otherwise nothing about it is recorded.
 */
export function canonicalSaleOverrides<
  P extends { complianceOverrides?: { ruleId: string; reason?: string | null | undefined }[] },
>(payload: P, settings: AppSettings): P {
  const { complianceOverrides, ...rest } = payload;
  const canonical = rest as P;
  if (
    complianceOverrides?.length &&
    settings.compliance.logOverrides &&
    settings.compliance.pharmacistOnDuty !== 'off'
  ) {
    canonical.complianceOverrides = complianceOverrides;
  }
  return canonical;
}

export async function guardDutyOp(
  trx: Trx,
  type: 'duty.started' | 'duty.ended',
  payload: unknown,
  auth: AuthorizationResult,
  settings: AppSettings,
): Promise<void> {
  if (type === 'duty.started') {
    const p = payload as LedgerOpPayloadMap['duty.started'];
    // With the rule off nothing is recorded: the owner has not asked for duty tracking.
    if (settings.compliance.pharmacistOnDuty === 'off') {
      throw new UserRuleError('Pharmacist-on-duty tracking is switched off in the owner settings');
    }
    const user = await loadUser(trx, p.userId);
    if (!user || !user.active || !PHARMACIST_ROLES.includes(user.role)) {
      throw new UserRuleError('Only an active pharmacist can sign in on duty');
    }
    return;
  }
  const p = payload as LedgerOpPayloadMap['duty.ended'];
  const duty = await trx
    .selectFrom('duty_sessions')
    .select(['id', 'user_id', 'ended_at'])
    .where('id', '=', p.dutyId)
    .executeTakeFirst();
  if (!duty) throw new UserRuleError(`Unknown duty session: ${p.dutyId}`);
  if (duty.ended_at !== null) throw new UserRuleError('That duty session has already ended');
  if (
    !auth.bootstrap &&
    auth.actor &&
    auth.actor.id !== duty.user_id &&
    !roleCan(auth.table, auth.actor.role, 'users.manage')
  ) {
    throw new PermissionDeniedError(
      'denied',
      'Only that pharmacist (or an owner) can end their duty',
    );
  }
}

// ---- medicine class ----------------------------------------------------------------------

/**
 * A medicine's class can be given freely while it is not set yet ('Unclassified'). Once set, only
 * an owner or a pharmacist (acting or approving) may change it (Ed, 2026-12-13).
 */
export async function guardProductClassChange(
  trx: Trx,
  payload: LedgerOpPayloadMap['product.upserted'],
  auth: AuthorizationResult,
  /**
   * Whether a new product is compared with the same medicine already in the catalogue. Off when
   * an op from another device is checked again (ADR-033): that comparison reads products by name,
   * which op footprints cannot name.
   */
  sameMedicine = true,
): Promise<void> {
  const next = payload.fields.regClass;
  if (auth.bootstrap) return;
  // An owner or a pharmacist may give any class: nothing to read (it is also checked again on
  // every device, ADR-033, so it is kept cheap).
  if (mayChangeSetClass(auth.actor?.role) || mayChangeSetClass(auth.approver?.role)) return;
  if (next === undefined && !sameMedicine) return;
  const row = await trx
    .selectFrom('products')
    .select('reg_class')
    .where('id', '=', payload.productId)
    .executeTakeFirst();
  if (!row) {
    if (sameMedicine) await guardNewProductClass(trx, payload, auth);
    return;
  }
  if (next === undefined || row.reg_class === 'Unclassified' || row.reg_class === next) return;
  throw new PermissionDeniedError(
    'denied',
    "Only an owner or a pharmacist can change a medicine's class once it is set",
    'catalogue.edit',
  );
}

const CLASS_WORDS: Record<string, string> = {
  OTC: 'OTC (General Sale)',
  ClassC: 'Class C (Pharmacy Only)',
  ClassB: 'Class B (Prescription)',
  ClassA: 'Class A (Restricted)',
  Controlled: 'a controlled drug',
};

/** Name, strength and form compared loosely: case, spaces and punctuation do not count. */
function sameProductKey(value: string | null | undefined): string {
  return (value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * A new product that is the same medicine (same name, strength and form) as one already in the
 * catalogue takes that medicine's class, unless an owner or a pharmacist gives it another.
 */
async function guardNewProductClass(
  trx: Trx,
  payload: LedgerOpPayloadMap['product.upserted'],
  auth: AuthorizationResult,
): Promise<void> {
  if (auth.bootstrap) return;
  if (mayChangeSetClass(auth.actor?.role) || mayChangeSetClass(auth.approver?.role)) return;
  const f = payload.fields;
  const name = sameProductKey(f.brandName);
  if (!name) return;
  const cls = f.regClass ?? 'OTC';
  const rows = await trx
    .selectFrom('products')
    .select(['brand_name', 'strength_value', 'strength_unit', 'dosage_form', 'reg_class'])
    .where('reg_class', '!=', 'Unclassified')
    .where('reg_class', '!=', cls)
    .execute();
  const twin = rows.find(
    (r) =>
      sameProductKey(r.brand_name) === name &&
      sameProductKey(r.strength_value) === sameProductKey(f.strengthValue) &&
      sameProductKey(r.strength_unit) === sameProductKey(f.strengthUnit) &&
      sameProductKey(r.dosage_form) === sameProductKey(f.dosageForm),
  );
  if (!twin) return;
  throw new PermissionDeniedError(
    'denied',
    `${twin.brand_name} is already in the catalogue as ${CLASS_WORDS[twin.reg_class] ?? twin.reg_class}. Use that product, or ask an owner or a pharmacist to add this one`,
    'catalogue.edit',
  );
}

/**
 * Moving a barcode to another product whose class differs from the one it is on now needs an
 * owner or a pharmacist: scanning it would sell under the other class.
 */
export async function guardBarcodeMove(
  trx: Trx,
  payload: LedgerOpPayloadMap['product_barcode.upserted'],
  auth: AuthorizationResult,
): Promise<void> {
  if (auth.bootstrap) return;
  if (mayChangeSetClass(auth.actor?.role) || mayChangeSetClass(auth.approver?.role)) return;
  const current = await trx
    .selectFrom('product_barcodes')
    .innerJoin('products', 'products.id', 'product_barcodes.product_id')
    .select(['product_barcodes.product_id as productId', 'products.reg_class as regClass'])
    .where('product_barcodes.id', '=', payload.barcodeId)
    .executeTakeFirst();
  if (!current || current.productId === payload.productId) return;
  if (current.regClass === 'Unclassified') return;
  const target = await trx
    .selectFrom('products')
    .select('reg_class')
    .where('id', '=', payload.productId)
    .executeTakeFirst();
  if (target?.reg_class === current.regClass) return;
  throw new PermissionDeniedError(
    'denied',
    'Only an owner or a pharmacist can move this barcode to a product of another class',
    'catalogue.edit',
  );
}
