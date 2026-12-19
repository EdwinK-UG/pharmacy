import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { AttemptLimiter } from './attempt-limiter.js';
import { dutyPharmacistPresent } from './authorization.js';
import {
  hasUsableCredentialHash,
  hashSecret,
  LOCKED_CREDENTIAL_HASH,
  PASSWORD_SCRYPT_PARAMS,
  PIN_SCRYPT_PARAMS,
  verifySecret,
  type ScryptParams,
} from './credentials.js';
import type { LedgerOpPayloadMap } from './ops.js';
import {
  isPermission,
  isRole,
  PASSWORD_ROLES,
  PHARMACIST_ROLES,
  resolveRolePermissions,
  roleCan,
  type Permission,
  type Role,
  type RolePermissionSet,
  type RolePermissionTable,
} from './permissions.js';
import { pinProblemFor } from './pin-rules.js';

/**
 * Sign-in, PIN switching and approvals (PLAN §2.1, §13). The service only VERIFIES a person: the
 * command bus then enforces what that person may do. Who is signed in lives in the app session;
 * wrong tries are rate limited per user by `AttemptLimiter`.
 */

export interface SignInUser {
  id: string;
  displayName: string;
  role: Role;
  initials: string | null;
  active: boolean;
  hasPin: boolean;
  hasPassword: boolean;
}

export type VerifyResult =
  | {
      ok: true;
      user: SignInUser;
      /** For a PIN: false when it matched the PIN shared by every till, not one set on this one. */
      pinOnThisDevice?: boolean;
    }
  | {
      ok: false;
      reason:
        | 'locked'
        | 'wrong'
        | 'unknown'
        | 'inactive'
        | 'no_credential'
        | 'cannot_approve'
        | 'bad_pin'
        | 'has_pin';
      retryAfterMs?: number;
      attemptsLeft?: number;
      /** For `bad_pin`: what is wrong with the new PIN. */
      message?: string;
    };

type Reader = Pick<Kysely<LedgerDatabase>, 'selectFrom'>;
/** Writes this device's own PINs (the `local_pins` table). */
export type DevicePinWriter = Pick<Kysely<LedgerDatabase>, 'insertInto'>;

interface UserRow {
  id: string;
  display_name: string;
  role: string;
  initials: string | null;
  active: number;
  pin_hash: string | null;
  device_pin_hash: string | null;
  password_hash: string | null;
}

/** The PIN that counts on this device: its own, else (until one is set here) the shared one. */
function pinHashOf(r: UserRow): string | null {
  return r.device_pin_hash ?? r.pin_hash;
}

function usersWithDevicePins(db: Reader) {
  return db
    .selectFrom('users')
    .leftJoin('local_pins', 'local_pins.user_id', 'users.id')
    .select([
      'users.id as id',
      'users.display_name as display_name',
      'users.role as role',
      'users.initials as initials',
      'users.active as active',
      'users.pin_hash as pin_hash',
      'local_pins.pin_hash as device_pin_hash',
      'users.password_hash as password_hash',
    ]);
}

function rowToUser(r: UserRow): SignInUser | null {
  if (!isRole(r.role)) return null;
  return {
    id: r.id,
    displayName: r.display_name,
    role: r.role,
    initials: r.initials,
    active: r.active === 1,
    // A locked placeholder (restored from a backup) is not a credential: the owner sets a new one.
    hasPin: hasUsableCredentialHash(pinHashOf(r)),
    hasPassword: hasUsableCredentialHash(r.password_hash),
  };
}

export async function loadRoleTableFrom(db: Reader): Promise<RolePermissionTable> {
  const rows = await db.selectFrom('role_permissions').selectAll().execute();
  const overrides = new Map<string, RolePermissionSet>();
  for (const r of rows) {
    try {
      overrides.set(r.role, {
        allow: (JSON.parse(r.allow_json) as string[]).filter(isPermission),
        request: (JSON.parse(r.request_json) as string[]).filter(isPermission),
      });
    } catch {
      // A damaged override row falls back to the built-in role.
    }
  }
  return resolveRolePermissions(overrides);
}

export class AuthService {
  constructor(
    private readonly db: Reader,
    private readonly limiter: AttemptLimiter,
  ) {}

  /** False on a brand-new ledger: the app then shows first-run owner setup. */
  async hasUsers(): Promise<boolean> {
    const row = await this.db.selectFrom('users').select('id').limit(1).executeTakeFirst();
    return row !== undefined;
  }

  async listUsers(opts: { activeOnly?: boolean } = {}): Promise<SignInUser[]> {
    let q = usersWithDevicePins(this.db);
    if (opts.activeOnly) q = q.where('users.active', '=', 1);
    const rows = await q.orderBy('users.display_name', 'asc').execute();
    return rows.map(rowToUser).filter((u): u is SignInUser => u !== null);
  }

  async getUser(userId: string): Promise<SignInUser | null> {
    const row = await usersWithDevicePins(this.db)
      .where('users.id', '=', userId)
      .executeTakeFirst();
    return row ? rowToUser(row) : null;
  }

  async roleTable(): Promise<RolePermissionTable> {
    return loadRoleTableFrom(this.db);
  }

  /**
   * After a restore from a backup no one has a usable credential (backups never hold them). While
   * no active owner can sign in AND the ledger records a restore, the app asks the backup key
   * holder to set the owner's PIN and password (ADR-011 §5). `keyCheck` is what the key must hash
   * to. Never true for an ordinary install: it needs a `ledger.restored` record.
   */
  async restorePending(): Promise<{
    pending: boolean;
    keyCheck: string | null;
    keyring: {
      kdf: unknown;
      wraps: unknown;
      rkid: string;
    } | null;
    owners: SignInUser[];
  }> {
    const restore = await this.db
      .selectFrom('ledger_restores')
      .select(['key_check', 'keyring_json'])
      .orderBy('restored_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!restore) return { pending: false, keyCheck: null, keyring: null, owners: [] };
    const owners = (await this.listUsers({ activeOnly: true })).filter((u) => u.role === 'owner');
    const pending = owners.length > 0 && owners.every((o) => !o.hasPin || !o.hasPassword);
    return {
      pending,
      keyCheck: restore.key_check,
      keyring: JSON.parse(restore.keyring_json) as { kdf: unknown; wraps: unknown; rkid: string },
      owners,
    };
  }

  async can(userId: string, permission: Permission): Promise<boolean> {
    const user = await this.getUser(userId);
    if (!user || !user.active) return false;
    return roleCan(await this.roleTable(), user.role, permission);
  }

  /** Active users who hold `permission` outright (who may approve it for someone else). */
  async listApprovers(
    permission: Permission,
    excludeUserId?: string,
    roles?: readonly Role[],
  ): Promise<SignInUser[]> {
    const table = await this.roleTable();
    return (await this.listUsers({ activeOnly: true })).filter(
      (u) =>
        u.hasPin &&
        u.id !== excludeUserId &&
        roleCan(table, u.role, permission) &&
        (!roles || roles.includes(u.role)),
    );
  }

  private async verify(
    userId: string,
    secret: string,
    kind: 'pin' | 'password',
  ): Promise<VerifyResult> {
    const key = kind === 'pin' ? userId : `pw:${userId}`;
    const gate = await this.limiter.check(key);
    if (!gate.allowed) return { ok: false, reason: 'locked', retryAfterMs: gate.retryAfterMs };

    const row = await usersWithDevicePins(this.db)
      .where('users.id', '=', userId)
      .executeTakeFirst();
    const user = row ? rowToUser(row) : null;
    if (!row || !user) return { ok: false, reason: 'unknown' };
    if (!user.active) return { ok: false, reason: 'inactive' };
    const hash = kind === 'pin' ? pinHashOf(row) : row.password_hash;
    if (!hasUsableCredentialHash(hash)) return { ok: false, reason: 'no_credential' };

    if (await verifySecret(secret, hash)) {
      await this.limiter.recordSuccess(key);
      return kind === 'pin'
        ? { ok: true, user, pinOnThisDevice: row.device_pin_hash !== null }
        : { ok: true, user };
    }
    const after = await this.limiter.recordFailure(key);
    return after.allowed
      ? { ok: false, reason: 'wrong', attemptsLeft: after.attemptsLeft }
      : { ok: false, reason: 'locked', retryAfterMs: after.retryAfterMs };
  }

  verifyPin(userId: string, pin: string): Promise<VerifyResult> {
    return this.verify(userId, pin, 'pin');
  }

  verifyPassword(userId: string, password: string): Promise<VerifyResult> {
    return this.verify(userId, password, 'password');
  }

  /**
   * Sets a person's PIN on this device when they have none here yet. `helperId` types their
   * password: the person themselves, or someone who may manage users (an owner's PIN needs an
   * owner). Wrong passwords count toward the helper's lock like any other try.
   */
  async setPinHere(
    writer: DevicePinWriter,
    input: {
      userId: string;
      helperId: string;
      password: string;
      pin: string;
      setAt: string;
      costs?: HashCosts;
    },
  ): Promise<VerifyResult> {
    const user = await this.getUser(input.userId);
    if (!user) return { ok: false, reason: 'unknown' };
    if (!user.active) return { ok: false, reason: 'inactive' };
    if (user.hasPin) return { ok: false, reason: 'has_pin' };
    const problem = pinProblemFor(input.pin, user.role);
    if (problem) return { ok: false, reason: 'bad_pin', message: problem };
    if (input.helperId !== input.userId) {
      const helper = await this.getUser(input.helperId);
      const table = await this.roleTable();
      if (
        !helper ||
        !helper.active ||
        !roleCan(table, helper.role, 'users.manage') ||
        (user.role === 'owner' && helper.role !== 'owner')
      ) {
        return { ok: false, reason: 'cannot_approve' };
      }
    }
    const check = await this.verifyPassword(input.helperId, input.password);
    if (!check.ok) return check;
    await saveDevicePin(writer, input.userId, input.pin, input.setAt, input.costs);
    const fresh = await this.getUser(input.userId);
    return fresh
      ? { ok: true, user: fresh, pinOnThisDevice: true }
      : { ok: false, reason: 'unknown' };
  }

  /** Is a registered pharmacist present at this till: the signed-in user, or one on duty here? */
  async pharmacistPresent(
    deviceId: string,
    actor: SignInUser | null,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    if (actor && PHARMACIST_ROLES.includes(actor.role)) return true;
    return dutyPharmacistPresent(this.db, deviceId, nowMs);
  }

  /**
   * An approver (a different person) enters their PIN to approve one thing at the counter. They
   * must hold `permission` outright. Returns the approver's user id for `approverUserId`.
   */
  async approve(
    approverUserId: string,
    pin: string,
    permission: Permission,
    actorUserId?: string,
    roles?: readonly Role[],
  ): Promise<VerifyResult> {
    if (actorUserId && approverUserId === actorUserId) {
      return { ok: false, reason: 'cannot_approve' };
    }
    const table = await this.roleTable();
    const peek = await this.getUser(approverUserId);
    if (
      peek &&
      peek.active &&
      (!roleCan(table, peek.role, permission) || (roles && !roles.includes(peek.role)))
    ) {
      return { ok: false, reason: 'cannot_approve' };
    }
    return this.verifyPin(approverUserId, pin);
  }
}

// ---- building user ops (hashing happens here, so no PIN or password enters an op) ---------

export interface NewUserInput {
  userId: string;
  displayName: string;
  role: Role;
  initials?: string | null;
  pin: string;
  password?: string | null;
  createdAt: string;
}

export interface HashCosts {
  pin?: ScryptParams;
  password?: ScryptParams;
}

/**
 * A new person, with their PIN kept on this device: the op carries no PIN (only the placeholder),
 * and `pinHash` is saved with `saveDevicePinHash` once the op is written.
 */
export async function buildUserCreatedWithDevicePin(
  input: NewUserInput,
  costs: HashCosts = {},
): Promise<{ payload: LedgerOpPayloadMap['user.created']; pinHash: string }> {
  const payload = await buildUserCreatedPayload(input, costs);
  return { payload: { ...payload, pinHash: LOCKED_CREDENTIAL_HASH }, pinHash: payload.pinHash };
}

export async function saveDevicePinHash(
  db: DevicePinWriter,
  userId: string,
  pinHash: string,
  setAt: string,
): Promise<void> {
  await db
    .insertInto('local_pins')
    .values({ user_id: userId, pin_hash: pinHash, set_at: setAt })
    .onConflict((oc) => oc.column('user_id').doUpdateSet({ pin_hash: pinHash, set_at: setAt }))
    .execute();
}

/** Sets a person's PIN on this device only. */
export async function saveDevicePin(
  db: DevicePinWriter,
  userId: string,
  pin: string,
  setAt: string,
  costs: HashCosts = {},
): Promise<void> {
  await saveDevicePinHash(db, userId, await hashSecret(pin, costs.pin ?? PIN_SCRYPT_PARAMS), setAt);
}

/**
 * The op that records a PIN change or reset. It holds no PIN: the PIN itself is saved on this
 * device with `saveDevicePin`, and on every till the shared PIN stops working for this person.
 */
export function pinChangedPayload(
  userId: string,
  changedAt: string,
): LedgerOpPayloadMap['user.credential_set'] {
  return { userId, kind: 'pin', hash: LOCKED_CREDENTIAL_HASH, changedAt };
}

/** Builds a `user.created` op with the PIN hash inside it (older form; tests and tools). */
export async function buildUserCreatedPayload(
  input: NewUserInput,
  costs: HashCosts = {},
): Promise<LedgerOpPayloadMap['user.created']> {
  if (PASSWORD_ROLES.includes(input.role) && !input.password) {
    throw new Error('This role needs a password as well as a PIN');
  }
  return {
    userId: input.userId,
    displayName: input.displayName,
    role: input.role,
    initials: input.initials ?? null,
    createdAt: input.createdAt,
    pinHash: await hashSecret(input.pin, costs.pin ?? PIN_SCRYPT_PARAMS),
    passwordHash: input.password
      ? await hashSecret(input.password, costs.password ?? PASSWORD_SCRYPT_PARAMS)
      : null,
  };
}

export async function buildCredentialPayload(
  userId: string,
  kind: 'pin' | 'password',
  secret: string,
  changedAt: string,
  costs: HashCosts = {},
): Promise<LedgerOpPayloadMap['user.credential_set']> {
  const params =
    kind === 'pin' ? (costs.pin ?? PIN_SCRYPT_PARAMS) : (costs.password ?? PASSWORD_SCRYPT_PARAMS);
  return { userId, kind, hash: await hashSecret(secret, params), changedAt };
}
