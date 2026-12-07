import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandBus } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { CloudSyncTransport, type CloudTransportOptions } from '@dawa/sync';
import { testPharmacy } from '@dawa/sync/lan-testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCloudRelay } from './cloud-relay.js';

const { getAppLedger, transportOptions } = vi.hoisted(() => ({
  getAppLedger: vi.fn(),
  transportOptions: vi.fn<(options: CloudTransportOptions) => void>(),
}));

vi.mock('../db/client.js', () => ({ getAppLedger }));
vi.mock('../phone-link/relay-url.js', () => ({ relayBaseUrl: () => 'https://relay.test' }));
vi.mock('@dawa/sync', async (importOriginal) => {
  const sync = await importOriginal<typeof import('@dawa/sync')>();
  return {
    ...sync,
    createCloudTransport: (options: CloudTransportOptions) => {
      transportOptions(options);
      return sync.createCloudTransport(options);
    },
  };
});

async function relayContext() {
  const pharmacy = await testPharmacy(['current-till']);
  const licence = pharmacy.licence();
  return {
    deviceId: 'current-till',
    licence,
    licenceJson: JSON.stringify(licence),
    syncKey: pharmacy.syncKey,
  };
}

describe('removed history in the web cloud relay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('finds the exact removal bound already in the local ledger', async () => {
    const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
    try {
      await runLedgerMigrations(db);
      const bus = await CommandBus.open(db, 'removed-till', 'unenforced');
      const op = await bus.dispatch(
        {
          type: 'product.upserted',
          payload: { productId: 'p-test', fields: { brandName: 'Test' } },
        },
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId: 'removed-till',
          actorUserId: 'test-user',
        },
      );
      getAppLedger.mockResolvedValue({ db });
      const init = vi.spyOn(CloudSyncTransport.prototype, 'init');
      await createCloudRelay(await relayContext());
      const check = init.mock.lastCall?.[0].hasHistoryBound;
      expect(await check?.(op.deviceId, op.seq, op.hash)).toBe(true);
      expect(await check?.(op.deviceId, op.seq + 1, op.hash)).toBe(false);
      expect(await check?.('other-till', op.seq, op.hash)).toBe(false);
      expect(await check?.(op.deviceId, op.seq, 'f'.repeat(64))).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('keeps each removed-history row when the ledger and the relay are reopened', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dawa-removed-history-'));
    const file = join(dir, 'ledger.sqlite');
    let db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(file));
    try {
      await runLedgerMigrations(db);
      const ctx = await relayContext();
      getAppLedger.mockResolvedValue({ db });
      await createCloudRelay(ctx);
      const first = transportOptions.mock.lastCall?.[0].state;
      const proof = 'removed-history:test:proof:1';
      const delivery = 'removed-history:test:delivery';
      await first?.set(proof, 'saved proof range');
      await first?.set(delivery, 'saved delivery page');
      await first?.set('session-only', 'in memory');
      await db.destroy();

      db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(file));
      getAppLedger.mockResolvedValue({ db });
      await createCloudRelay(ctx);
      const restarted = transportOptions.mock.lastCall?.[0].state;
      expect(restarted).not.toBe(first);
      expect(await restarted?.get(proof)).toBe('saved proof range');
      expect(await restarted?.get(delivery)).toBe('saved delivery page');
      expect(await restarted?.get('session-only')).toBeNull();
    } finally {
      await db.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
