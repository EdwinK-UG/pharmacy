/**
 * People sign their own changes to users, roles and settings (ADR-035): the key, the signature
 * on each change, the check on every device, a change of key, and a new key after a restore.
 * Made-up data only.
 */
import { describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { buildCredentialPayload, buildUserCreatedPayload } from './auth.js';
import { canonicalJson } from './canonical.js';
import { SignatureNeededError } from './command-bus.js';
import { redactCredentials } from './data-export.js';
import { LOCKED_CREDENTIAL_HASH } from './credentials.js';
import { computeOpHashSync, sha256HexSync } from './hash-chain.js';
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

  it('a new key after a restore counts only before anyone has written anything on that till', async () => {
    const { a, b } = await twoDevices();
    try {
      await sql`
        INSERT INTO ops (id, tenant_id, branch_id, device_id, seq, hlc, actor_user_id,
                         approver_user_id, type, payload, schema_version, prev_hash, hash)
        SELECT 'op-restore-b', tenant_id, branch_id, 'dev-b', 1, '0000000000000:0001:dev-b',
               'system:upkeep', NULL, 'ledger.restored', '{}', 1, '', ''
        FROM ops LIMIT 1
      `.execute(b.db);
      // Someone works on the till after the restore (here a cashier sets their PIN).
      b.actorUserId = 'usr-cash';
      const pin = await buildCredentialPayload('usr-cash', 'pin', '3333', 'x', { pin: fast });
      await signed(b, { type: 'user.credential_set', payload: pin }, null);
      b.actorUserId = 'usr-owner';
      const next = await makeSigningKey('password-456', fast);
      await expect(
        signed(
          b,
          {
            type: 'user.credential_set',
            payload: {
              ...(await buildCredentialPayload('usr-owner', 'password', 'password-456', 'x', {
                password: fast,
              })),
              signingKey: next.record,
            },
          },
          next.secretKey,
        ),
      ).rejects.toBeInstanceOf(SignatureNeededError);
      expect(await keyOf(b, 'usr-owner')).not.toBe(next.record.publicKey);
      expect(await listSyncConflicts(b.db)).toEqual([]);
    } finally {
      await Promise.all([a, b].map((d) => d.db.destroy()));
    }
  });

  it('a restore record from another till vouches for nothing, there or here', async () => {
    const { a, b } = await twoDevices();
    try {
      // A till writes a restore record (no backup behind it) naming a change it has not written
      // yet, then that change under that name, unsigned, in the owner's name.
      const payload = { key: 'security.autoLockMinutes', value: 240 };
      await signed(
        b,
        {
          type: 'ledger.restored',
          payload: {
            restoreId: 'rs-fake',
            restoredAt: '2026-12-01T09:00:00.000Z',
            source: {
              backupId: 'bk-fake',
              destination: 'file',
              createdAt: '2026-12-01T08:59:00.000Z',
              deviceId: 'dev-b',
            },
            contentDigest: `sha256:${'0'.repeat(64)}`,
            opCount: 1,
            keyCheck: '0'.repeat(64),
            keyring: {
              kdf: { alg: 'argon2id', m: 8, t: 1, p: 1, salt: 's' },
              wraps: { passphrase: { nonce: 'n', ct: 'c' }, recovery: { nonce: 'n', ct: 'c' } },
              rkid: 'r',
            },
            redactedOps: { 'op-made-up': sha256HexSync(canonicalJson(payload)) },
          },
        },
        null,
      );
      const head = (await allOps(b.db)).filter((o) => o.deviceId === 'dev-b').at(-1);
      if (!head) throw new Error('no head');
      const made = {
        id: 'op-made-up',
        tenantId: head.tenantId,
        branchId: head.branchId,
        deviceId: 'dev-b',
        seq: head.seq + 1,
        hlc: `${String(Number(head.hlc.slice(0, 13)) + 1).padStart(13, '0')}-0000-dev-b`,
        actorUserId: 'usr-owner',
        approverUserId: null,
        type: 'setting.changed',
        payload,
        schemaVersion: head.schemaVersion,
        prevHash: head.hash,
      };
      await b.db
        .insertInto('ops')
        .values({
          id: made.id,
          tenant_id: made.tenantId,
          branch_id: made.branchId,
          device_id: made.deviceId,
          seq: made.seq,
          hlc: made.hlc,
          actor_user_id: made.actorUserId,
          approver_user_id: null,
          type: made.type,
          payload: JSON.stringify(payload),
          schema_version: made.schemaVersion,
          prev_hash: made.prevHash,
          hash: computeOpHashSync(made),
        })
        .execute();
      await exchange(a, b);
      expect(await lockAfter(a)).not.toBe('240');
      for (const d of [a, b]) {
        await rebuildProjections(d.db);
        expect(await lockAfter(d)).not.toBe('240');
      }
      expect((await listSyncConflicts(a.db)).map((c) => [c.kind, c.loser_id])).toEqual([
        [NOT_SIGNED_CONFLICT, 'op-made-up'],
      ]);
    } finally {
      await Promise.all([a, b].map((d) => d.db.destroy()));
    }
  });

  it('a credential change this till restored with a stand-in counts here, and only that kind', async () => {
    const { a, b, secret } = await twoDevices();
    try {
      const pinOp = await signed(
        a,
        {
          type: 'user.credential_set',
          payload: await buildCredentialPayload('usr-owner', 'pin', '4444', 'x', { pin: fast }),
        },
        secret,
      );
      const settingOp = await signed(a, setting(33), secret);
      await exchange(a, b);
      // What a restore leaves on this till: the stand-in payload, and its note of it.
      const standIn = async (id: string, payload: unknown) => {
        await a.db
          .updateTable('ops')
          .set({ payload: JSON.stringify(payload) })
          .where('id', '=', id)
          .execute();
        await a.db
          .insertInto('local_restored_ops')
          .values({
            op_id: id,
            restore_id: 'rs-1',
            payload_digest: sha256HexSync(canonicalJson(payload)),
          })
          .execute();
      };
      await standIn(pinOp.id, redactCredentials(pinOp.payload, LOCKED_CREDENTIAL_HASH).value);
      await standIn(settingOp.id, { ...settingOp.payload, value: 34 });
      await rebuildProjections(a.db);
      // The credential change counts again after the rebuild; a setting is never a stand-in.
      expect((await listSyncConflicts(a.db)).map((c) => [c.kind, c.loser_id])).toEqual([
        [NOT_SIGNED_CONFLICT, settingOp.id],
      ]);
      // A note whose digest does not match the payload counts for nothing.
      await a.db
        .updateTable('local_restored_ops')
        .set({ payload_digest: 'f'.repeat(64) })
        .where('op_id', '=', pinOp.id)
        .execute();
      await rebuildProjections(a.db);
      expect((await listSyncConflicts(a.db)).map((c) => c.loser_id).sort()).toEqual(
        [pinOp.id, settingOp.id].sort(),
      );
      // The other till holds the originals, signed as they were.
      await rebuildProjections(b.db);
      expect(await listSyncConflicts(b.db)).toEqual([]);
    } finally {
      await Promise.all([a, b].map((d) => d.db.destroy()));
    }
  });
});
