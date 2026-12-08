import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { AttemptLimiter } from './attempt-limiter.js';
import {
  hasUsableCredentialHash,
  hashSecret,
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
  | { ok: true; user: SignInUser }
  | {
      ok: false;
      reason: 'locked' | 'wrong' | 'unknown' | 'inactive' | 'no_credential' | 'cannot_approve';
      retryAfterMs?: number;
      attemptsLeft?: number;
    };

type Reader = Pick<Kysely<LedgerDatabase>, 'selectFrom'>;

function rowToUser(r: {
  id: string;
  display_name: string;
  role: string;
  initials: string | null;
  active: number;
  pin_hash: string | null;
  password_hash: string | null;
}): SignInUser | null {
  if (!isRole(r.role)) return null;
  return {
    id: r.id,
    displayName: r.display_name,
    role: r.role,
    initials: r.initials,
    active: r.active === 1,
    // A locked placeholder (restored from a backup) is not a credential: the owner sets a new one.
    hasPin: hasUsableCredentialHash(r.pin_hash),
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
    let q = this.db
      .selectFrom('users')
      .select(['id', 'display_name', 'role', 'initials', 'active', 'pin_hash', 'password_hash']);
    if (opts.activeOnly) q = q.where('active', '=', 1);
    const rows = await q.orderBy('display_name', 'asc').execute();
    return rows.map(rowToUser).filter((u): u is SignInUser => u !== null);
  }

  async getUser(userId: string): Promise<SignInUser | null> {
    const row = await this.db
      .selectFrom('users')
      .select(['id', 'display_name', 'role', 'initials', 'active', 'pin_hash', 'password_hash'])
      .where('id', '=', userId)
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
    const gate = this.limiter.check(key);
    if (!gate.allowed) return { ok: false, reason: 'locked', retryAfterMs: gate.retryAfterMs };

    const row = await this.db
      .selectFrom('users')
      .select(['id', 'display_name', 'role', 'initials', 'active', 'pin_hash', 'password_hash'])
      .where('id', '=', userId)
      .executeTakeFirst();
    const user = row ? rowToUser(row) : null;
    if (!row || !user) return { ok: false, reason: 'unknown' };
    if (!user.active) return { ok: false, reason: 'inactive' };
    const hash = kind === 'pin' ? row.pin_hash : row.password_hash;
    if (!hasUsableCredentialHash(hash)) return { ok: false, reason: 'no_credential' };

    if (await verifySecret(secret, hash)) {
      this.limiter.recordSuccess(key);
      return { ok: true, user };
    }
    const after = this.limiter.recordFailure(key);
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

  /** Is a registered pharmacist present at this till: the signed-in user, or one on duty here? */
  async pharmacistPresent(deviceId: string, actor: SignInUser | null): Promise<boolean> {
    if (actor && PHARMACIST_ROLES.includes(actor.role)) return true;
    const rows = await this.db
      .selectFrom('duty_sessions')
      .innerJoin('users', 'users.id', 'duty_sessions.user_id')
      .select(['users.role as role', 'users.active as active'])
      .where('duty_sessions.device_id', '=', deviceId)
      .where('duty_sessions.ended_at', 'is', null)
      .execute();
    return rows.some((r) => r.active === 1 && isRole(r.role) && PHARMACIST_ROLES.includes(r.role));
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
