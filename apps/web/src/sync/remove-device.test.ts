/**
 * The owner removes a device, or this device retires itself (ADR-026), on the web side: the notice
 * is signed with the relay's head of that device (signed again when it moved), a removed device
 * says so and locks, a retirement waits until everything was sent, and a TEST build re-signs the
 * test licence without the device. Made-up data only.
 */
import { CommandBus } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import {
  generateDeviceKeyPair,
  verifyLicence,
  verifyRemovalNotice,
  TEST_PUBLIC_KEY_HEX,
  type RemovalNotice,
} from '@dawa/licensing';
import { issueTestLicenceForDevice } from '@dawa/licensing/test-issuer';
import { MemoryRelay, type HeadsResponse } from '@dawa/sync';
import { describe, expect, it, vi } from 'vitest';
import {
  removalOutcomeText,
  removeDeviceFlow,
  sendRemovalNotice,
  type RemovalFlowApi,
} from './remove-device.js';
import { getSyncStatus, OWNER_REMOVED_MESSAGE, SyncService } from './service.js';
import { removeTestDevice } from './test-join.js';

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const pcKeys = generateDeviceKeyPair();
const phoneKeys = generateDeviceKeyPair();
const pc = {
  deviceId: 'dev-web-pc000001',
  pubKey: pcKeys.publicKeyHex,
  fingerprintHash: '0'.repeat(64),
};
const phone = {
  deviceId: 'dev-web-ph000001',
  pubKey: phoneKeys.publicKeyHex,
  fingerprintHash: '0'.repeat(64),
};
const licence = issueTestLicenceForDevice(phone, NOW + 1, issueTestLicenceForDevice(pc, NOW));
const h = (n: number) => n.toString(16).padStart(64, '0');

function heads(seq: number): HeadsResponse {
  return {
    head: '1',
    epoch: 'e1',
    devices: { [phone.deviceId]: seq },
    hashes: { [phone.deviceId]: h(seq) },
    usedBytes: 0,
    quotaBytes: 1,
  };
}

const boundError = (high: number) =>
  Object.assign(new Error('moved'), { code: 'removal_bound', high, highHash: h(high) });

describe('sending the removal notice', () => {
  const send = (
    postRemoval: (n: RemovalNotice) => Promise<{ notice: RemovalNotice; duplicate: boolean }>,
  ) =>
    sendRemovalNotice({
      transport: { heads: () => Promise.resolve(heads(3)), postRemoval },
      licenceId: licence.licenceId,
      by: pc.deviceId,
      secretKeyHex: pcKeys.secretKeyHex,
      target: { deviceId: phone.deviceId, pubKey: phone.pubKey },
      reason: 'lost',
      now: () => NOW + 10,
    });

  it("bounds the device at the relay's head, signed by this device, and signs again if it moved", async () => {
    const sent: RemovalNotice[] = [];
    const notice = await send((n) => {
      sent.push(n);
      if (sent.length === 1) return Promise.reject(boundError(5));
      return Promise.resolve({ notice: n, duplicate: false });
    });
    expect(sent.map((n) => [n.lastSeq, n.lastHash])).toEqual([
      [3, h(3)],
      [5, h(5)],
    ]);
    expect(notice).toBe(sent[1]);
    expect(verifyRemovalNotice(notice, licence)).toEqual({ ok: true, notice });
  });

  it('gives up after a few moves, and passes any other refusal on as is', async () => {
    await expect(send(() => Promise.reject(boundError(9)))).rejects.toMatchObject({
      code: 'removal_bound',
    });
    const refused = Object.assign(new Error('A device can remove only devices added after it'), {
      code: 'removal_refused',
    });
    const post = vi.fn(() => Promise.reject(refused));
    await expect(send(post)).rejects.toBe(refused);
    expect(post).toHaveBeenCalledTimes(1);
  });
});

async function ledger(deviceId: string) {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  return { db, bus: await CommandBus.open(db, deviceId, 'unenforced') };
}

describe('a device the owner removed', () => {
  it('says it was removed (not paused, not a licence problem)', async () => {
    const ph = await ledger(phone.deviceId);
    try {
      const removed = (): never => {
        throw Object.assign(new Error('This device was removed from the pharmacy.'), {
          name: 'SyncHttpError',
          status: 423,
          code: 'device_removed',
        });
      };
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        relay: { relayId: 'cloud:test', kind: 'cloud', push: removed, pull: removed },
        manual: true,
      });
      sync.start();
      await sync.run();
      expect(getSyncStatus().block?.message).toBe(OWNER_REMOVED_MESSAGE);
      sync.stop();
    } finally {
      await ph.db.destroy();
    }
  });

  it('a retirement is refused while changes wait to be sent (offline): nothing is lost', async () => {
    const ph = await ledger(phone.deviceId);
    try {
      await ph.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p1', fields: { brandName: 'Sim A' } } },
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId: phone.deviceId,
          actorUserId: 'usr-1',
        },
      );
      const offline = (): never => {
        throw Object.assign(new Error('The sync server cannot be reached'), {
          name: 'SyncHttpError',
          status: 0,
          code: 'network',
        });
      };
      const removeDevice = vi.fn();
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        relay: { relayId: 'cloud:test', kind: 'cloud', push: offline, pull: offline, removeDevice },
        manual: true,
      });
      sync.start();
      await expect(sync.retire(phone.pubKey)).rejects.toThrow(/1 change is not sent yet/);
      expect(removeDevice).not.toHaveBeenCalled();
      sync.stop();
    } finally {
      await ph.db.destroy();
    }
  });
});

describe('retiring this device', () => {
  it('sends everything first, then bounds itself as retired', async () => {
    const ph = await ledger(phone.deviceId);
    try {
      await ph.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p1', fields: { brandName: 'Sim A' } } },
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId: phone.deviceId,
          actorUserId: 'usr-1',
        },
      );
      const relay = new MemoryRelay();
      const order: string[] = [];
      const view = relay.view(phone.deviceId);
      const removeDevice = vi.fn((target: { deviceId: string; pubKey: string }, reason: string) => {
        order.push(`remove:${target.deviceId}:${reason}`);
        return Promise.resolve({ deviceId: target.deviceId } as RemovalNotice);
      });
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        relay: {
          ...view,
          relayId: view.relayId,
          kind: view.kind,
          push: async (d, ops) => {
            order.push(`push:${String(ops.length)}`);
            return view.push(d, ops);
          },
          pull: (c, l, o) => view.pull(c, l, o),
          removeDevice,
        },
        manual: true,
      });
      sync.start();
      await sync.retire(phone.pubKey);
      expect(order).toEqual(['push:1', `remove:${phone.deviceId}:retired`]);
      expect(await sync.engine.pendingCount()).toBe(0);
      sync.stop();
    } finally {
      await ph.db.destroy();
    }
  });
});

describe('TEST builds re-sign the test licence without the removed device (ADR-016)', () => {
  const notice = { deviceId: phone.deviceId, pubKey: phone.pubKey, lastSeq: 4, lastHash: h(4) };

  it('the remover installs and hands over the new revision; a retiring device only hands it over', async () => {
    const installed: string[] = [];
    const posted: string[] = [];
    expect(
      await removeTestDevice({
        current: licence,
        notice,
        nowMs: NOW + 20,
        install: (j) => Promise.resolve(void installed.push(j)),
        post: (j) => Promise.resolve(void posted.push(j)),
      }),
    ).toBe('removed');
    expect(installed).toEqual(posted);
    const v = verifyLicence(posted[0] ?? '', [TEST_PUBLIC_KEY_HEX], { allowTestLicence: true });
    expect(v.ok && v.licence.devices.map((d) => d.deviceId)).toEqual([pc.deviceId]);
    expect(v.ok && v.licence.removed).toEqual([
      expect.objectContaining({ lastSeq: 4, lastHash: h(4) }),
    ]);

    const retirePosts: string[] = [];
    await removeTestDevice({
      current: licence,
      notice,
      nowMs: NOW + 20,
      post: (j) => Promise.resolve(void retirePosts.push(j)),
    });
    expect(retirePosts).toHaveLength(1);
  });

  it('never touches a real licence', async () => {
    const post = vi.fn();
    const real = {
      ...licence,
      licenceId: 'lic_PILOTONE0001',
      kid: '0123456789abcdef',
      features: ['pos', 'cloud-sync'],
    };
    expect(await removeTestDevice({ current: real, notice, nowMs: NOW, post })).toBe('not-test');
    expect(post).not.toHaveBeenCalled();
  });
});

describe('sync first, then remove (the owner, ADR-026)', () => {
  const target = { deviceId: phone.deviceId, pubKey: phone.pubKey };
  const note = (reason: RemovalNotice['reason']) =>
    ({ deviceId: phone.deviceId, reason, lastSeq: 4 }) as RemovalNotice;

  function rig(
    statuses: Array<Awaited<ReturnType<RemovalFlowApi['removalStatus']>>>,
    removed = note('broken'),
  ) {
    const calls: string[] = [];
    const progress: string[] = [];
    let clock = NOW;
    const api: RemovalFlowApi = {
      syncNow: () => Promise.resolve(void calls.push('sync')),
      askToSend: () => {
        calls.push('ask');
        return Promise.resolve({ state: 'waiting', until: NOW + 10 * 60_000 });
      },
      removalStatus: () => {
        calls.push('status');
        return Promise.resolve(statuses.shift() ?? { state: 'waiting', until: NOW + 10 * 60_000 });
      },
      removeNow: (_t, r) => {
        calls.push(`remove:${r}`);
        return Promise.resolve(removed);
      },
    };
    const run = (reason: 'lost' | 'broken' | 'replaced') =>
      removeDeviceFlow({
        api,
        target,
        reason,
        now: () => clock,
        sleep: (ms) => Promise.resolve(void (clock += ms)),
        onProgress: (t) => progress.push(t),
      });
    return { calls, progress, run };
  }

  it('lost or stolen: syncs, then blocks at once (no time for a thief to send made-up sales)', async () => {
    const r = rig([]);
    const out = await r.run('lost');
    expect(r.calls).toEqual(['sync', 'remove:lost']);
    expect(out.outcome).toBe('at_once');
  });

  it('broken and online: asks it to send everything; it retires itself; its sales are fetched', async () => {
    const r = rig([
      { state: 'waiting', until: NOW + 600_000 },
      { state: 'removed', notice: note('retired') },
    ]);
    const out = await r.run('broken');
    expect(r.calls).toEqual(['sync', 'ask', 'status', 'status', 'sync']);
    expect(out.outcome).toBe('arrived');
    expect(r.progress).toContain(
      `Asking ${phone.deviceId} to send its last sales… (waiting up to 10 minutes)`,
    );
    expect(removalOutcomeText(out.outcome)).toMatch(/^All its sales arrived\. Removed\./);
  });

  it('it never answers: after 10 minutes it is blocked at the cloud head', async () => {
    const r = rig([]);
    const out = await r.run('replaced');
    expect(r.calls.filter((c) => c === 'status').length).toBe(200);
    expect(r.calls.slice(-2)).toEqual(['sync', 'remove:replaced']);
    expect(out.outcome).toBe('no_answer');
    expect(removalOutcomeText(out.outcome)).toMatch(
      /^It didn't answer\. Removed; sales it never sent are lost\./,
    );
  });

  it('it answers at the very last moment: the cloud keeps its own notice, nothing lost', async () => {
    const r = rig([], note('retired'));
    expect((await r.run('broken')).outcome).toBe('arrived');
  });

  it('the asked device sends everything, then retires itself', async () => {
    const ph = await ledger(phone.deviceId);
    try {
      await ph.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p1', fields: { brandName: 'Sim A' } } },
        {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId: phone.deviceId,
          actorUserId: 'usr-1',
        },
      );
      const view = new MemoryRelay().view(phone.deviceId);
      const order: string[] = [];
      const removeDevice = vi.fn((t: { deviceId: string }, reason: string) => {
        order.push(`remove:${t.deviceId}:${reason}`);
        return Promise.resolve(note('retired'));
      });
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        licence: { devices: [{ deviceId: phone.deviceId, pubKey: phone.pubKey }] },
        relay: {
          relayId: view.relayId,
          kind: view.kind,
          push: async (d, ops) => {
            order.push(`push:${String(ops.length)}`);
            return view.push(d, ops);
          },
          pull: (c, l, o) => view.pull(c, l, o),
          removeDevice,
          removalRequested: () => true,
        },
        manual: true,
      });
      sync.start();
      await sync.run();
      expect(order).toEqual(['push:1', `remove:${phone.deviceId}:retired`]);
      expect(getSyncStatus().block?.message).toMatch(/sent all its sales first/);
      sync.stop();
    } finally {
      await ph.db.destroy();
    }
  });

  it('the asked device does not remove itself while a change is still unsent', async () => {
    const ph = await ledger(phone.deviceId);
    try {
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId: phone.deviceId,
        actorUserId: 'usr-1',
      };
      await ph.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p1', fields: { brandName: 'Sim A' } } },
        ctx,
      );
      const view = new MemoryRelay().view(phone.deviceId);
      const removeDevice = vi.fn();
      let sold = false;
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        licence: { devices: [{ deviceId: phone.deviceId, pubKey: phone.pubKey }] },
        relay: {
          relayId: view.relayId,
          kind: view.kind,
          push: (d, ops) => view.push(d, ops),
          pull: (c, l, o) => view.pull(c, l, o),
          removeDevice,
          // A sale made at the counter just as the round ends (after its last push).
          removalRequested: () => {
            if (!sold) {
              sold = true;
              sale = ph.bus.dispatch(
                {
                  type: 'product.upserted',
                  payload: { productId: 'p2', fields: { brandName: 'Sim B' } },
                },
                ctx,
              );
            }
            return true;
          },
        },
        manual: true,
      });
      let sale: Promise<unknown> = Promise.resolve();
      sync.start();
      await sync.run();
      await sale;
      expect(await sync.engine.pendingCount()).toBe(1);
      expect(removeDevice).not.toHaveBeenCalled();
      sync.stop();
    } finally {
      await ph.db.destroy();
    }
  });
});
