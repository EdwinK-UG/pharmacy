/**
 * People sign their own changes to users, roles and settings (ADR-035): the key, the signature
 * on each change, the check on every device, a change of key, and a new key after a restore.
 * Made-up data only.
 */
import { describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { buildCredentialPayload, buildUserCreatedPayload } from './auth.js';
import { SignatureNeededError } from './command-bus.js';
import { redactCredentials } from './data-export.js';
import { LOCKED_CREDENTIAL_HASH } from './credentials.js';
import { KEY_AFTER_RESTORE_CONFLICT, NOT_SIGNED_CONFLICT } from './op-signature-check.js';
import {
  LOCKED_SIGNING_KEY_WRAP,
  makeSigningKey,
  signOpMessage,
  unlockSigningKey,
  wrapSigningKey,
} from './op-signing.js';
import type { LedgerCommand } from './command-bus.js';
import type { LedgerOpType } from './ops.js';
import { listSyncConflicts, rebuildProjections } from './projections.js';
import {
  allOps,
  newSimDevice,
  projectionSnapshot,
  simCtx,
  simDispatch,
  type SimDevice,
} from './sync-sim.testkit.js';

const T0 = Date.UTC(2026, 11, 1, 7, 0, 0);
const fast = { N: 2 ** 10, r: 8, p: 1 };
const PASSWORD = 'password-123';

const mk = (userId: string, role: 'owner' | 'cashier', pin: string) =>
  buildUserCreatedPayload(
    {
      userId,
      displayName: userId,
      role,
      pin,
      password: role === 'owner' ? PASSWORD : null,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    { pin: fast, password: fast },
  );

async function missing(to: SimDevice, from: SimDevice) {
  const have = new Set((await allOps(to.db)).map((o) => o.id));
  return (await allOps(from.db)).filter((o) => !have.has(o.id));
}

async function exchange(a: SimDevice, b: SimDevice): Promise<void> {
  await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);
  await b.bus.ingestRemoteOps(await missing(b, a), b.clockMs);
}

/** Runs a command signed with `secret` (or unsigned), as the device's current person. */
async function signed<T extends LedgerOpType>(
  d: SimDevice,
  cmd: LedgerCommand<T>,
  secret: string | null,
) {
  d.clockMs += 1_000;
  return d.bus.dispatch(cmd, {
    ...simCtx(d),
    ...(secret ? { signOp: (m: Uint8Array) => signOpMessage(secret, m) } : {}),
  });
}

const setting = (value: number): LedgerCommand<'setting.changed'> => ({
  type: 'setting.changed',
  payload: { key: 'security.autoLockMinutes', value },
});

const lockAfter = async (d: SimDevice) =>
  (
    await d.db
      .selectFrom('settings')
      .select('value_json')
      .where('key', '=', 'security.autoLockMinutes')
      .executeTakeFirst()
  )?.value_json;

const keyOf = async (d: SimDevice, userId: string) =>
  (
    await d.db
      .selectFrom('users')
      .select('signing_public_key')
      .where('id', '=', userId)
      .executeTakeFirstOrThrow()
  ).signing_public_key;

/** Two devices with an owner and a cashier; the owner then makes a signing key on device a. */
async function twoDevices(): Promise<{ a: SimDevice; b: SimDevice; secret: string }> {
  const a = await newSimDevice('dev-a', T0);
  const b = await newSimDevice('dev-b', T0 + 5);
  a.actorUserId = 'usr-owner';
  b.actorUserId = 'usr-owner';
  await simDispatch(a, { type: 'user.created', payload: await mk('usr-owner', 'owner', '1111') });
  await simDispatch(a, { type: 'user.created', payload: await mk('usr-cash', 'cashier', '2222') });
  const { record, secretKey } = await makeSigningKey(PASSWORD, fast);
  const at = '2026-12-01T08:00:00.000Z';
  await signed(
    a,
    {
      type: 'user.credential_set',
      payload: {
        ...(await buildCredentialPayload('usr-owner', 'password', PASSWORD, at, {
          password: fast,
        })),
        signingKey: record,
      },
    },
    null,
  );
  await exchange(a, b);
  return { a, b, secret: secretKey };
}

describe('signing keys (ADR-035)', () => {
  it('a key is unlocked only by its password, and the backup stand-in never unlocks', async () => {
    const { record, secretKey } = await makeSigningKey(PASSWORD, fast);
    expect(await unlockSigningKey(record, PASSWORD)).toBe(secretKey);
    expect(await unlockSigningKey(record, 'not-the-password')).toBeNull();
    const rewrapped = await wrapSigningKey(secretKey, 'new-password-456', fast);
    expect(rewrapped.publicKey).toBe(record.publicKey);
    expect(await unlockSigningKey(rewrapped, 'new-password-456')).toBe(secretKey);
    expect(
      await unlockSigningKey({ publicKey: record.publicKey, wrapped: LOCKED_SIGNING_KEY_WRAP }, ''),
    ).toBeNull();
    // A backup leaves the wrapped key out, as it does the password.
    const out = redactCredentials({ signingKey: record }, LOCKED_CREDENTIAL_HASH);
    expect(out.redacted).toBe(true);
    expect(out.value).toEqual({
      signingKey: { publicKey: record.publicKey, wrapped: LOCKED_SIGNING_KEY_WRAP },
    });
  });

  it('once the owner has a key, their changes need it; signed ones count on every device', async () => {
    const { a, b, secret } = await twoDevices();
    try {
      expect(await keyOf(b, 'usr-owner')).toMatch(/^[0-9a-f]{64}$/);
      // Unsigned: refused before anything is written.
      const before = (await allOps(a.db)).length;
      await expect(signed(a, setting(7), null)).rejects.toBeInstanceOf(SignatureNeededError);
      // A key that is not theirs is refused the same way.
      const other = await makeSigningKey(PASSWORD, fast);
      await expect(signed(a, setting(7), other.secretKey)).rejects.toBeInstanceOf(
        SignatureNeededError,
      );
      expect(await allOps(a.db)).toHaveLength(before);

      const op = await signed(a, setting(7), secret);
      expect((op.payload as { signature?: string }).signature).toMatch(/^[0-9a-f]{128}$/);
      await exchange(a, b);
      expect(await lockAfter(b)).toBe('7');
      expect(await listSyncConflicts(b.db)).toEqual([]);

      // A cashier has no key and signs nothing.
      a.actorUserId = 'usr-cash';
      const pin = await buildCredentialPayload('usr-cash', 'pin', '3333', '2026-12-01T09:00:00Z', {
        pin: fast,
      });
      await signed(a, { type: 'user.credential_set', payload: pin }, null);
    } finally {
      await Promise.all([a, b].map((d) => d.db.destroy()));
    }
  });

  it('a change made in the owner name without their signature is kept but not applied, and listed', async () => {
    const { a, b } = await twoDevices();
    try {
      // A till whose copy holds no key for the owner writes an unsigned change.
      await b.db
        .updateTable('users')
        .set({ signing_public_key: null })
        .where('id', '=', 'usr-owner')
        .execute();
      const op = await signed(b, setting(240), null);
      await exchange(a, b);
      expect(await lockAfter(a)).not.toBe('240');
      expect((await allOps(a.db)).some((o) => o.id === op.id)).toBe(true);
      const open = await listSyncConflicts(a.db);
      expect(open.map((c) => [c.kind, c.code, c.winner_id, c.loser_id])).toEqual([
        [NOT_SIGNED_CONFLICT, 'setting.changed', 'usr-owner', op.id],
      ]);
      // A rebuild reaches the same answer, and so does the other device.
      const live = await projectionSnapshot(a.db);
      await rebuildProjections(a.db);
      expect(await projectionSnapshot(a.db)).toEqual(live);
      await rebuildProjections(b.db);
      expect(await lockAfter(b)).not.toBe('240');
    } finally {
      await Promise.all([a, b].map((d) => d.db.destroy()));
    }
  });

  it('a key is replaced only with a signature by the old key or by another owner', async () => {
    const { a, b, secret } = await twoDevices();
    try {
      const next = await makeSigningKey('password-456', fast);
      const change = async (): Promise<LedgerCommand<'user.credential_set'>> => ({
        type: 'user.credential_set',
        payload: {
          ...(await buildCredentialPayload('usr-owner', 'password', 'password-456', 'x', {
            password: fast,
          })),
          signingKey: next.record,
        },
      });
      // Signed with the new key only: not enough while the old key stands.
      await expect(signed(a, await change(), next.secretKey)).rejects.toBeInstanceOf(
        SignatureNeededError,
      );
      // A new key set unsigned on another till: not applied here.
      await b.db
        .updateTable('users')
        .set({ signing_public_key: null })
        .where('id', '=', 'usr-owner')
        .execute();
      const planted = await signed(b, await change(), null);
      await exchange(a, b);
      expect(await keyOf(a, 'usr-owner')).not.toBe(next.record.publicKey);
      expect((await listSyncConflicts(a.db)).map((c) => c.loser_id)).toEqual([planted.id]);
      // Signed with the old key: the new key counts.
      await signed(a, await change(), secret);
      expect(await keyOf(a, 'usr-owner')).toBe(next.record.publicKey);
    } finally {
      await Promise.all([a, b].map((d) => d.db.destroy()));
    }
  });

  it('right after a restore, the owner sets a new key once; every device lists it', async () => {
    const { a, b } = await twoDevices();
    try {
      // Stand-in for a restore on device b: its chain records one (the backup itself is ADR-011's).
      await sql`
        INSERT INTO ops (id, tenant_id, branch_id, device_id, seq, hlc, actor_user_id,
                         approver_user_id, type, payload, schema_version, prev_hash, hash)
        SELECT 'op-restore-b', tenant_id, branch_id, 'dev-b', 1, '0000000000000:0001:dev-b',
               actor_user_id, NULL, 'ledger.restored', '{}', 1, '', ''
        FROM ops LIMIT 1
      `.execute(b.db);
      const next = await makeSigningKey('password-456', fast);
      const change = async (): Promise<LedgerCommand<'user.credential_set'>> => ({
        type: 'user.credential_set',
        payload: {
          ...(await buildCredentialPayload('usr-owner', 'password', 'password-456', 'x', {
            password: fast,
          })),
          signingKey: next.record,
        },
      });
      // Signed by the new key itself (the old secret is not in a backup).
      const op = await signed(b, await change(), next.secretKey);
      expect(await keyOf(b, 'usr-owner')).toBe(next.record.publicKey);
      const notice = await listSyncConflicts(b.db);
      expect(notice.map((c) => [c.kind, c.code, c.winner_id, c.device_id])).toEqual([
        [KEY_AFTER_RESTORE_CONFLICT, 'op-restore-b', 'usr-owner', 'dev-b'],
      ]);
      expect(notice[0]?.loser_id).toBe(op.id);
      // A second new key after the same restore needs the new key's signature, as usual.
      const third = await makeSigningKey('password-789', fast);
      await expect(
        signed(
          b,
          {
            type: 'user.credential_set',
            payload: { ...(await change()).payload, signingKey: third.record },
          },
          third.secretKey,
        ),
      ).rejects.toBeInstanceOf(SignatureNeededError);
    } finally {
      await Promise.all([a, b].map((d) => d.db.destroy()));
    }
  });
});
