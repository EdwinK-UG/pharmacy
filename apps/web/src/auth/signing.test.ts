import {
  buildCredentialPayload,
  buildUserCreatedPayload,
  CommandBus,
  opSignatureValid,
  pinChangedPayload,
  SignatureNeededError,
  signOpMessage as signOpWith,
  unlockSigningKey,
  type CommandContext,
} from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { afterEach, describe, expect, it } from 'vitest';
import { clearOwnerConfirm, markOwnerConfirmed } from './owner-confirm.js';
import {
  installSigning,
  keyForNewPassword,
  moveKeyToPassword,
  readSigningKey,
  setSignPrompt,
  unlockOrMakeKey,
} from './signing.js';

const DEVICE = 'dev-web-sign0001';
const fast = { N: 2 ** 10, r: 8, p: 1 };
const PASSWORD = 'password-123';

async function shop() {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  const bus = installSigning(await CommandBus.open(db, DEVICE, 'unenforced'));
  const ctx = (actorUserId: string): CommandContext => ({
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId: DEVICE,
    actorUserId,
  });
  for (const [userId, role] of [
    ['usr-owner', 'owner'],
    ['usr-cash', 'cashier'],
  ] as const) {
    await bus.dispatch(
      {
        type: 'user.created',
        payload: await buildUserCreatedPayload(
          {
            userId,
            displayName: userId,
            role,
            pin: '135790',
            password: role === 'owner' ? PASSWORD : null,
            createdAt: '2026-12-01T08:00:00.000Z',
          },
          { pin: fast, password: fast },
        ),
      },
      ctx('usr-owner'),
    );
  }
  return { db, bus, ctx, ledger: { db, bus, deviceId: DEVICE } };
}

const setting = (value: number) => ({
  type: 'setting.changed' as const,
  payload: { key: 'security.autoLockMinutes' as const, value },
});

afterEach(() => {
  setSignPrompt(null);
  clearOwnerConfirm();
});

describe('people sign their changes to users, roles and settings (ADR-035)', () => {
  it('the first right password makes a key; later ones open the same key', async () => {
    const s = await shop();
    try {
      expect(await readSigningKey(s.db, 'usr-owner')).toBeNull();
      const secret = await unlockOrMakeKey(s.ledger, 'usr-owner', PASSWORD);
      const record = await readSigningKey(s.db, 'usr-owner');
      expect(record?.publicKey).toMatch(/^[0-9a-f]{64}$/);
      expect(await unlockOrMakeKey(s.ledger, 'usr-owner', PASSWORD)).toBe(secret);
      expect(await unlockOrMakeKey(s.ledger, 'usr-owner', 'not-the-password')).toBeNull();
      // The password still signs them in after the key was added.
      const row = await s.db
        .selectFrom('users')
        .select('password_hash')
        .where('id', '=', 'usr-owner')
        .executeTakeFirstOrThrow();
      expect(row.password_hash).toMatch(/^scrypt\$/);
    } finally {
      await s.db.destroy();
    }
  });

  it('a change is signed with the unlocked key, or after asking for the password once', async () => {
    const s = await shop();
    try {
      const secret = await unlockOrMakeKey(s.ledger, 'usr-owner', PASSWORD);
      if (!secret) throw new Error('no key');
      const publicKey = (await readSigningKey(s.db, 'usr-owner'))?.publicKey ?? '';

      // Not unlocked, nobody to ask: refused, nothing written.
      await expect(s.bus.dispatch(setting(7), s.ctx('usr-owner'))).rejects.toBeInstanceOf(
        SignatureNeededError,
      );

      // Asked once; a cancel refuses the change.
      const asked: string[] = [];
      setSignPrompt((userId) => {
        asked.push(userId);
        return Promise.resolve(null);
      });
      await expect(s.bus.dispatch(setting(8), s.ctx('usr-owner'))).rejects.toBeInstanceOf(
        SignatureNeededError,
      );
      setSignPrompt((userId) => {
        asked.push(userId);
        return Promise.resolve(secret);
      });
      const op = await s.bus.dispatch(setting(9), s.ctx('usr-owner'));
      expect(asked).toEqual(['usr-owner', 'usr-owner']);
      expect(opSignatureValid(op, publicKey)).toBe(true);

      // Unlocked with the password confirmation: no question.
      markOwnerConfirmed('usr-owner', Date.now(), secret);
      const again = await s.bus.dispatch(setting(10), s.ctx('usr-owner'));
      expect(opSignatureValid(again, publicKey)).toBe(true);
      expect(asked).toHaveLength(2);

      // A person with no key is never asked.
      const cashier = await s.bus.dispatch(
        {
          type: 'user.credential_set',
          payload: pinChangedPayload('usr-cash', '2026-12-01T09:00:00.000Z'),
        },
        s.ctx('usr-cash'),
      );
      expect((cashier.payload as { signature?: string }).signature).toBeUndefined();
      expect(asked).toHaveLength(2);
    } finally {
      await s.db.destroy();
    }
  });

  it('a new password keeps one own key, and gives anyone else a new one', async () => {
    const s = await shop();
    try {
      const secret = await unlockOrMakeKey(s.ledger, 'usr-owner', PASSWORD);
      if (!secret) throw new Error('no key');
      const mine = await readSigningKey(s.db, 'usr-owner');
      markOwnerConfirmed('usr-owner', Date.now(), secret);
      const rewrapped = await keyForNewPassword('usr-owner', 'password-456', 'usr-owner');
      expect(rewrapped.publicKey).toBe(mine?.publicKey);
      expect(await unlockSigningKey(rewrapped, 'password-456')).toBe(secret);
      const theirs = await keyForNewPassword('usr-cash', 'password-789', 'usr-owner');
      expect(theirs.publicKey).not.toBe(mine?.publicKey);
    } finally {
      await s.db.destroy();
    }
  });

  it('a key still under the password from before is opened once with it and moved', async () => {
    const s = await shop();
    try {
      const secret = await unlockOrMakeKey(s.ledger, 'usr-owner', PASSWORD);
      const before = await readSigningKey(s.db, 'usr-owner');
      if (!secret || !before) throw new Error('no key');
      // What a till that did not keep keys leaves: a new password, the key still under the old one.
      await s.bus.dispatch(
        {
          type: 'user.credential_set',
          payload: {
            ...(await buildCredentialPayload('usr-owner', 'password', 'password-456', 'x', {
              password: fast,
            })),
            signingKey: before,
          },
        },
        { ...s.ctx('usr-owner'), signOp: (m: Uint8Array) => signOpWith(secret, m) },
      );
      expect(await unlockOrMakeKey(s.ledger, 'usr-owner', 'password-456')).toBeNull();
      expect(
        await moveKeyToPassword(s.ledger, 'usr-owner', 'not-the-old-one', 'password-456'),
      ).toBeNull();
      expect(await moveKeyToPassword(s.ledger, 'usr-owner', PASSWORD, 'password-456')).toBe(secret);
      const after = await readSigningKey(s.db, 'usr-owner');
      expect(after?.publicKey).toBe(before.publicKey);
      expect(await unlockOrMakeKey(s.ledger, 'usr-owner', 'password-456')).toBe(secret);
    } finally {
      await s.db.destroy();
    }
  });
});
