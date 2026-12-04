/**
 * Sync on the web side (ADR-025 §6): the join link, the status words, and the service running real
 * rounds between two in-memory ledgers over the in-memory relay. Made-up data only.
 */
import { CommandBus, type CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { MemoryRelay } from '@dawa/sync';
import { describe, expect, it } from 'vitest';
import {
  describeSyncStatus,
  getSyncStatus,
  onRemoteChanges,
  REMOVED_DEVICE_MESSAGE,
  SyncService,
  unsyncableDeviceId,
  type SyncStatus,
} from './service.js';
import { isValidKey, joinUrl, newSyncKey, parseJoin } from './sync-key.js';

describe('join link', () => {
  it('carries the key only in the fragment and reads back exactly', () => {
    const key = newSyncKey();
    expect(isValidKey(key)).toBe(true);
    const pairing = 'Pt0kenSim_0123456789abcdefABCD';
    const url = joinUrl('https://app.dawatill.app/', {
      key,
      licenceId: 'lic_TEST01',
      fromDevice: 'dev-web-pc01',
      pharmacy: 'Sim Pharmacy & Co',
      pairing,
    });
    const u = new URL(url);
    expect(u.search).not.toContain(key);
    expect(u.search).not.toContain(pairing);
    expect(u.hash).toBe(`#k=${key}&p=${pairing}`);
    expect(parseJoin(u.search, u.hash)).toEqual({
      key,
      licenceId: 'lic_TEST01',
      fromDevice: 'dev-web-pc01',
      pharmacy: 'Sim Pharmacy & Co',
      pairing,
    });
    // A code made while the PC was offline has no pairing token.
    const offline = new URL(
      joinUrl('https://app.dawatill.app/', {
        key,
        licenceId: 'lic_TEST01',
        fromDevice: 'x',
        pharmacy: 'y',
      }),
    );
    expect(parseJoin(offline.search, offline.hash)?.pairing).toBeUndefined();
  });

  it('refuses a damaged or missing key', () => {
    expect(parseJoin('?join=lic_X', '#k=short')).toBeNull();
    expect(parseJoin('?join=lic_X', '')).toBeNull();
    expect(parseJoin('?other=1', `#k=${newSyncKey()}`)).toBeNull();
  });
});

describe('sync status words', () => {
  const base: SyncStatus = {
    state: 'idle',
    lastSyncedAt: 1_000_000,
    pending: 0,
    offline: false,
    block: null,
    received: 0,
    replayPending: false,
    replaying: false,
  };
  it('says when it last synced and what is waiting', () => {
    expect(describeSyncStatus(base, 1_010_000)).toEqual({ tone: 'ok', label: 'Synced 10 s ago' });
    expect(describeSyncStatus({ ...base, replayPending: true }, 0).label).toBe(
      'Changes from other devices show when the till is free',
    );
    expect(describeSyncStatus({ ...base, offline: true, pending: 12 }, 0).label).toBe(
      'Offline, 12 changes waiting',
    );
    expect(describeSyncStatus({ ...base, pending: 1 }, 1_000_000).label).toBe(
      'Synced 0 s ago, 1 change waiting',
    );
    expect(
      describeSyncStatus(
        { ...base, block: { reason: 'update_app', message: 'Update this device.' } },
        0,
      ),
    ).toEqual({ tone: 'bad', label: 'Sync stopped: Update this device.' });
  });

  it('never syncs the fallback device id of a browser that keeps no data', () => {
    expect(unsyncableDeviceId('dev-web-local')).toMatch(/cannot sync/);
    expect(unsyncableDeviceId('dev-web-k3x9a2b1')).toBeNull();
  });
});

async function ledger(deviceId: string) {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  return { db, bus: await CommandBus.open(db, deviceId, 'unenforced') };
}

describe('SyncService', () => {
  it('moves a product from the PC to the phone and reports the phone up to date', async () => {
    const relay = new MemoryRelay();
    const pc = await ledger('dev-web-pc000001');
    const phone = await ledger('dev-web-ph000001');
    try {
      const ctx: CommandContext = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId: 'dev-web-pc000001',
        actorUserId: 'usr-1',
      };
      await pc.bus.dispatch(
        {
          type: 'product.upserted',
          payload: { productId: 'prod-1', fields: { brandName: 'Sim Amoxicillin 250' } },
        },
        ctx,
      );
      const pcSync = new SyncService({
        ...pc,
        deviceId: ctx.deviceId,
        relay: relay.view(ctx.deviceId),
        manual: true,
      });
      pcSync.start();
      expect(getSyncStatus().pending).toBeGreaterThanOrEqual(0);
      await pcSync.run();
      expect(getSyncStatus()).toMatchObject({ pending: 0, offline: false, block: null });

      let changed = 0;
      const off = onRemoteChanges(() => (changed += 1));
      const phoneSync = new SyncService({
        ...phone,
        deviceId: 'dev-web-ph000001',
        relay: relay.view('dev-web-ph000001'),
        manual: true,
      });
      phoneSync.start();
      await phoneSync.run();
      off();
      expect(changed).toBe(1);
      const p = await phone.db
        .selectFrom('products')
        .select('brand_name')
        .where('id', '=', 'prod-1')
        .executeTakeFirst();
      expect(p?.brand_name).toBe('Sim Amoxicillin 250');

      relay.offline = true;
      await phoneSync.run();
      expect(getSyncStatus().offline).toBe(true);
      phoneSync.stop();
      expect(getSyncStatus().state).toBe('off');
    } finally {
      await pc.db.destroy();
      await phone.db.destroy();
    }
  });
});

describe('storage safety words', () => {
  it('warns an iPhone in Safari, not the desktop app or an installed app with kept data', async () => {
    const { storageWarning, detectIos } = await import('./storage.js');
    const ios = detectIos('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'iPhone', 5);
    expect(ios).toBe(true);
    expect(detectIos('Mozilla/5.0 (Linux; Android 14)', 'Linux armv8l', 5)).toBe(false);
    expect(
      storageWarning({ desktopShell: false, ios, standalone: false, persisted: null }),
    ).toMatch(/Home Screen/);
    expect(
      storageWarning({ desktopShell: false, ios, standalone: true, persisted: true }),
    ).toBeNull();
    expect(
      storageWarning({ desktopShell: false, ios: false, standalone: false, persisted: false }),
    ).toMatch(/clear/);
    expect(
      storageWarning({ desktopShell: true, ios: false, standalone: false, persisted: false }),
    ).toBeNull();
  });
});

describe('devices of earlier licence revisions', () => {
  it('lists a till removed since, from verified revisions only', async () => {
    const lic = await import('@dawa/licensing');
    const { formerDevicesFromLedger } = await import('./cloud-relay.js');
    const vendor = lic.generateKeyPair();
    const forger = lic.generateKeyPair();
    const dev = (id: string) => ({
      deviceId: id,
      pubKey: lic.generateKeyPair().publicKeyHex,
      fingerprintHash: 'a'.repeat(64),
      activatedAt: '2026-12-01T08:00:00.000Z',
    });
    const pcDev = dev('dev-web-pc000001');
    const oldTill = dev('dev-web-till0001');
    const v1 = lic.issueLicence(
      {
        type: 'perpetual',
        tenant: {
          legalName: 'SIM PHARMACY LTD',
          tradingName: 'Sim Pharmacy',
          premisesLicenceNo: 'SIM/0001',
          address: 'Sim Road',
          tin: null,
        },
        licenceProfile: 'retail_pharmacy',
        seats: 3,
        maintenanceUntil: '2099-12-31',
        nowMs: Date.UTC(2026, 11, 1),
      },
      vendor.secretKeyHex,
    );
    const withTill = lic.reissue(
      v1,
      { devices: [pcDev, oldTill] },
      vendor.secretKeyHex,
      Date.UTC(2026, 11, 2),
    );
    const current = lic.reissue(
      withTill,
      { devices: [pcDev] },
      vendor.secretKeyHex,
      Date.UTC(2026, 11, 3),
    );
    const forged = lic.reissue(
      withTill,
      { devices: [pcDev, dev('dev-web-evil0001')] },
      forger.secretKeyHex,
      Date.UTC(2026, 11, 4),
    );

    const { db } = await ledger('dev-web-pc000001');
    try {
      let seq = 0;
      for (const l of [withTill, current, forged]) {
        seq += 1;
        await db
          .insertInto('ops')
          .values({
            id: `op-${String(seq)}`,
            tenant_id: 'ten-local',
            branch_id: 'br-main',
            device_id: 'dev-web-pc000001',
            seq,
            hlc: `${String(1_764_000_000_000 + seq)}-0000-dev-web-pc000001`,
            actor_user_id: 'usr-1',
            approver_user_id: null,
            type: 'licence.installed',
            payload: JSON.stringify({
              licenceJson: JSON.stringify(l),
              installedAt: '2026-12-03T08:00:00.000Z',
            }),
            schema_version: 1,
            prev_hash: '0'.repeat(64),
            hash: '0'.repeat(64),
          })
          .execute();
      }
      const former = await formerDevicesFromLedger(
        db,
        current.devices,
        current.licenceId,
        [vendor.publicKeyHex],
        false,
      );
      expect(former.map((d) => d.deviceId)).toEqual(['dev-web-till0001']);
    } finally {
      await db.destroy();
    }
  });
});

describe('deferred replay at idle moments', () => {
  it('waits while the till is busy, then shows the other devices changes', async () => {
    const relay = new MemoryRelay();
    const pc = await ledger('dev-web-pc000002');
    const phone = await ledger('dev-web-ph000002');
    let idle = false;
    try {
      const pcCtx = (now: number): CommandContext => ({
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId: 'dev-web-pc000002',
        actorUserId: 'usr-1',
        nowMs: now,
      });
      const T = Date.UTC(2026, 11, 4, 8);
      await pc.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p1', fields: { brandName: 'Sim A' } } },
        pcCtx(T),
      );
      const pcSync = new SyncService({
        ...pc,
        deviceId: 'dev-web-pc000002',
        relay: relay.view('dev-web-pc000002'),
        manual: true,
        now: () => T + 1_000,
        isIdle: () => idle,
      });
      const phoneSync = new SyncService({
        ...phone,
        deviceId: 'dev-web-ph000002',
        relay: relay.view('dev-web-ph000002'),
        manual: true,
        now: () => T + 1_000,
      });
      pcSync.start();
      await pcSync.run();
      await phoneSync.run();
      // The phone removes the product (an order-sensitive op) at T+1 min while the PC, not knowing,
      // renames it at T+2 min: the phone's op reaches the PC late and needs a replay.
      await phone.bus.dispatch(
        { type: 'product.removed', payload: { productId: 'p1', reason: 'Added by mistake' } },
        { ...pcCtx(T + 60_000), deviceId: 'dev-web-ph000002' },
      );
      await pc.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p1', fields: { brandName: 'Sim B' } } },
        pcCtx(T + 120_000),
      );
      await phoneSync.run();
      const pcReport = await pcSync.engine.syncOnce();
      expect(pcReport).toMatchObject({ replayDue: true, blocked: null });
      await pcSync.run();
      expect(getSyncStatus().replayPending).toBe(true);
      expect(await pcSync.replayIfIdle()).toBe(false); // a cart is open
      idle = true;
      expect(await pcSync.replayIfIdle()).toBe(true);
      const p = await pc.db
        .selectFrom('products')
        .select('lifecycle')
        .where('id', '=', 'p1')
        .executeTakeFirst();
      expect(p?.lifecycle).toBe('removed');
      expect(getSyncStatus()).toMatchObject({ replayPending: false, replaying: false });
      pcSync.stop();
    } finally {
      await pc.db.destroy();
      await phone.db.destroy();
    }
  });
});

describe('licence cut-off', () => {
  it('a device removed from the licence stops with plain words and keeps its unsent changes', async () => {
    const phone = await ledger('dev-web-ph000003');
    try {
      await phone.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p9', fields: { brandName: 'Sim C' } } },
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId: 'dev-web-ph000003',
          actorUserId: 'usr-1',
        },
      );
      const refused = (): never => {
        const err = new Error(
          'This computer has an old copy of the licence. Load the current licence file.',
        ) as Error & { status: number };
        err.name = 'SyncHttpError';
        err.status = 403;
        throw err;
      };
      let asked = 0;
      const sync = new SyncService({
        ...phone,
        deviceId: 'dev-web-ph000003',
        relay: { relayId: 'cloud:test', kind: 'cloud', push: refused, pull: refused },
        manual: true,
        // The newest revision does not list this phone: nothing to install.
        onOldLicence: async () => {
          asked += 1;
          return false;
        },
      });
      sync.start();
      await sync.run();
      expect(asked).toBe(1);
      expect(getSyncStatus().block).toEqual({ reason: 'licence', message: REMOVED_DEVICE_MESSAGE });
      expect(getSyncStatus().pending).toBe(1);
      expect(await phone.db.selectFrom('ops').select('id').execute()).toHaveLength(1);
      sync.stop();
    } finally {
      await phone.db.destroy();
    }
  });
});

describe('a till that is never idle', () => {
  it('still replays once the change has waited a quarter of an hour, if no cart is open', async () => {
    const pc = await ledger('dev-web-pc000004');
    try {
      const T = Date.UTC(2026, 11, 4, 9);
      const sync = new SyncService({
        ...pc,
        deviceId: 'dev-web-pc000004',
        relay: new MemoryRelay().view('dev-web-pc000004'),
        manual: true,
        now: () => T,
      });
      sync.start();
      const due = (at: number) =>
        pc.db
          .insertInto('sync_local')
          .values({ key: 'replay_due', value: new Date(at).toISOString() })
          .onConflict((oc) => oc.column('key').doUpdateSet({ value: new Date(at).toISOString() }))
          .execute();
      // Someone typed a moment ago (the module's own start counts as input): not idle.
      await due(T - 60_000);
      expect(await sync.replayIfIdle()).toBe(false);
      await due(T - 16 * 60_000);
      expect(await sync.replayIfIdle()).toBe(true);
      sync.stop();
    } finally {
      await pc.db.destroy();
    }
  });
});
