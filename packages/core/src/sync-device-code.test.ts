/**
 * Showing the add-device code (ADR-025 §6, #88) hands over the means to read every op: it needs
 * `settings.manage` in the command layer, not only in the screen, and it is on the record. Made-up
 * data only.
 */
import { describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import { listAuditEntries } from './audit.js';
import { PermissionDeniedError } from './authorization.js';
import { setupHarness } from './test-harness.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };

async function staffed() {
  const h = await setupHarness();
  for (const [userId, role, actor] of [
    ['usr-owner', 'owner', 'bootstrap'],
    ['usr-cash', 'cashier', 'usr-owner'],
  ] as const) {
    const payload = await buildUserCreatedPayload(
      {
        userId,
        displayName: userId,
        role,
        pin: '1234',
        password: role === 'owner' ? 'password-123' : null,
        createdAt: new Date().toISOString(),
      },
      { pin: FAST, password: FAST },
    );
    await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
  }
  return h;
}

const shown = (pairingIssued: boolean) => ({
  type: 'sync.device_code_shown' as const,
  payload: { shownAt: '2026-12-04T10:00:00.000Z', keyCreated: true, pairingIssued },
});

describe('the add-device code', () => {
  it('a cashier may not show it: refused before anything is made, and refused as an op', async () => {
    const h = await staffed();
    try {
      await expect(
        h.bus.assertMayDispatch(shown(true), h.ctx({ actorUserId: 'usr-cash' })),
      ).rejects.toBeInstanceOf(PermissionDeniedError);
      await expect(
        h.bus.dispatch(shown(true), h.ctx({ actorUserId: 'usr-cash' })),
      ).rejects.toBeInstanceOf(PermissionDeniedError);
    } finally {
      h.close();
    }
  });

  it('the owner may, and the audit says who showed it and what it issued (no secret)', async () => {
    const h = await staffed();
    try {
      await h.bus.assertMayDispatch(shown(true), h.ctx({ actorUserId: 'usr-owner' }));
      await h.bus.dispatch(shown(false), h.ctx({ actorUserId: 'usr-owner' }));
      const page = await listAuditEntries(h.db, { categories: ['settings'] });
      const entry = page.entries.find((e) => e.type === 'sync.device_code_shown');
      expect(entry?.summary).toBe(
        'Showed the code to add a phone or another computer (the sync key was made) (no pairing token: offline)',
      );
      expect(entry?.actorName).toBe('usr-owner');
    } finally {
      h.close();
    }
  });
});
