/**
 * Removing a device in the app (ADR-026) is the owner's call: refused to anyone else, even a role
 * the owner gave "Change owner settings", before the cloud is asked; and it is on the record.
 * Made-up data only.
 */
import { describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import { listAuditEntries } from './audit.js';
import { PermissionDeniedError } from './authorization.js';
import { DEFAULT_ROLE_PERMISSIONS } from './permissions.js';
import { setupHarness } from './test-harness.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };

async function staffed() {
  const h = await setupHarness();
  for (const [userId, role, actor] of [
    ['usr-owner', 'owner', 'bootstrap'],
    ['usr-pharm', 'pharmacist', 'usr-owner'],
  ] as const) {
    const payload = await buildUserCreatedPayload(
      {
        userId,
        displayName: userId,
        role,
        pin: '1234',
        password: 'password-123',
        createdAt: new Date().toISOString(),
      },
      { pin: FAST, password: FAST },
    );
    await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
  }
  // The owner lets pharmacists change owner settings: removing a device stays the owner's.
  await h.bus.dispatch(
    {
      type: 'role.permissions_set',
      payload: {
        role: 'pharmacist',
        allow: [...DEFAULT_ROLE_PERMISSIONS.pharmacist.allow, 'settings.manage'],
        request: [...DEFAULT_ROLE_PERMISSIONS.pharmacist.request],
      },
    },
    h.ctx({ actorUserId: 'usr-owner' }),
  );
  return h;
}

const removed = (reason: 'lost' | 'retired') => ({
  type: 'sync.device_removed' as const,
  payload: {
    deviceId: 'dev-phone-1',
    pubKey: 'a'.repeat(64),
    reason,
    lastSeq: 12,
    removedAt: '2026-12-05T10:00:00.000Z',
  },
});

describe('removing a device', () => {
  it('only an owner may: refused before the cloud is asked, and refused as an op', async () => {
    const h = await staffed();
    try {
      const pharm = h.ctx({ actorUserId: 'usr-pharm' });
      await expect(h.bus.assertMayDispatch(removed('lost'), pharm)).rejects.toBeInstanceOf(
        PermissionDeniedError,
      );
      await expect(h.bus.dispatch(removed('lost'), pharm)).rejects.toBeInstanceOf(
        PermissionDeniedError,
      );
    } finally {
      h.close();
    }
  });

  it('the owner may, and the audit says what was removed and from where on', async () => {
    const h = await staffed();
    try {
      const owner = h.ctx({ actorUserId: 'usr-owner' });
      await h.bus.assertMayDispatch(removed('lost'), owner);
      await h.bus.dispatch(removed('lost'), owner);
      await h.bus.dispatch(removed('retired'), owner);
      const page = await listAuditEntries(h.db, { categories: ['settings'] });
      const entries = page.entries.filter((e) => e.type === 'sync.device_removed');
      expect(entries.map((e) => e.summary).sort()).toEqual([
        'Removed device dev-phone-1 (lost); its changes after 12 are refused',
        'Retired this device (dev-phone-1): it sent everything, then stopped',
      ]);
      expect(entries[0]?.actorName).toBe('usr-owner');
    } finally {
      h.close();
    }
  });

  it('a request to remove an older device, and its cancelling, are on the record too', async () => {
    const h = await staffed();
    try {
      const owner = h.ctx({ actorUserId: 'usr-owner' });
      const base = removed('lost').payload;
      await h.bus.dispatch(
        { type: 'sync.device_removed', payload: { ...base, stage: 'requested', lastSeq: 0 } },
        owner,
      );
      await h.bus.dispatch(
        { type: 'sync.device_removed', payload: { ...base, stage: 'cancelled', lastSeq: 0 } },
        owner,
      );
      await expect(
        h.bus.dispatch(
          { type: 'sync.device_removed', payload: { ...base, stage: 'requested' } },
          h.ctx({ actorUserId: 'usr-pharm' }),
        ),
      ).rejects.toBeInstanceOf(PermissionDeniedError);
      const page = await listAuditEntries(h.db, { categories: ['settings'] });
      expect(
        page.entries
          .filter((e) => e.type === 'sync.device_removed')
          .map((e) => e.summary)
          .sort(),
      ).toEqual([
        'Asked to remove device dev-phone-1 (lost) from 2026-12-05T10:00:00.000Z, unless cancelled',
        'Cancelled the removal of device dev-phone-1',
      ]);
    } finally {
      h.close();
    }
  });
});
