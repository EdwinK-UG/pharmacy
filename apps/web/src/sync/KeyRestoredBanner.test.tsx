import { buildUserCreatedPayload, CommandBus, KEY_AFTER_RESTORE_CONFLICT } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyRestoredNotice } from './KeyRestoredBanner.js';
import { markSeen, unseenKeyRestoredNotices } from './key-restored.js';

const { getAppLedger } = vi.hoisted(() => ({ getAppLedger: vi.fn() }));
vi.mock('../db/client.js', () => ({ getAppLedger }));

function fakeStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    get length() {
      return m.size;
    },
  };
}

beforeEach(() => {
  (globalThis as { localStorage?: Storage }).localStorage = fakeStorage();
});

afterEach(() => {
  delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe('a new password set straight after a restore', () => {
  it('is shown to owners until marked seen on this till', async () => {
    const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
    try {
      await runLedgerMigrations(db);
      const bus = await CommandBus.open(db, 'dev-web-kr000001', 'unenforced');
      await bus.dispatch(
        {
          type: 'user.created',
          payload: await buildUserCreatedPayload(
            {
              userId: 'usr-grace',
              displayName: 'Grace',
              role: 'owner',
              pin: '135790',
              password: 'password-123',
              createdAt: '2026-12-01T08:00:00.000Z',
            },
            { pin: { N: 2 ** 10, r: 8, p: 1 }, password: { N: 2 ** 10, r: 8, p: 1 } },
          ),
        },
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId: 'dev-web-kr000001',
          actorUserId: 'usr-grace',
        },
      );
      for (const [id, hlc] of [
        ['op-key-1', '1796108400000-0000-TILL-2'],
        ['op-key-2', '1796108500000-0000-TILL-2'],
      ] as const) {
        await db
          .insertInto('sync_conflicts')
          .values({
            op_id: id,
            kind: KEY_AFTER_RESTORE_CONFLICT,
            code: 'op-restore',
            winner_id: 'usr-grace',
            winner_product_id: null,
            loser_id: id,
            loser_product_id: null,
            device_id: 'TILL-2',
            at_hlc: hlc,
          })
          .execute();
      }
      getAppLedger.mockResolvedValue({ db });
      const notices = await unseenKeyRestoredNotices();
      expect(notices.map((n) => n.id)).toEqual(['op-key-2', 'op-key-1']);
      expect(notices[0]?.text).toMatch(/^Grace set a new password on device TILL-2 /);
      const html = renderToStaticMarkup(
        <KeyRestoredNotice text={notices[0]?.text ?? ''} more={1} onSeen={() => undefined} />,
      );
      expect(html).toContain('data-testid="key-restored-seen"');
      expect(html).toContain('(1 more like this under Devices &amp; sync.)');
      markSeen(notices.map((n) => n.id));
      expect(await unseenKeyRestoredNotices()).toEqual([]);
    } finally {
      await db.destroy();
    }
  });
});
