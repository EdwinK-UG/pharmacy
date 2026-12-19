/**
 * Sync on the web side (ADR-025 §6): the join link, the status words, and the service running real
 * rounds between two in-memory ledgers over the in-memory relay. Made-up data only.
 */
import { CommandBus, quickAddProduct, type CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { MemoryRelay, type HeadFinding } from '@dawa/sync';
import { describe, expect, it } from 'vitest';
import { PosCatalogueStore } from '../pos/catalogue.js';
import { countJoinChanges, joinRoundComplete } from './join-progress.js';
import {
  describeSyncStatus,
  getSyncStatus,
  BEACONS_EVERY_MS,
  HEADS_EVERY_MS,
  onRemoteChanges,
  REMOVED_DEVICE_MESSAGE,
  SyncService,
  unsyncableDeviceId,
  type SyncStatus,
} from './service.js';
import { describeHeadFindings, heldBeyondRemoval, ledgerHeads } from './heads.js';
import {
  isValidKey,
  joinLinkIncomplete,
  joinUrl,
  newSyncKey,
  parseJoin,
  parsePastedJoin,
} from './sync-key.js';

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
    // Nothing but the bare flag reaches the app host: the rest is in the fragment.
    expect(u.search).toBe('?join');
    expect(u.hash).toContain(`k=${key}`);
    expect(u.hash).toContain(`p=${pairing}`);
    expect(u.hash).toContain('l=lic_TEST01');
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

  it('carries what the showing device knows the key keeps out, in the fragment (#131 review S4)', () => {
    const key = newSyncKey();
    const gone = `dev-web-ph000001|${'a'.repeat(64)}`;
    // Any printable character the relay takes in a device id, `.`, `:`, `,` and `|` included.
    const odd = `till.1:a,b|c|${'d'.repeat(64)}`;
    const removed = [
      gone,
      odd,
      ...Array.from({ length: 20 }, (_, i) => `dev-${String(i)}|${'b'.repeat(64)}`),
    ];
    const u = new URL(
      joinUrl('https://app.dawatill.app/', {
        key,
        licenceId: 'lic_TEST01',
        fromDevice: 'x',
        pharmacy: 'y',
        removed,
      }),
    );
    expect(u.search).toBe('?join');
    const back = parseJoin(u.search, u.hash)?.removed ?? [];
    // At most 16, in order.
    expect(back).toEqual(removed.slice(0, 16));
    // Anything that is not `deviceId|pubKey` is dropped.
    const k = newSyncKey();
    expect(back).toContain(odd);
    expect(
      parseJoin(
        '?join',
        `#l=lic_X&k=${k}&r=${encodeURIComponent(`${gone} x|y a b|${'c'.repeat(64)} sp ace|${'c'.repeat(63)}`)}`,
      )?.removed,
    ).toEqual([gone, `b|${'c'.repeat(64)}`]);
    expect(parseJoin('?join', `#l=lic_X&k=${k}`)?.removed).toBeUndefined();
  });

  it('refuses a damaged or missing key', () => {
    expect(parseJoin('?join=lic_X', '#k=short')).toBeNull();
    expect(parseJoin('?join=lic_X', '')).toBeNull();
    expect(parseJoin('?other=1', `#k=${newSyncKey()}`)).toBeNull();
    expect(parseJoin('?join', `#k=${newSyncKey()}`)).toBeNull(); // no licence
    // A link from an earlier version (licence and names in the query) still reads.
    const k = newSyncKey();
    expect(parseJoin('?join=lic_OLD&from=dev-x&name=Sim', `#k=${k}`)).toEqual({
      licenceId: 'lic_OLD',
      key: k,
      fromDevice: 'dev-x',
      pharmacy: 'Sim',
    });
  });
});

describe('sync status words', () => {
  const base: SyncStatus = {
    state: 'idle',
    lastSyncedAt: 1_000_000,
    pending: 0,
    sentThroughPc: 0,
    offline: false,
    block: null,
    received: 0,
    replayPending: false,
    replaying: false,
    replayProgress: null,
    headWarning: null,
    removalWarning: null,
    clockWarning: null,
    keyChangeWarning: null,
    removalRequests: [],
    pendingWipe: null,
    removalProblems: {},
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

  it.each(['removed_history_checking', 'removed_history_incomplete'] as const)(
    'shows %s as progress',
    (reason) => {
      const message = 'Still checking the removed device’s history.';
      expect(describeSyncStatus({ ...base, block: { reason, message } }, 0)).toEqual({
        tone: 'low',
        label: message,
      });
    },
  );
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
      expect(await countJoinChanges(pc.db, ctx.deviceId)).toBe(0);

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

      await phoneSync.run();
      expect(getSyncStatus().received).toBe(0);
      expect(await countJoinChanges(phone.db, 'dev-web-ph000001')).toBe(1);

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

  it.each(['warm', 'rebuilding'] as const)(
    'refreshes the %s Sell catalogue while a pull is committed and upload fails',
    async (state) => {
      const relay = new MemoryRelay();
      const sourceId = 'dev-web-source';
      const tillId = 'dev-web-sell';
      const source = await ledger(sourceId);
      const till = await ledger(tillId);
      const now = Date.UTC(2026, 11, 4, 8);
      const context = (deviceId: string, nowMs: number): CommandContext => ({
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        actorUserId: 'usr-owner',
        nowMs,
      });
      const outbound = Promise.withResolvers<undefined>();
      const enteredPush = Promise.withResolvers<undefined>();
      const waitingBuild = Promise.withResolvers<undefined>();
      const enteredBuild = Promise.withResolvers<undefined>();
      let holdPush = false;
      let holdBuild = false;
      const view = relay.view(tillId);
      const remote = new SyncService({
        ...source,
        deviceId: sourceId,
        relay: relay.view(sourceId),
        manual: true,
      });
      const local = new SyncService({
        ...till,
        deviceId: tillId,
        manual: true,
        relay: {
          ...view,
          push: async (...args) => {
            if (holdPush) {
              enteredPush.resolve(undefined);
              await outbound.promise;
            }
            return view.push(...args);
          },
        },
      });
      const catalogue = new PosCatalogueStore({
        getDb: () => Promise.resolve(till.db),
        createSearch: () => ({
          async build() {
            if (!holdBuild) return;
            holdBuild = false;
            enteredBuild.resolve(undefined);
            await waitingBuild.promise;
          },
          updateStock: () => Promise.resolve(),
          search: () => Promise.resolve([]),
          dispose: () => undefined,
        }),
      });
      const price = () =>
        catalogue.snapshot().productsById.get('test-syrup')?.units[0]?.sellPriceUgx;
      let notifications = 0;
      const off = onRemoteChanges(() => {
        catalogue.markStale();
        notifications += 1;
      });
      try {
        await quickAddProduct(
          source.bus,
          {
            productId: 'test-syrup',
            brandName: 'Fictitious Syrup',
            regClass: 'OTC',
            units: [
              {
                level: 'bottle',
                name: 'Bottle',
                baseQty: 1,
                sellPriceUgx: 2500,
                splittable: false,
              },
            ],
          },
          context(sourceId, now),
        );
        await source.bus.dispatch(
          {
            type: 'supplier.upserted',
            payload: { supplierId: 'test-supplier', fields: { name: 'Fictitious Supplier' } },
          },
          context(sourceId, now + 1),
        );
        await remote.run();
        await local.run();
        await catalogue.ensureCurrent(0);
        expect(price()).toBe(2500);
        notifications = 0;
        let previousLoad: Promise<unknown> | undefined;
        if (state === 'rebuilding') {
          holdBuild = true;
          previousLoad = catalogue.reloadAll();
          await enteredBuild.promise;
        }
        await source.bus.dispatch(
          {
            type: 'grn.posted',
            payload: {
              grnId: 'test-grn',
              grnNo: 'GRN-TEST-000001',
              invoiceNo: 'TEST-01',
              supplierId: 'test-supplier',
              invoiceDate: '2026-12-04',
              verifiedBy: 'usr-owner',
              postedAt: new Date(now + 2).toISOString(),
              subtotalUgx: 3000,
              taxUgx: 0,
              discountUgx: 0,
              totalUgx: 3000,
              payableId: 'test-ap',
              lines: [
                {
                  lineId: 'test-line',
                  movementId: 'test-movement',
                  batchId: 'test-batch',
                  productId: 'test-syrup',
                  description: 'Fictitious Syrup',
                  invoicedQty: 1,
                  receivedQty: 1,
                  freeQty: 0,
                  unitLevel: 'bottle',
                  unitBaseQty: 1,
                  qtyBaseReceived: 1,
                  unitCostUgx: 3000,
                  costPerBaseUnitUgx: 3000,
                  lineTotalUgx: 3000,
                  batchNo: 'TEST-BATCH',
                  expiryDate: '2030-01-01',
                  verified: true,
                  newSellPriceUgx: 3800,
                },
              ],
            },
          },
          context(sourceId, now + 2),
        );
        await remote.run();
        await till.bus.dispatch(
          {
            type: 'product.upserted',
            payload: {
              productId: 'unrelated-test',
              fields: { brandName: 'Fictitious local item' },
            },
          },
          context(tillId, now + 3),
        );
        holdPush = true;
        const round = local.run();
        await enteredPush.promise;
        expect(notifications).toBe(1);
        expect(catalogue.isCurrent(0)).toBe(false);
        expect(price()).toBe(2500);
        waitingBuild.resolve(undefined);
        await previousLoad;
        await catalogue.ensureCurrent(0);
        expect(price()).toBe(3800);
        outbound.reject(new TypeError('Failed to fetch'));
        await round;
        holdPush = false;
        await local.run();
        expect(notifications).toBe(1);
        expect(catalogue.isCurrent(0)).toBe(true);
        expect(price()).toBe(3800);
      } finally {
        waitingBuild.resolve(undefined);
        outbound.resolve(undefined);
        off();
        remote.stop();
        local.stop();
        await source.db.destroy();
        await till.db.destroy();
      }
    },
  );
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
      const former = await formerDevicesFromLedger(db, current, [vendor.publicKeyHex], false);
      expect(former.map((d) => d.deviceId)).toEqual(['dev-web-till0001']);
      const newTill = dev('dev-web-new00001');
      const bounded = lic.reissue(
        current,
        {
          devices: [pcDev, newTill],
          removed: [
            {
              deviceId: oldTill.deviceId,
              pubKey: oldTill.pubKey,
              lastSeq: 1,
              lastHash: 'b'.repeat(64),
              removedAt: '2026-12-03T08:00:00.000Z',
            },
          ],
        },
        vendor.secretKeyHex,
        Date.UTC(2026, 11, 4),
      );
      const trusted = [vendor.publicKeyHex];
      // A verified earlier licence still supplies a verification key. The transport decides
      // whether the ledger already contains the signed bound.
      expect(await formerDevicesFromLedger(db, bounded, trusted, false)).toEqual([oldTill]);
      expect(await formerDevicesFromLedger(db, current, trusted, false)).toEqual([oldTill]);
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
      const applied: boolean[] = [];
      const off = onRemoteChanges(() => applied.push(true));
      try {
        const pcReport = await pcSync.engine.syncOnce();
        expect(applied).toHaveLength(0);
        expect(pcReport).toMatchObject({ replayDue: true, blocked: null });
        await pcSync.run();
        expect(getSyncStatus().replayPending).toBe(true);
        expect(await pcSync.replayIfIdle()).toBe(false); // a cart is open
        idle = true;
        // The overlay shows how far the replay is: the service publishes each step it reports.
        const seen: Array<{ done: number; total: number } | null> = [];
        const replay = pc.bus.replayIfDue.bind(pc.bus);
        pc.bus.replayIfDue = (onProgress) =>
          replay((done, total) => {
            onProgress?.(done, total);
            seen.push(getSyncStatus().replayProgress);
          });
        expect(await pcSync.replayIfIdle()).toBe(true);
        expect(applied).toHaveLength(1);
        expect(seen.length).toBeGreaterThanOrEqual(2);
        expect(seen[0]).toMatchObject({ done: 0 });
        const last = seen.at(-1);
        expect(last?.done).toBe(last?.total);
        expect(getSyncStatus().replayProgress).toBeNull();
        const p = await pc.db
          .selectFrom('products')
          .select('lifecycle')
          .where('id', '=', 'p1')
          .executeTakeFirst();
        expect(p?.lifecycle).toBe('removed');
        expect(getSyncStatus()).toMatchObject({ replayPending: false, replaying: false });
        pcSync.stop();
      } finally {
        off();
      }
    } finally {
      await pc.db.destroy();
      await phone.db.destroy();
    }
  });
});

describe('removal bound (ADR-026)', () => {
  it('can finish joining after either relay catches up, once the ledger can show its data', () => {
    const cloud = { state: 'idle' as const, lastSyncedAt: null, block: null, replayPending: false };
    const lan = { connected: true, lastSyncedAt: 1, problem: null, historyProgress: null };
    expect(joinRoundComplete(cloud, lan)).toBe(true);
    expect(joinRoundComplete(cloud, { ...lan, historyProgress: 'Checking' })).toBe(false);
    expect(joinRoundComplete({ ...cloud, replayPending: true }, lan)).toBe(false);
    expect(joinRoundComplete({ ...cloud, lastSyncedAt: 1 }, { ...lan, connected: false })).toBe(
      true,
    );
  });

  it.each([
    ['pull_page_limit', 'A sync page exceeded its size limit. Contact DawaTill.'],
    [
      'removed_history_limit',
      'A removed device’s history exceeded its verification limit. Contact DawaTill.',
    ],
  ])('reports %s as its own finding', async (code, message) => {
    const pc = await ledger('dev-web-pc000001');
    const error = Object.assign(new Error('Local test error'), {
      name: 'SyncBatchError',
      reason: { code },
    });
    const sync = new SyncService({
      ...pc,
      deviceId: 'dev-web-pc000001',
      relay: {
        relayId: 'cloud:test',
        kind: 'cloud',
        push: () => Promise.resolve({ acceptedSeq: 0 }),
        pull: () => Promise.reject(error),
      },
      manual: true,
    });
    try {
      sync.start();
      await sync.run();
      expect(getSyncStatus().block).toEqual({ reason: code, message });
    } finally {
      sync.stop();
      await pc.db.destroy();
    }
  });

  it('publishes the incomplete-history finding while the normal pull continues', async () => {
    const pc = await ledger('dev-web-pc000001');
    const historyIssue = {
      reason: 'removed_history_incomplete' as const,
      deviceId: 'removed-dev',
      message: 'A removed device’s history ends below its signed bound.',
    };
    const sync = new SyncService({
      ...pc,
      deviceId: 'dev-web-pc000001',
      relay: {
        relayId: 'cloud:test',
        kind: 'cloud',
        push: () => Promise.resolve({ acceptedSeq: 0 }),
        pull: (cursor) =>
          Promise.resolve(
            cursor === null
              ? { ops: [], cursor: '1', more: true, checkpoint: '0', historyIssue }
              : { ops: [], cursor: '2', more: false },
          ),
      },
      manual: true,
    });
    try {
      sync.start();
      await sync.run();
      expect(getSyncStatus().block).toEqual(historyIssue);
    } finally {
      sync.stop();
      await pc.db.destroy();
    }
  });

  it('changes from a device beyond its removal bound stop sync with plain words', async () => {
    const pc = await ledger('dev-web-pc000001');
    try {
      const beyond = (): never => {
        const err = new Error('A change from dev-web-ph000002 after it was removed') as Error & {
          reason: { code: string };
        };
        err.name = 'SyncBatchError';
        err.reason = { code: 'beyond_removal' };
        throw err;
      };
      const sync = new SyncService({
        ...pc,
        deviceId: 'dev-web-pc000001',
        relay: {
          relayId: 'cloud:test',
          kind: 'cloud',
          push: () => Promise.resolve({ acceptedSeq: 0 }),
          pull: beyond,
        },
        manual: true,
      });
      sync.start();
      await sync.run();
      expect(getSyncStatus().block).toMatchObject({
        reason: 'licence',
        message: expect.stringMatching(/after it was removed from the licence/),
      });
      sync.stop();
    } finally {
      await pc.db.destroy();
    }
  });
});

describe('a device paused while the vendor updates the licence', () => {
  it('says so and does not call it removed', async () => {
    const pc = await ledger('dev-web-pc000001');
    try {
      const paused = (): never => {
        const err = new Error(
          'This device is paused while the vendor updates the licence',
        ) as Error & {
          status: number;
        };
        err.name = 'SyncHttpError';
        err.status = 423;
        throw err;
      };
      const sync = new SyncService({
        ...pc,
        deviceId: 'dev-web-pc000001',
        relay: { relayId: 'cloud:test', kind: 'cloud', push: paused, pull: paused },
        manual: true,
      });
      sync.start();
      await sync.run();
      const block = getSyncStatus().block;
      expect(block?.message).toMatch(/Sync is paused: DawaTill is updating the licence/);
      expect(block?.message).not.toMatch(/no longer on the pharmacy's licence/);
      sync.stop();
    } finally {
      await pc.db.destroy();
    }
  });
});

describe('changes already held beyond a removal bound (ADR-026)', () => {
  it('are counted, flagged as a warning, never changed', async () => {
    const ph = await ledger('dev-web-ph000002');
    try {
      for (const b of ['Sim A', 'Sim B', 'Sim C']) {
        await ph.bus.dispatch(
          { type: 'product.upserted', payload: { productId: 'p1', fields: { brandName: b } } },
          {
            tenantId: 'ten-local',
            branchId: 'br-main',
            deviceId: 'dev-web-ph000002',
            actorUserId: 'usr-1',
          },
        );
      }
      const ops = await ph.db.selectFrom('ops').select(['seq', 'hash']).orderBy('seq').execute();
      const [h1] = ops.map((o) => o.hash);
      const removed = (lastSeq: number, lastHash: string) => ({
        devices: [] as Array<{ deviceId: string }>,
        removed: [{ deviceId: 'dev-web-ph000002', lastSeq, lastHash }],
      });
      expect(await heldBeyondRemoval(ph.db, removed(1, h1 ?? ''))).toEqual([
        { deviceId: 'dev-web-ph000002', count: 2 },
      ]);
      // Another op at the bound counts too; the right bound counts nothing.
      expect(await heldBeyondRemoval(ph.db, removed(3, 'f'.repeat(64)))).toEqual([
        { deviceId: 'dev-web-ph000002', count: 1 },
      ]);
      expect(await heldBeyondRemoval(ph.db, removed(3, ops[2]?.hash ?? ''))).toEqual([]);
      // Listed again (added back): not checked.
      expect(
        await heldBeyondRemoval(ph.db, {
          ...removed(1, h1 ?? ''),
          devices: [{ deviceId: 'dev-web-ph000002' }],
        }),
      ).toEqual([]);
      // The service shows it at start, and the ledger is untouched.
      const sync = new SyncService({
        ...ph,
        deviceId: 'dev-web-ph000002',
        relay: new MemoryRelay().view('dev-web-ph000002'),
        manual: true,
        licence: removed(1, h1 ?? ''),
      });
      sync.start();
      await sync.checkHeldBeyondRemoval();
      expect(getSyncStatus().removalWarning).toMatch(/holds 2 changes from dev-web-ph000002/);
      expect(await ph.db.selectFrom('ops').select('id').execute()).toHaveLength(3);
      sync.stop();
    } finally {
      await ph.db.destroy();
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

describe('a contested barcode is refused in every form a scanner sends', () => {
  it('matches the EAN-13, the 14-digit GTIN with a leading 0, and either way round', async () => {
    const { codeVariants, isContestedBarcode, isContestedScan, setContestedForTest } =
      await import('./contested.js');
    expect(codeVariants('6009900000017')).toEqual(['6009900000017', '06009900000017']);
    expect(codeVariants('06009900000017')).toEqual(['06009900000017', '6009900000017']);
    // Stored as the EAN-13.
    setContestedForTest(['6009900000017']);
    expect(isContestedBarcode('6009900000017')).toBe(true);
    expect(isContestedBarcode('06009900000017')).toBe(true);
    // A GS1 scan carries both; the lookup may match either.
    expect(isContestedScan(['06009900000017', '6009900000017'])).toBe(true);
    expect(isContestedScan([undefined, '6009900000017'])).toBe(true);
    // Stored as the GTIN-14.
    setContestedForTest(['06009900000017']);
    expect(isContestedScan(['06009900000017', null])).toBe(true);
    expect(isContestedBarcode('6009900000017')).toBe(true);
    // Another code is not refused.
    expect(isContestedBarcode('6009900000024')).toBe(false);
    setContestedForTest([]);
  });
});

describe("the Devices list's beacons", () => {
  it('are read from the relay at most once a minute, however often the list asks', async () => {
    const pc = await ledger('dev-web-pc000001');
    try {
      let now = 1_000_000;
      let reads = 0;
      const sync = new SyncService({
        ...pc,
        deviceId: 'dev-web-pc000001',
        relay: {
          relayId: 'cloud:test',
          kind: 'cloud',
          push: () => Promise.resolve({ acceptedSeq: 0 }),
          pull: () => Promise.resolve({ ops: [], cursor: '0', more: false }),
          readBeacons: () => {
            reads++;
            return Promise.resolve([{ deviceId: 'dev-web-ph000002', at: now, holds: [] }]);
          },
        },
        manual: true,
        now: () => now,
      });
      for (let i = 0; i < 20; i++) await sync.beacons();
      expect(reads).toBe(1);
      now += BEACONS_EVERY_MS - 1;
      await sync.beacons();
      expect(reads).toBe(1);
      now += 1;
      expect(await sync.beacons()).toEqual([{ deviceId: 'dev-web-ph000002', at: now, holds: [] }]);
      expect(reads).toBe(2);
    } finally {
      await pc.db.destroy();
    }
  });
});

describe('a joining device is never told to install a licence it just installed', () => {
  it('unknown device while joining: plain words; otherwise the licence hint as before', async () => {
    const m = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => m.get(k) ?? null,
        setItem: (k: string, v: string) => void m.set(k, v),
        removeItem: (k: string) => void m.delete(k),
      },
    };
    const pc = await ledger('dev-web-pc000001');
    try {
      const unknown = (): never => {
        const err = new Error('Not listed') as Error & { reason: { code: string } };
        err.name = 'SyncBatchError';
        err.reason = { code: 'unknown_device' };
        throw err;
      };
      const k = await import('./sync-key.js');
      const message = async () => {
        const sync = new SyncService({
          ...pc,
          deviceId: 'dev-web-pc000001',
          relay: {
            relayId: 'cloud:test',
            kind: 'cloud',
            push: () => Promise.resolve({ acceptedSeq: 0 }),
            pull: unknown,
          },
          manual: true,
        });
        sync.start();
        await sync.run();
        const said = getSyncStatus().block?.message ?? '';
        sync.stop();
        return said;
      };
      k.setPendingJoin({
        key: newSyncKey(),
        licenceId: 'lic_SIM01',
        fromDevice: 'dev-web-pc000009',
        pharmacy: 'Sim Pharmacy',
      });
      const joining = await message();
      expect(joining).toMatch(/could not be checked on this device/);
      expect(joining).not.toMatch(/licence/i);
      k.setPendingJoin(null);
      expect(await message()).toMatch(/Install the newest licence/);
    } finally {
      delete (globalThis as { window?: unknown }).window;
      await pc.db.destroy();
    }
  });
});

describe('only a fresh device joins (ADR-025 §6, #88)', () => {
  function withStorage() {
    const m = new Map<string, string>();
    const storage = {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    };
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    return () => delete (globalThis as { window?: unknown }).window;
  }
  const join = () => ({
    key: newSyncKey(),
    licenceId: 'lic_SIM01',
    fromDevice: 'dev-web-pc000009',
    pharmacy: 'Sim Pharmacy',
  });

  it('a new device may join; its licence and agreement do not count as data', async () => {
    const done = withStorage();
    try {
      const k = await import('./sync-key.js');
      k.setPendingJoin(join());
      expect(k.vetPendingJoin({ installedLicenceId: null, ownOps: [], canErase: true })).toBeNull();
      expect(
        k.vetPendingJoin({
          installedLicenceId: 'lic_SIM01',
          ownOps: [
            { type: 'licence.installed', actor: 'usr-system' },
            { type: 'eula.accepted', actor: 'usr-owner' },
          ],
          canErase: true,
        }),
      ).toBeNull();
      expect(k.pendingJoin()?.licenceId).toBe('lic_SIM01');
    } finally {
      done();
    }
  });

  it('a link for another pharmacy than the installed licence is dropped, nothing offered', async () => {
    const done = withStorage();
    try {
      const k = await import('./sync-key.js');
      k.setPendingJoin(join());
      const r = k.vetPendingJoin({ installedLicenceId: 'lic_OTHER', ownOps: [], canErase: true });
      expect(r).toMatchObject({ canErase: false });
      expect(r?.message).toMatch(/another pharmacy/);
      expect(k.pendingJoin()).toBeNull();
      expect(k.joinRefusal()?.message).toMatch(/another pharmacy/);
    } finally {
      done();
    }
  });

  it('a device with its own users or sales is refused with no erase on offer', async () => {
    const done = withStorage();
    try {
      const k = await import('./sync-key.js');
      k.setPendingJoin(join());
      const r = k.vetPendingJoin({
        installedLicenceId: null,
        ownOps: [
          { type: 'generic.upserted', actor: k.SEED_ACTOR },
          { type: 'user.created', actor: 'usr-owner' },
        ],
        canErase: true,
      });
      expect(r).toMatchObject({ canErase: false });
      expect(r?.join).toBeUndefined();
      expect(k.pendingJoin()).toBeNull();
    } finally {
      done();
    }
  });

  it('a device holding only the built-in catalogue may be erased and then join with the same code', async () => {
    const done = withStorage();
    try {
      const k = await import('./sync-key.js');
      const j = join();
      k.setPendingJoin(j);
      const r = k.vetPendingJoin({
        installedLicenceId: null,
        ownOps: [{ type: 'generic.upserted', actor: k.SEED_ACTOR }],
        canErase: true,
      });
      expect(r).toMatchObject({ canErase: true, join: j });
      // The desktop app keeps its data in a file: no erase there.
      k.setPendingJoin(j);
      expect(
        k.vetPendingJoin({
          installedLicenceId: null,
          ownOps: [{ type: 'generic.upserted', actor: k.SEED_ACTOR }],
          canErase: false,
        }),
      ).toMatchObject({ canErase: false });
      k.requestEraseAndJoin(j);
      expect(k.eraseAndJoinPending()).toBe(true);
      expect(k.takeEraseAndJoin()).toEqual(j);
      expect(k.eraseAndJoinPending()).toBe(false);
    } finally {
      done();
    }
  });

  it('the incomplete-link paste takes only a link for the pharmacy already on the device', async () => {
    const done = withStorage();
    try {
      const k = await import('./sync-key.js');
      const j = join();
      k.saveSyncSecret({ key: newSyncKey(), licenceId: j.licenceId });
      const link = (licenceId: string) => joinUrl('https://sync.test/', { ...j, licenceId });
      expect(k.consumePastedJoinLink(link('lic_OTHER'))).toBe('different_pharmacy');
      expect(k.pendingJoin()).toBeNull();
      expect(k.consumePastedJoinLink('https://sync.test/?join')).toBe('incomplete');
      expect(k.consumePastedJoinLink(link(j.licenceId))).toBe('accepted');
      expect(k.pendingJoin()).toEqual(j);
    } finally {
      done();
    }
  });

  it('on the desktop, a join link is checked against the key kept in the credential store', async () => {
    const done = withStorage();
    const ds = await import('./device-secrets.js');
    try {
      const k = await import('./sync-key.js');
      // This device's sync key is in the credential store only; local storage no longer holds it.
      const kept = new Map<string, string>();
      const invoke = (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'secrets_read_all') {
          return Promise.resolve({ values: Object.fromEntries(kept), unread: [], problems: [] });
        }
        if (cmd === 'secrets_write') kept.set(String(args?.name), String(args?.value));
        return Promise.resolve(null);
      };
      k.saveSyncSecret({ key: newSyncKey(), licenceId: 'lic_MINE' });
      await ds.loadDeviceSecrets(invoke);
      await ds.flushDeviceSecrets();
      ds.resetDeviceSecretsForTest();
      expect(kept.has('dawa.sync.v1')).toBe(true);
      const url = new URL(joinUrl('https://app.dawatill.app/', join()));
      // Taken out of the address bar at once, but not kept yet.
      let replaced = false;
      const got = k.takeJoinLink(
        { search: url.search, hash: url.hash, pathname: '/' },
        { replaceState: () => void (replaced = true) },
      );
      expect(replaced).toBe(true);
      if (!got) throw new Error('the join link was not read');
      expect(k.pendingJoin()).toBeNull();
      // Once the keys are loaded, a link for another pharmacy is refused.
      await ds.loadDeviceSecrets(invoke);
      expect(k.acceptJoinLink(got)).toBe(false);
      expect(k.pendingJoin()).toBeNull();
    } finally {
      ds.resetDeviceSecretsForTest();
      done();
    }
  });

  it('a device holding another pharmacy key does not take a join link', async () => {
    const done = withStorage();
    try {
      const k = await import('./sync-key.js');
      k.saveSyncSecret({ key: newSyncKey(), licenceId: 'lic_MINE' });
      const url = new URL(
        joinUrl('https://app.dawatill.app/', { ...join(), pairing: 'p'.repeat(32) }),
      );
      let replaced = false;
      const got = k.consumeJoinLink(
        { search: url.search, hash: url.hash, pathname: '/' },
        { replaceState: () => void (replaced = true) },
      );
      expect(replaced).toBe(true); // the key leaves the address bar either way
      expect(got).toBeNull();
      expect(k.pendingJoin()).toBeNull();
    } finally {
      done();
    }
  });
});

describe('an open cart holds a replay back, on either desk (no isIdle override)', () => {
  it('a stale replay and Sync now both wait for the cart, then run', async () => {
    const { setCartOpen, setDeskActive } = await import('./activity.js');
    const pc = await ledger('dev-web-pc000005');
    try {
      const T = Date.UTC(2026, 11, 4, 11);
      const sync = new SyncService({
        ...pc,
        deviceId: 'dev-web-pc000005',
        relay: new MemoryRelay().view('dev-web-pc000005'),
        manual: true,
        now: () => T,
      });
      sync.start();
      const due = () =>
        pc.db
          .insertInto('sync_local')
          .values({ key: 'replay_due', value: new Date(T - 20 * 60_000).toISOString() })
          .onConflict((oc) => oc.column('key').doNothing())
          .execute();
      await due();
      // Stale (20 min), but the till has a cart open.
      setCartOpen(true);
      expect(await sync.replayIfIdle()).toBe(false);
      expect(getSyncStatus().replayPending).toBe(true);
      // Sync now with that cart open: the round runs, the replay still waits.
      await sync.runNow();
      expect(await pc.bus.replayDue()).toBe(true);
      setCartOpen(false);
      // The wholesale desk has an invoice in progress: same.
      setDeskActive(true);
      expect(await sync.replayIfIdle()).toBe(false);
      setDeskActive(false);
      expect(await sync.replayIfIdle()).toBe(true);
      expect(getSyncStatus()).toMatchObject({ replayPending: false, replaying: false });
      // Sync now with no cart: runs at once.
      await due();
      await sync.runNow();
      expect(await pc.bus.replayDue()).toBe(false);
      sync.stop();
    } finally {
      setCartOpen(false);
      await pc.db.destroy();
    }
  });
});

describe('head beacons (ADR-026)', () => {
  it('a clean round checks the beacons at most every 10 minutes and shows what they found', async () => {
    const pc = await ledger('dev-web-pc000001');
    try {
      const relay = new MemoryRelay();
      const view = relay.view('dev-web-pc000001');
      let checks = 0;
      let findings: HeadFinding[] = [];
      let now = 1_000_000;
      const sync = new SyncService({
        ...pc,
        deviceId: 'dev-web-pc000001',
        relay: {
          ...view,
          checkHeads: () => {
            checks += 1;
            return Promise.resolve(findings);
          },
        },
        manual: true,
        now: () => now,
      });
      sync.start();
      await sync.run();
      expect(checks).toBe(1);
      expect(getSyncStatus().headWarning).toBeNull();
      findings = [
        { kind: 'fork', device: 'dev-web-ph000002', reportedBy: 'dev-web-ph000002', seq: 3 },
      ];
      now += 60_000;
      await sync.run();
      expect(checks).toBe(1); // not due yet
      now += HEADS_EVERY_MS;
      await sync.run();
      expect(checks).toBe(2);
      expect(getSyncStatus().headWarning).toMatch(/different changes/);
      expect(describeSyncStatus(getSyncStatus(), now)).toMatchObject({ tone: 'bad' });
      sync.stop();
    } finally {
      await pc.db.destroy();
    }
  });

  it('the ledger side names each device head and the hash at a position another till saw', async () => {
    const pc = await ledger('dev-web-pc000001');
    try {
      for (const b of ['Sim A', 'Sim B']) {
        await pc.bus.dispatch(
          { type: 'product.upserted', payload: { productId: 'p1', fields: { brandName: b } } },
          {
            tenantId: 'ten-local',
            branchId: 'br-main',
            deviceId: 'dev-web-pc000001',
            actorUserId: 'usr-1',
          },
        );
      }
      const ops = await pc.db.selectFrom('ops').select(['seq', 'hash']).orderBy('seq').execute();
      const heads = await ledgerHeads(pc.db, [{ device: 'dev-web-pc000001', seq: 1 }]);
      const [first, second] = ops.map((o) => o.hash);
      expect(heads.view).toEqual({ 'dev-web-pc000001': { seq: 2, hash: second } });
      expect(heads.hashAt('dev-web-pc000001', 1)).toBe(first);
      expect(heads.hashAt('dev-web-pc000001', 2)).toBe(second);
      expect(heads.hashAt('dev-web-pc000001', 5)).toBeNull();
      expect(heads.headOf('dev-other')).toBeNull();
      expect(describeHeadFindings([])).toBeNull();
    } finally {
      await pc.db.destroy();
    }
  });
});

describe('test builds: the PC adds the joining device to the test licence (ADR-016)', () => {
  it('re-signs the test licence with the claimant, never a real licence', async () => {
    const { issueTestLicenceForDevice } = await import('@dawa/licensing/test-issuer');
    const { generateDeviceKeyPair, verifyLicence, TEST_PUBLIC_KEY_HEX } =
      await import('@dawa/licensing');
    const { testLicenceWithJoinedDevice } = await import('./test-join.js');
    const pcKey = generateDeviceKeyPair();
    const phoneKey = generateDeviceKeyPair();
    const pcLicence = issueTestLicenceForDevice(
      { deviceId: 'dev-web-pc000001', pubKey: pcKey.publicKeyHex, fingerprintHash: 'a'.repeat(64) },
      1_000_000,
    );
    const phone = { deviceId: 'dev-web-ph000002', pubKey: phoneKey.publicKeyHex };
    const next = await testLicenceWithJoinedDevice(pcLicence, phone, 2_000_000);
    expect(next?.devices.map((d) => d.deviceId)).toEqual(['dev-web-pc000001', 'dev-web-ph000002']);
    expect(next?.revision).toBe(pcLicence.revision + 1);
    expect(
      verifyLicence(JSON.stringify(next), [TEST_PUBLIC_KEY_HEX], { allowTestLicence: true }).ok,
    ).toBe(true);
    // Already listed: nothing to do.
    expect(next && (await testLicenceWithJoinedDevice(next, phone, 3_000_000))).toBeNull();
    // A real licence (not the test licence) is never re-signed here.
    const real = {
      ...pcLicence,
      licenceId: 'lic_REAL000001',
      kid: '0a0b0c0d',
      features: ['pos', 'cloud-sync'],
    };
    expect(await testLicenceWithJoinedDevice(real, phone, 3_000_000)).toBeNull();
  });
});

describe('test builds: a failed hand-over to the relay is retried (review #108)', () => {
  it('installs once, and posts again on the next try even though the licence already lists the device', async () => {
    const { issueTestLicenceForDevice } = await import('@dawa/licensing/test-issuer');
    const { generateDeviceKeyPair } = await import('@dawa/licensing');
    const { joinTestDevice } = await import('./test-join.js');
    let current = issueTestLicenceForDevice(
      {
        deviceId: 'dev-web-pc000001',
        pubKey: generateDeviceKeyPair().publicKeyHex,
        fingerprintHash: 'a'.repeat(64),
      },
      1_000_000,
    );
    const phone = { deviceId: 'dev-web-ph000002', pubKey: generateDeviceKeyPair().publicKeyHex };
    const installed: string[] = [];
    const posted: string[] = [];
    let relayUp = false;
    const run = () =>
      joinTestDevice({
        current,
        device: phone,
        nowMs: 2_000_000,
        install: (json) => {
          installed.push(json);
          current = JSON.parse(json) as typeof current;
          return Promise.resolve();
        },
        post: (json) => {
          if (!relayUp) return Promise.reject(new Error('offline'));
          posted.push(json);
          return Promise.resolve();
        },
      });
    // The install works, the hand-over fails (offline).
    await expect(run()).rejects.toThrow('offline');
    expect(installed).toHaveLength(1);
    expect(posted).toEqual([]);
    // Next try: nothing to re-sign, but the licence that lists the phone is handed over.
    relayUp = true;
    expect(await run()).toBe('posted-again');
    expect(installed).toHaveLength(1);
    expect(posted).toEqual([JSON.stringify(current)]);
    expect(
      (JSON.parse(posted[0] ?? '{}') as typeof current).devices.map((d) => d.deviceId),
    ).toContain('dev-web-ph000002');
  });
});

describe('a join link that lost its secret part', () => {
  const key = newSyncKey();
  const url = joinUrl('https://app.dawatill.app/', {
    key,
    licenceId: 'lic_TEST01',
    fromDevice: 'dev-web-pc01',
    pharmacy: 'Sim Pharmacy',
    pairing: 'Abcdefghijklmnop1234',
  });
  const u = new URL(url);

  it('is incomplete when the fragment was dropped or cut, never when it is whole', () => {
    expect(joinLinkIncomplete(u.search, u.hash)).toBe(false);
    expect(joinLinkIncomplete(u.search, '')).toBe(true);
    expect(joinLinkIncomplete(u.search, u.hash.slice(0, u.hash.indexOf('k=') + 6))).toBe(true);
    expect(joinLinkIncomplete(u.search, '#l=lic_TEST01&k=short')).toBe(true);
    // Not a join link at all: nothing to say.
    expect(joinLinkIncomplete('', '')).toBe(false);
    expect(joinLinkIncomplete('?spike=1', u.hash)).toBe(false);
  });

  it('a pasted whole link joins; a pasted incomplete one or other text does not', () => {
    expect(parsePastedJoin(`  ${url}  `)).toEqual(parseJoin(u.search, u.hash));
    expect(parsePastedJoin(`${u.origin}/?join`)).toBeNull();
    expect(parsePastedJoin('not a link')).toBeNull();
    expect(parsePastedJoin('')).toBeNull();
  });
});
