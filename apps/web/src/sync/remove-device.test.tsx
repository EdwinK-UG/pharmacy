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
  removalCode,
  signRemovalAsk,
  signRemovalNotice,
  signRemovalRequest,
  verifyLicence,
  verifyRemovalNotice,
  TEST_LICENCE_ID,
  TEST_PUBLIC_KEY_HEX,
  type RemovalNotice,
} from '@dawa/licensing';
import { issueTestLicenceForDevice } from '@dawa/licensing/test-issuer';
import { MemoryRelay, type HeadsResponse, type RemovalRequestInfo } from '@dawa/sync';
import { describe, expect, it, vi } from 'vitest';
import {
  keepRemovalAsk,
  noticeSaver,
  onRemovedMark,
  pendingRemovalAsks,
  RelayBehindError,
  removalOutcomeText,
  removeDeviceFlow,
  seatCodeText,
  canChangeSyncKey,
  savedRemovalNotices,
  sendRemovalNotice,
  readKeyChange,
  readTransportState,
  writeTransportState,
  type RemovalFlowApi,
} from './remove-device.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { RemovalRequestNotice } from './RemovalRequestBanner.js';
import { cancelWithOwnerPin, requestForThisDevice } from './removal-requests.js';
import {
  KEY_CHANGED_MESSAGE,
  KEY_CHANGE_UNFINISHED_MESSAGE,
  KEY_CHANGE_WAIT_MS,
  KEY_CHANGE_FAILED_MESSAGE,
  REKEY_GIVE_UP_MS,
  RETIRED_REKEY_DELAY_MS,
  describeSyncStatus,
  getSyncStatus,
  type LiveRelay,
  OWNER_REMOVED_MESSAGE,
  SyncService,
  UNPROVEN_REMOVAL_MESSAGE,
} from './service.js';
import { setCartOpen } from './activity.js';
import { heldBeyondRemoval } from './heads.js';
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

/** The PC's signed ask to the phone (or as given) to send everything and retire. */
const askFor = (over: Record<string, unknown> = {}, secret = pcKeys.secretKeyHex) =>
  signRemovalAsk(
    {
      v: 1,
      kind: 'ask',
      licenceId: licence.licenceId,
      deviceId: phone.deviceId,
      pubKey: phone.pubKey,
      reason: 'broken',
      by: pc.deviceId,
      at: new Date(NOW).toISOString(),
      until: new Date(NOW + 10 * 60_000).toISOString(),
      ...over,
    },
    secret,
  );
const clock = () => NOW + 1000;

const boundError = (high: number) =>
  Object.assign(new Error('moved'), { code: 'removal_bound', high, highHash: h(high) });

const DAY = 24 * 3600_000;
/** The phone's signed request to remove the PC, made when the wait began. */
const phoneRequest = (reason: 'lost' | 'broken' | 'replaced', at: string) =>
  signRemovalRequest(
    {
      v: 1,
      kind: 'request',
      licenceId: licence.licenceId,
      deviceId: pc.deviceId,
      pubKey: pc.pubKey,
      reason,
      by: phone.deviceId,
      at,
    },
    phoneKeys.secretKeyHex,
  );
const request = (
  by: string,
  until: number,
  reason: 'lost' | 'broken' | 'replaced' = 'lost',
): RemovalRequestInfo => ({
  deviceId: pc.deviceId,
  pubKey: pc.pubKey,
  by,
  reason,
  waitFrom: new Date(until - DAY).toISOString(),
  until,
  seen: true,
  expires: until - DAY + 30 * DAY,
  request: phoneRequest(reason, new Date(until - DAY).toISOString()),
});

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
  const refusedAsRemoved = (notice?: unknown) => (): never => {
    throw Object.assign(new Error('This device was removed from the pharmacy.'), {
      name: 'SyncHttpError',
      status: 423,
      code: 'device_removed',
      ...(notice !== undefined ? { notice } : {}),
    });
  };
  async function afterRefusal(notice?: unknown, known: RemovalNotice[] = []) {
    const ph = await ledger(phone.deviceId);
    const marks: number[] = [];
    const off = onRemovedMark(() => marks.push(1));
    try {
      const refuse = refusedAsRemoved(notice);
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        signed: licence,
        relay: {
          relayId: 'cloud:test',
          kind: 'cloud',
          push: refuse,
          pull: refuse,
          removalNotices: () => known,
        },
        manual: true,
      });
      sync.start();
      await sync.run();
      const message = getSyncStatus().block?.message;
      sync.stop();
      return { message, locked: marks.length > 0 };
    } finally {
      off();
      await ph.db.destroy();
    }
  }
  const removing = (over: Record<string, unknown> = {}, secret = pcKeys.secretKeyHex) =>
    signRemovalNotice(
      {
        v: 1,
        licenceId: licence.licenceId,
        deviceId: phone.deviceId,
        pubKey: phone.pubKey,
        lastSeq: 3,
        lastHash: h(3),
        reason: 'lost',
        by: pc.deviceId,
        at: new Date(NOW).toISOString(),
        ...over,
      },
      secret,
    );

  it('never locks on a notice signed by a device it knows was removed (hardening)', async () => {
    const pcRetired = signRemovalNotice(
      {
        v: 1,
        licenceId: licence.licenceId,
        deviceId: pc.deviceId,
        pubKey: pc.pubKey,
        lastSeq: 0,
        lastHash: '',
        reason: 'retired',
        by: pc.deviceId,
        at: new Date(NOW).toISOString(),
      },
      pcKeys.secretKeyHex,
    );
    expect(await afterRefusal(removing(), [pcRetired])).toEqual({
      message: UNPROVEN_REMOVAL_MESSAGE,
      locked: false,
    });
    // The same notice while the PC is not known removed: it locks (as before).
    expect((await afterRefusal(removing())).locked).toBe(true);
  });

  it('locks only on a signed notice for its own key (M1)', async () => {
    expect(await afterRefusal(removing())).toEqual({
      message: OWNER_REMOVED_MESSAGE,
      locked: true,
    });
  });

  it('a lying relay cannot lock it: a bare 423, a forged notice, or one for another key (M1)', async () => {
    const unproven = { message: UNPROVEN_REMOVAL_MESSAGE, locked: false };
    expect(await afterRefusal()).toEqual(unproven);
    // Signed by the phone itself, claiming the PC removed it.
    expect(await afterRefusal(removing({}, phoneKeys.secretKeyHex))).toEqual(unproven);
    // A real notice, but for this device id under another key.
    expect(await afterRefusal(removing({ pubKey: 'e'.repeat(64) }))).toEqual(unproven);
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
        signed: licence,
        relay: { relayId: 'cloud:test', kind: 'cloud', push: offline, pull: offline, removeDevice },
        manual: true,
      });
      sync.start();
      await expect(sync.retire()).rejects.toThrow(/1 change is not sent yet/);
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
      const removeDevice = vi.fn(
        (
          target: { deviceId: string; pubKey: string },
          reason: string,
          heads?: { own?: { seq: number; hash: string } },
        ) => {
          order.push(`remove:${target.deviceId}:${reason}:${String(heads?.own?.seq)}`);
          return Promise.resolve({ deviceId: target.deviceId } as RemovalNotice);
        },
      );
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        signed: licence,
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
      await sync.retire();
      // Bounded at its OWN last change (seq 1 in its ledger), not at what a relay says.
      expect(order).toEqual(['push:1', `remove:${phone.deviceId}:retired:1`]);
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
        signed: licence,
        now: clock,
        isIdle: () => true,
        relay: {
          relayId: view.relayId,
          kind: view.kind,
          push: async (d, ops) => {
            order.push(`push:${String(ops.length)}`);
            return view.push(d, ops);
          },
          pull: (c, l, o) => view.pull(c, l, o),
          removeDevice,
          removalRequested: () => askFor(),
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
        signed: licence,
        now: clock,
        isIdle: () => true,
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
            return askFor();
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

  async function askedWith(
    ask: unknown,
    opts: { cart?: boolean; removed?: RemovalNotice[]; busy?: boolean } = {},
  ): Promise<number> {
    const ph = await ledger(phone.deviceId);
    try {
      const view = new MemoryRelay().view(phone.deviceId);
      const removeDevice = vi.fn(() => Promise.resolve(note('retired')));
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        signed: licence,
        now: clock,
        isIdle: () => !opts.busy,
        relay: {
          relayId: view.relayId,
          kind: view.kind,
          push: (d, ops) => view.push(d, ops),
          pull: (c, l, o) => view.pull(c, l, o),
          removeDevice,
          removalRequested: () => ask,
          removalNotices: () => opts.removed ?? [],
        },
        manual: true,
      });
      setCartOpen(opts.cart ?? false);
      sync.start();
      await sync.run();
      sync.stop();
      return removeDevice.mock.calls.length;
    } finally {
      setCartOpen(false);
      await ph.db.destroy();
    }
  }

  it('a lying relay cannot make a till retire: a bare flag, a forged or ruled-out ask (M1)', async () => {
    expect(await askedWith(askFor())).toBe(1);
    expect(await askedWith(true)).toBe(0);
    expect(await askedWith({ ...askFor(), reason: 'replaced' })).toBe(0);
    // Signed by the phone itself (a device may not ask itself; it retires by its own hand).
    expect(await askedWith(askFor({ by: phone.deviceId }, phoneKeys.secretKeyHex))).toBe(0);
    // Expired.
    expect(
      await askedWith(
        askFor({
          at: new Date(NOW - 20 * 60_000).toISOString(),
          until: new Date(NOW - 10 * 60_000).toISOString(),
        }),
      ),
    ).toBe(0);
  });

  it('a matured 24-hour request lets the newer phone ask the older PC; the PC retires at its head', async () => {
    const p = await ledger(pc.deviceId);
    try {
      const waitFrom = new Date(NOW - DAY).toISOString();
      const ask = (over: Record<string, unknown>) =>
        signRemovalAsk(
          {
            v: 1,
            kind: 'ask',
            licenceId: licence.licenceId,
            deviceId: pc.deviceId,
            pubKey: pc.pubKey,
            reason: 'replaced',
            by: phone.deviceId,
            at: new Date(NOW).toISOString(),
            until: new Date(NOW + 10 * 60_000).toISOString(),
            ...('waitFrom' in over ? { request: phoneRequest('replaced', waitFrom) } : {}),
            ...over,
          },
          phoneKeys.secretKeyHex,
        );
      // The request that ask came from, as this round's list carries it (cancelled: absent).
      const theRequest: RemovalRequestInfo = {
        deviceId: pc.deviceId,
        pubKey: pc.pubKey,
        by: phone.deviceId,
        reason: 'replaced',
        waitFrom,
        until: NOW,
        seen: true,
        expires: NOW + 29 * DAY,
      };
      const run = async (
        served: unknown,
        listed: RemovalRequestInfo[] = [theRequest],
        // The cloud's answer when the PC checks once more right before signing.
        lastCheck: 'waiting' | 'none' = 'waiting',
      ) => {
        const view = new MemoryRelay().view(pc.deviceId);
        const removeDevice = vi.fn(() =>
          Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice),
        );
        const sync = new SyncService({
          ...p,
          deviceId: pc.deviceId,
          licenceId: licence.licenceId,
          signed: licence,
          now: clock,
          isIdle: () => true,
          relay: {
            relayId: view.relayId,
            kind: view.kind,
            push: (d, ops) => view.push(d, ops),
            pull: (c, l, o) => view.pull(c, l, o),
            removeDevice,
            removalRequested: () => served,
            removalRequests: () => listed,
            removalStatus: () =>
              Promise.resolve(
                lastCheck === 'waiting'
                  ? { state: 'waiting' as const, until: NOW + 10 * 60_000 }
                  : { state: 'none' as const },
              ),
          },
          manual: true,
        });
        sync.start();
        await sync.run();
        sync.stop();
        return removeDevice.mock.calls as unknown[][];
      };
      const calls = await run(ask({ waitFrom }));
      expect(calls).toHaveLength(1);
      // Retired by its own hand, at its own head (its ledger), not the relay's word.
      expect(calls[0]?.[0]).toEqual({ deviceId: pc.deviceId, pubKey: pc.pubKey });
      expect(calls[0]?.[1]).toBe('retired');
      expect(calls[0]?.[2]).toEqual({ own: { seq: 0, hash: '' } });
      // Without the stamp, or before the 24 hours, a newer device's ask is refused.
      expect(await run(ask({}))).toHaveLength(0);
      expect(await run(ask({ waitFrom: new Date(NOW - 3600_000).toISOString() }))).toHaveLength(0);
      // Cancelled after the ask was sent: the request is gone from the list, so the PC never
      // retires on that ask, whatever a relay still serves (M1).
      expect(await run(ask({ waitFrom }), [])).toHaveLength(0);
      // Cancelled between this round's pull and the signing: the last check says so; no retiring.
      expect(await run(ask({ waitFrom }), [theRequest], 'none')).toHaveLength(0);
      // Another request (another requester or stamp) does not stand for this ask.
      expect(await run(ask({ waitFrom }), [{ ...theRequest, by: 'dev-other' }])).toHaveLength(0);
    } finally {
      await p.db.destroy();
    }
  });

  it('never retires the last device, nor with a cart open (the next round does)', async () => {
    // The PC is removed already: the phone is the last device, so it stays whatever it is asked.
    const pcGone = { deviceId: pc.deviceId, pubKey: pc.pubKey } as RemovalNotice;
    expect(await askedWith(askFor(), { removed: [pcGone] })).toBe(0);
    expect(await askedWith(askFor(), { cart: true })).toBe(0);
    // Someone is at the till (not quiet for 30 s): the next round.
    expect(await askedWith(askFor(), { busy: true })).toBe(0);
  });
});

describe("the bound is never the relay's word alone (M2)", () => {
  const transport = (
    seq: number,
    post = vi.fn((n: RemovalNotice) => Promise.resolve({ notice: n, duplicate: false })),
  ) => ({
    heads: () => Promise.resolve(heads(seq)),
    postRemoval: post,
  });

  it('retiring: signed at its own last change, and not at all if the relay holds less', async () => {
    const base = {
      licenceId: licence.licenceId,
      by: phone.deviceId,
      secretKeyHex: phoneKeys.secretKeyHex,
      target: { deviceId: phone.deviceId, pubKey: phone.pubKey },
      reason: 'retired' as const,
      now: () => NOW,
      own: { seq: 120, hash: h(120) },
    };
    const notice = await sendRemovalNotice({ ...base, transport: transport(120) });
    expect(notice).toMatchObject({ lastSeq: 120, lastHash: h(120) });
    const post = vi.fn();
    await expect(
      sendRemovalNotice({ ...base, transport: transport(80, post) }),
    ).rejects.toBeInstanceOf(RelayBehindError);
    expect(post).not.toHaveBeenCalled();
  });

  it('removing another: a relay head below what this ledger holds of it is refused', async () => {
    const base = {
      licenceId: licence.licenceId,
      by: pc.deviceId,
      secretKeyHex: pcKeys.secretKeyHex,
      target: { deviceId: phone.deviceId, pubKey: phone.pubKey },
      reason: 'lost' as const,
      now: () => NOW,
      localView: { seq: 5, hash: h(5) },
    };
    await expect(sendRemovalNotice({ ...base, transport: transport(3) })).rejects.toBeInstanceOf(
      RelayBehindError,
    );
    // The same seq with another op there (a fork) too.
    await expect(
      sendRemovalNotice({
        ...base,
        localView: { seq: 3, hash: 'f'.repeat(64) },
        transport: transport(3),
      }),
    ).rejects.toBeInstanceOf(RelayBehindError);
    expect((await sendRemovalNotice({ ...base, transport: transport(7) })).lastSeq).toBe(7);
    // The relay's 409 head is checked the same way.
    const lowAgain = vi.fn(() => Promise.reject(boundError(4)));
    await expect(
      sendRemovalNotice({
        ...base,
        transport: { heads: () => Promise.resolve(heads(6)), postRemoval: lowAgain },
      }),
    ).rejects.toBeInstanceOf(RelayBehindError);
  });
});

describe('kept notices and the record of a removal (S1, S2)', () => {
  it('changes held beyond a kept notice are counted although the device is still listed', async () => {
    const other = await ledger('dev-web-tab00001');
    try {
      for (const b of ['Sim A', 'Sim B', 'Sim C']) {
        await other.bus.dispatch(
          { type: 'product.upserted', payload: { productId: 'p1', fields: { brandName: b } } },
          {
            tenantId: 'ten-local',
            branchId: 'br-main',
            deviceId: 'dev-web-tab00001',
            actorUserId: 'usr-1',
          },
        );
      }
      const held = await heldBeyondRemoval(
        other.db as never,
        { devices: [{ deviceId: 'dev-web-tab00001' }] },
        [{ deviceId: 'dev-web-tab00001', lastSeq: 1, lastHash: '' }],
      );
      expect(held).toEqual([{ deviceId: 'dev-web-tab00001', count: 2 }]);
    } finally {
      await other.db.destroy();
    }
  });

  it('notices saved together are all kept (saves run one after another, each awaited)', async () => {
    const p = await ledger(pc.deviceId);
    try {
      const n = (deviceId: string) =>
        ({ deviceId, pubKey: 'a'.repeat(64), lastSeq: 1 }) as unknown as RemovalNotice;
      const save = noticeSaver(p.db);
      // Fired together (two pages, or a pull and a reply): neither overwrites the other.
      await Promise.all([save([n('dev-a'), n('dev-b')]), save([n('dev-c')]), save([n('dev-a')])]);
      expect(
        ((await savedRemovalNotices(p.db)) as Array<{ deviceId: string }>).map((x) => x.deviceId),
      ).toEqual(['dev-a', 'dev-b', 'dev-c']);
    } finally {
      await p.db.destroy();
    }
  });

  it('an ask this device sent is recorded once the removal is seen, then forgotten', async () => {
    const p = await ledger(pc.deviceId);
    try {
      const ctx = {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId: pc.deviceId,
        actorUserId: 'usr-owner',
      };
      await keepRemovalAsk(p.db, {
        deviceId: phone.deviceId,
        pubKey: phone.pubKey,
        reason: 'broken',
        ctx,
        until: NOW + 3600_000,
      });
      const view = new MemoryRelay().view(pc.deviceId);
      let seen: RemovalNotice[] = [];
      const sync = new SyncService({
        ...p,
        deviceId: pc.deviceId,
        signed: licence,
        now: clock,
        relay: {
          relayId: view.relayId,
          kind: view.kind,
          push: (d, ops) => view.push(d, ops),
          pull: (c, l, o) => view.pull(c, l, o),
          removalNotices: () => seen,
        },
        manual: true,
      });
      sync.start();
      await sync.run();
      expect(await pendingRemovalAsks(p.db)).toHaveLength(1);
      seen = [
        {
          deviceId: phone.deviceId,
          pubKey: phone.pubKey,
          reason: 'retired',
          lastSeq: 4,
          at: new Date(NOW).toISOString(),
        } as RemovalNotice,
      ];
      await sync.run();
      const rows = await p.db
        .selectFrom('ops')
        .select(['type', 'payload', 'actor_user_id'])
        .where('type', '=', 'sync.device_removed')
        .execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.actor_user_id).toBe('usr-owner');
      expect(JSON.parse(rows[0]?.payload ?? '{}')).toMatchObject({ reason: 'broken', lastSeq: 4 });
      expect(await pendingRemovalAsks(p.db)).toEqual([]);
      sync.stop();
    } finally {
      await p.db.destroy();
    }
  });
});

describe('a newer device removing an older one (24-hour wait)', () => {
  const DAY = 24 * 3600_000;
  const pcTarget = { deviceId: pc.deviceId, pubKey: pc.pubKey };

  it('the notice carries the relay stamp and is never dated before the wait ends', async () => {
    let sent: RemovalNotice | null = null;
    const waitFrom = new Date(NOW).toISOString();
    const notice = await sendRemovalNotice({
      transport: {
        heads: () => Promise.resolve(heads(0)),
        postRemoval: (n) => {
          sent = n;
          return Promise.resolve({ notice: n, duplicate: false });
        },
      },
      licenceId: licence.licenceId,
      by: phone.deviceId,
      secretKeyHex: phoneKeys.secretKeyHex,
      target: pcTarget,
      reason: 'broken',
      // This phone's clock is a minute slow: the notice is still dated at the end of the wait.
      now: () => NOW + DAY - 60_000,
      wait: { waitFrom, until: NOW + DAY, request: phoneRequest('broken', waitFrom) },
    });
    expect(sent).toBe(notice);
    expect(notice).toMatchObject({ waitFrom, at: new Date(NOW + DAY).toISOString() });
    expect(verifyRemovalNotice(notice, licence)).toEqual({ ok: true, notice });
  });

  /** A phone service whose relay is scripted; `clock` moves time. */
  async function requester(relay: Partial<LiveRelay>) {
    const ph = await ledger(phone.deviceId);
    const view = new MemoryRelay().view(phone.deviceId);
    const time = { now: NOW };
    const sync = new SyncService({
      ...ph,
      deviceId: phone.deviceId,
      signed: licence,
      now: () => time.now,
      relay: {
        relayId: view.relayId,
        kind: view.kind,
        push: (d, ops) => view.push(d, ops),
        pull: (c, l, o) => view.pull(c, l, o),
        ...relay,
      },
      manual: true,
    });
    sync.start();
    return {
      sync,
      time,
      done: async () => {
        sync.stop();
        await ph.db.destroy();
      },
    };
  }

  it('lost: the requester removes it at the relay head once the wait is over, only its own', async () => {
    const removeDevice = vi.fn(() => Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice));
    const pending = [request(phone.deviceId, NOW + DAY), request('dev-other', NOW)];
    const r = await requester({ removeDevice, removalRequests: () => pending });
    try {
      await r.sync.run();
      expect(removeDevice).not.toHaveBeenCalled();
      expect(getSyncStatus().removalRequests).toHaveLength(2);
      r.time.now = NOW + DAY;
      await r.sync.run();
      expect(removeDevice).toHaveBeenCalledTimes(1);
      expect(removeDevice).toHaveBeenCalledWith(
        pcTarget,
        'lost',
        { localView: null },
        {
          waitFrom: new Date(NOW).toISOString(),
          until: NOW + DAY,
          request: phoneRequest('lost', new Date(NOW).toISOString()),
        },
      );
    } finally {
      await r.done();
    }
  });

  it('a removal the requester finished changes the sync key, retried with a backoff (#128 S8)', async () => {
    // The relay drops a request once its removal is done.
    const pending = [request(phone.deviceId, NOW + DAY)];
    const removeDevice = vi.fn(() => {
      pending.length = 0;
      return Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice);
    });
    const rekey = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(undefined);
    const r = await requester({
      removeDevice,
      rekey,
      removalRequests: () => pending,
    });
    try {
      await r.sync.run();
      expect(rekey).not.toHaveBeenCalled();
      r.time.now = NOW + DAY;
      await r.sync.run();
      expect(removeDevice).toHaveBeenCalledTimes(1);
      expect(rekey).toHaveBeenCalledTimes(1);
      // Failed: not again at once, but after a minute; then done, and never again.
      r.time.now += 20_000;
      await r.sync.run();
      expect(rekey).toHaveBeenCalledTimes(1);
      r.time.now += 60_000;
      await r.sync.run();
      expect(rekey).toHaveBeenCalledTimes(2);
      r.time.now += 2 * 60 * 60_000;
      await r.sync.run();
      expect(rekey).toHaveBeenCalledTimes(2);
    } finally {
      await r.done();
    }
  });

  it('on the TEST licence a finished removal changes no key (#128 S8, N8)', async () => {
    const ph = await ledger(phone.deviceId);
    const view = new MemoryRelay().view(phone.deviceId);
    const rekey = vi.fn(() => Promise.resolve());
    const sync = new SyncService({
      ...ph,
      deviceId: phone.deviceId,
      licenceId: TEST_LICENCE_ID,
      signed: licence,
      now: () => NOW + DAY,
      relay: {
        relayId: view.relayId,
        kind: view.kind,
        push: (d, ops) => view.push(d, ops),
        pull: (c, l, o) => view.pull(c, l, o),
        removeDevice: vi.fn(() => Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice)),
        removalRequests: () => [request(phone.deviceId, NOW + DAY)],
        rekey,
      },
      manual: true,
    });
    sync.start();
    try {
      await sync.run();
      await sync.run();
      expect(rekey).not.toHaveBeenCalled();
    } finally {
      sync.stop();
      await ph.db.destroy();
    }
  });

  it('broken or replaced: it asks first (sync first); the relay head only if no answer in time', async () => {
    const removeDevice = vi.fn(() => Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice));
    const askToSend = vi.fn(() =>
      Promise.resolve({ state: 'waiting' as const, until: NOW + DAY + 10 * 60_000 }),
    );
    // It never answers: the relay keeps saying it waits.
    const removalStatus = vi.fn(() =>
      Promise.resolve({ state: 'waiting' as const, until: NOW + DAY + 10 * 60_000 }),
    );
    const pending = [request(phone.deviceId, NOW + DAY, 'replaced')];
    const r = await requester({
      removeDevice,
      askToSend,
      removalStatus,
      removalRequests: () => pending,
    });
    try {
      r.time.now = NOW + DAY;
      await r.sync.run();
      // The ask carries the request's stamp and its signed request; nothing is removed yet.
      expect(askToSend).toHaveBeenCalledWith(
        pcTarget,
        'replaced',
        NOW + DAY + 10 * 60_000,
        new Date(NOW).toISOString(),
        phoneRequest('replaced', new Date(NOW).toISOString()),
      );
      expect(removeDevice).not.toHaveBeenCalled();
      // Within the grace window: only its status is asked.
      r.time.now = NOW + DAY + 5 * 60_000;
      await r.sync.run();
      expect(removalStatus).toHaveBeenCalled();
      expect(removeDevice).not.toHaveBeenCalled();
      // No answer in time: removed at the relay head, checked against this ledger.
      r.time.now = NOW + DAY + 11 * 60_000;
      await r.sync.run();
      expect(removeDevice).toHaveBeenCalledWith(
        pcTarget,
        'replaced',
        { localView: null },
        expect.objectContaining({ waitFrom: new Date(NOW).toISOString() }),
      );
      expect(askToSend).toHaveBeenCalledTimes(1);
    } finally {
      await r.done();
    }
  });

  it('when the asked device answers in the window, the requester removes nothing itself', async () => {
    const removeDevice = vi.fn();
    const askToSend = vi.fn(() =>
      Promise.resolve({ state: 'waiting' as const, until: NOW + DAY + 10 * 60_000 }),
    );
    const removalStatus = vi.fn(() =>
      Promise.resolve({
        state: 'removed' as const,
        notice: { deviceId: pc.deviceId } as RemovalNotice,
      }),
    );
    const rekey = vi.fn(() => Promise.resolve());
    const r = await requester({
      removeDevice,
      askToSend,
      removalStatus,
      rekey,
      removalRequests: () => [request(phone.deviceId, NOW + DAY, 'broken')],
    });
    try {
      r.time.now = NOW + DAY;
      await r.sync.run();
      expect(rekey).not.toHaveBeenCalled();
      r.time.now = NOW + DAY + 60_000;
      await r.sync.run();
      r.time.now = NOW + DAY + 20 * 60_000;
      await r.sync.run();
      expect(removeDevice).not.toHaveBeenCalled();
      // It retired itself still holding the sync key: the requester changes it, once (#128 S8).
      expect(rekey).toHaveBeenCalledTimes(1);
    } finally {
      await r.done();
    }
  });

  it('when the asked device has already retired, the requester changes the key (#128 S8)', async () => {
    const removeDevice = vi.fn();
    const askToSend = vi.fn(() =>
      Promise.resolve({
        state: 'removed' as const,
        notice: { deviceId: pc.deviceId } as RemovalNotice,
      }),
    );
    const rekey = vi.fn(() => Promise.resolve());
    const r = await requester({
      removeDevice,
      askToSend,
      removalStatus: vi.fn(),
      rekey,
      removalRequests: () => [request(phone.deviceId, NOW + DAY, 'replaced')],
    });
    try {
      r.time.now = NOW + DAY;
      await r.sync.run();
      expect(removeDevice).not.toHaveBeenCalled();
      expect(rekey).toHaveBeenCalledTimes(1);
    } finally {
      await r.done();
    }
  });

  it('a refused finish backs off; a final refusal is shown on the row and not retried', async () => {
    const wait = Object.assign(new Error('The 24-hour wait is not over'), {
      code: 'removal_refused',
      status: 409,
    });
    const gone = Object.assign(new Error('That device is not on this licence'), {
      code: 'removal_refused',
      status: 403,
    });
    let answer: Error = wait;
    const removeDevice = vi.fn(() => Promise.reject(answer));
    const r = await requester({
      removeDevice,
      removalRequests: () => [request(phone.deviceId, NOW + DAY)],
    });
    try {
      r.time.now = NOW + DAY;
      await r.sync.run();
      expect(removeDevice).toHaveBeenCalledTimes(1);
      expect(getSyncStatus().removalProblems).toEqual({});
      // Not again at once (every 20 s would hammer the relay): after a minute, then doubling.
      r.time.now += 20_000;
      await r.sync.run();
      expect(removeDevice).toHaveBeenCalledTimes(1);
      r.time.now += 60_000;
      answer = gone;
      await r.sync.run();
      expect(removeDevice).toHaveBeenCalledTimes(2);
      expect(getSyncStatus().removalProblems).toEqual({
        [pc.deviceId]: 'That device is not on this licence',
      });
      r.time.now += 24 * 3600_000;
      await r.sync.run();
      expect(removeDevice).toHaveBeenCalledTimes(2);
      expect(getSyncStatus().removalProblems[pc.deviceId]).toBeTruthy();
    } finally {
      await r.done();
    }
  });
});

describe('the older device sees the request and can cancel, even while its sync is blocked (M1)', () => {
  it('a round stopped by an unopenable batch still shows the request; Cancel still works', async () => {
    const p = await ledger(pc.deviceId);
    try {
      const hostile = (): never => {
        throw Object.assign(new Error('bad batch'), {
          name: 'SyncBatchError',
          reason: { code: 'bad_signature' },
        });
      };
      const req = request(phone.deviceId, NOW + DAY);
      const cancelRemovalRequest = vi.fn(() => Promise.resolve('cancelled' as const));
      const sync = new SyncService({
        ...p,
        deviceId: pc.deviceId,
        signed: licence,
        now: clock,
        relay: {
          relayId: 'cloud:test',
          kind: 'cloud',
          push: () => Promise.resolve({ acceptedSeq: 0 }),
          pull: hostile,
          removalRequests: () => [req, { ...req, pubKey: 'e'.repeat(64) }],
          cancelRemovalRequest,
        },
        manual: true,
      });
      sync.start();
      await sync.run();
      expect(getSyncStatus().block).not.toBeNull();
      // Only the request for this device's current key.
      expect(getSyncStatus().removalRequests).toEqual([req]);
      expect(requestForThisDevice(getSyncStatus().removalRequests, pc.deviceId, pc.pubKey)).toEqual(
        req,
      );
      expect(await sync.cancelRemovalRequest(pc.deviceId)).toBe('cancelled');
      expect(cancelRemovalRequest).toHaveBeenCalledWith(pc.deviceId);
      expect(getSyncStatus().removalRequests).toEqual([]);
      sync.stop();
    } finally {
      await p.db.destroy();
    }
  });

  it('the banner names the requester and the time; it matches this device key only', () => {
    const req = request(phone.deviceId, NOW + DAY);
    const html = renderToStaticMarkup(
      <RemovalRequestNotice request={req} onCancel={() => undefined} />,
    );
    expect(html).toContain(`${phone.deviceId} asked to remove this device`);
    expect(html).toContain('unless you cancel');
    expect(html).toContain('data-testid="removal-request-cancel"');
    expect(requestForThisDevice([req], pc.deviceId, 'e'.repeat(64))).toBeNull();
    expect(requestForThisDevice([req], phone.deviceId, pc.pubKey)).toBeNull();
  });

  it('Cancel needs an owner PIN (any owner, staff signed in) and is recorded as that owner', async () => {
    const req = request(phone.deviceId, NOW + DAY);
    let outcome: 'cancelled' | 'removed' | 'none' = 'cancelled';
    const cancel = vi.fn(() => Promise.resolve(outcome));
    const dispatch = vi.fn(() => Promise.resolve());
    const auth = {
      user: { id: 'usr-cash', role: 'cashier' },
      service: {
        listUsers: () =>
          Promise.resolve([
            { id: 'usr-owner', role: 'owner' },
            { id: 'usr-cash', role: 'cashier' },
          ]),
        verifyPin: (id: string, pin: string) =>
          Promise.resolve({ ok: id === 'usr-owner' && pin === '2468' }),
      },
      context: (extra: { actorUserId?: string } = {}) =>
        Promise.resolve({
          tenantId: 't',
          branchId: 'b',
          deviceId: pc.deviceId,
          actorUserId: 'usr-cash',
          ...extra,
        }),
    } as never;
    expect(
      await cancelWithOwnerPin({ auth, cancel, dispatch, request: req, pin: '1111', now: clock }),
    ).toBe('wrong_pin');
    expect(cancel).not.toHaveBeenCalled();
    expect(
      await cancelWithOwnerPin({ auth, cancel, dispatch, request: req, pin: '2468', now: clock }),
    ).toBe('cancelled');
    expect(cancel).toHaveBeenCalledWith(pc.deviceId);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ stage: 'cancelled' }) }),
      expect.objectContaining({ actorUserId: 'usr-owner' }),
    );
    // Too late (already removed) or nothing there: said so, and nothing recorded as cancelled.
    dispatch.mockClear();
    outcome = 'removed';
    expect(
      await cancelWithOwnerPin({ auth, cancel, dispatch, request: req, pin: '2468', now: clock }),
    ).toBe('removed');
    outcome = 'none';
    expect(
      await cancelWithOwnerPin({ auth, cancel, dispatch, request: req, pin: '2468', now: clock }),
    ).toBe('none');
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('the removal code the owner gives DawaTill (part b)', () => {
  it("names the notice by the same code the vendor's tool lists", () => {
    const notice = { sig: 'made-up-signature-for-a-test' };
    expect(seatCodeText(notice)).toBe(
      `To free its seat, give DawaTill this code: ${removalCode(notice)}`,
    );
    expect(removalCode(notice)).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  });
});

describe('the sync key changed (ADR-026, key handoff)', () => {
  const wrongKey = (): never => {
    throw Object.assign(new Error('This device uses a different sync key. Pair it again.'), {
      name: 'SyncHttpError',
      status: 409,
      code: 'wrong_key',
    });
  };
  async function round(followRekey?: () => Promise<number>, onOldLicence?: () => Promise<boolean>) {
    const ph = await ledger(phone.deviceId);
    try {
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        signed: licence,
        relay: {
          relayId: 'cloud:test',
          kind: 'cloud',
          push: wrongKey,
          pull: wrongKey,
          ...(followRekey ? { followRekey } : {}),
        },
        ...(onOldLicence ? { onOldLicence } : {}),
        manual: true,
      });
      sync.start();
      await sync.run();
      const status = getSyncStatus();
      sync.stop();
      return status.block ?? (status.offline ? 'offline' : null);
    } finally {
      await ph.db.destroy();
    }
  }
  const refused = (reason: string) =>
    Promise.reject(Object.assign(new Error('refused'), { name: 'RekeyRefusedError', reason }));

  it('follows the handoff and shows no block when it switched', async () => {
    const follow = vi.fn(() => Promise.resolve(1));
    expect(await round(follow)).toBeNull();
    expect(follow).toHaveBeenCalledTimes(1);
  });

  it('says to add the device again only when the handoff was refused', async () => {
    const blocked = (b: unknown) => (b as { message?: string } | null)?.message;
    expect(blocked(await round(() => refused('signer_removed')))).toBe(KEY_CHANGED_MESSAGE);
    expect(blocked(await round())).toBe(KEY_CHANGED_MESSAGE);
  });

  it('a dropped line or a busy server while following is not a refusal (#128 review S4)', async () => {
    const httpErr = (status: number, retryable: boolean) =>
      Promise.reject(
        Object.assign(new Error('x'), { name: 'SyncHttpError', status, retryable, code: 'x' }),
      );
    expect(await round(() => httpErr(0, true))).toBe('offline');
    expect(await round(() => httpErr(503, true))).toBe('offline');
    expect(await round(() => httpErr(429, true))).toBe('offline');
  });

  it('a chain that does not end yet is waited for, not a refusal (#128 review M3)', async () => {
    expect(await round(() => refused('chain_incomplete'))).toBe('offline');
  });

  it('a wait that lasts tells the owner what to do, and ends by itself on the next key (#128 S8)', async () => {
    const ph = await ledger(phone.deviceId);
    const time = { now: NOW };
    let follow: () => Promise<number> = () => refused('chain_incomplete');
    const sync = new SyncService({
      ...ph,
      deviceId: phone.deviceId,
      licenceId: licence.licenceId,
      signed: licence,
      now: () => time.now,
      relay: {
        relayId: 'cloud:test',
        kind: 'cloud',
        push: wrongKey,
        pull: wrongKey,
        followRekey: () => follow(),
      },
      manual: true,
    });
    sync.start();
    const shown = () => {
      const s = getSyncStatus();
      return s.block?.message ?? (s.offline ? 'offline' : null);
    };
    try {
      await sync.run();
      expect(shown()).toBe('offline');
      time.now += KEY_CHANGE_WAIT_MS - 1;
      await sync.run();
      expect(shown()).toBe('offline');
      time.now += 1;
      await sync.run();
      expect(shown()).toBe(KEY_CHANGE_UNFINISHED_MESSAGE);
      // Still followed every round: the owner's key change ends it with no pairing.
      follow = () => Promise.resolve(1);
      await sync.run();
      expect(getSyncStatus().block).toBeNull();
      // A new wait starts from zero.
      follow = () => refused('chain_incomplete');
      time.now += KEY_CHANGE_WAIT_MS;
      await sync.run();
      expect(shown()).toBe('offline');
    } finally {
      sync.stop();
      await ph.db.destroy();
    }
  });

  it('a handoff that counts devices differently first tries the newer licence', async () => {
    const newer = vi.fn(() => Promise.resolve(true));
    expect(await round(() => refused('coverage'), newer)).toBeNull();
    expect(newer).toHaveBeenCalledTimes(1);
    // No newer licence: refused.
    const none = vi.fn(() => Promise.resolve(false));
    expect((await round(() => refused('coverage'), none)) as unknown).toMatchObject({
      message: KEY_CHANGED_MESSAGE,
    });
  });

  it('the test licence cannot change its key; any other can (#128 review N8)', () => {
    expect(canChangeSyncKey({ licenceId: TEST_LICENCE_ID })).toBe(false);
    expect(canChangeSyncKey({ licenceId: 'lic_MADEUPPAID001' })).toBe(true);
  });
});

describe('the key change owed after a removal (#128 review N15–N17)', () => {
  type Relay = Partial<LiveRelay>;
  /** A service for `who` on `db`; `time` moves its clock. */
  function service(
    who: { deviceId: string },
    db: Awaited<ReturnType<typeof ledger>>,
    relay: Relay,
    time: { now: number },
  ) {
    const view = new MemoryRelay().view(who.deviceId);
    const sync = new SyncService({
      ...db,
      deviceId: who.deviceId,
      licenceId: 'lic_MADEUPPAID001',
      signed: licence,
      now: () => time.now,
      relay: {
        relayId: view.relayId,
        kind: view.kind,
        push: (d, ops) => view.push(d, ops),
        pull: (c, l, o) => view.pull(c, l, o),
        ...relay,
      },
      manual: true,
    });
    sync.start();
    return sync;
  }
  const retired = (d: { deviceId: string; pubKey: string }) =>
    ({ deviceId: d.deviceId, pubKey: d.pubKey, reason: 'retired' }) as RemovalNotice;

  it('survives a restart between the removal and the key change (N15)', async () => {
    const ph = await ledger(phone.deviceId);
    const time = { now: NOW + DAY };
    try {
      // The removal finishes, then the app closes before the key changes (no `rekey` yet).
      const pending = [request(phone.deviceId, NOW + DAY)];
      const first = service(
        phone,
        ph,
        {
          removalRequests: () => pending,
          removeDevice: vi.fn(() => {
            pending.length = 0;
            return Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice);
          }),
        },
        time,
      );
      await first.run();
      first.stop();
      // Opened again: it still owes the key change, and makes it once.
      const rekey = vi.fn(() => Promise.resolve());
      const again = service(phone, ph, { rekey }, time);
      await again.run();
      await again.run();
      again.stop();
      expect(rekey).toHaveBeenCalledTimes(1);
    } finally {
      await ph.db.destroy();
    }
  });

  const tab = { deviceId: 'dev-web-tab00001', pubKey: 'c'.repeat(64) };
  const keyOf = (d: { deviceId: string; pubKey: string }) => `${d.deviceId}|${d.pubKey}`;
  /** Runs `who` through a retirement seen at its first round or later; returns its rekeys. */
  async function afterRetirement(
    who: { deviceId: string },
    opts: {
      gone: { deviceId: string; pubKey: string };
      /** What the current key's handoff carried (null: the key came by QR). */
      carried?: () => string[] | null;
      /** The retirement is already there on the first round. */
      atFirstRound?: boolean;
      steps: number[];
    },
  ): Promise<number[]> {
    const db = await ledger(who.deviceId);
    const time = { now: NOW };
    let notices: RemovalNotice[] = opts.atFirstRound ? [retired(opts.gone)] : [];
    const rekey = vi.fn(() => Promise.resolve());
    const sync = service(
      who,
      db,
      {
        rekey,
        removalNotices: () => notices,
        keyRemovals: () => Promise.resolve(opts.carried?.() ?? null),
      },
      time,
    );
    const calls: number[] = [];
    try {
      await sync.run();
      notices = [retired(opts.gone)];
      for (const step of opts.steps) {
        time.now = NOW + step;
        await sync.run();
        calls.push(rekey.mock.calls.length);
      }
      return calls;
    } finally {
      sync.stop();
      await db.db.destroy();
    }
  }
  const D = RETIRED_REKEY_DELAY_MS;

  it('after a device retired itself, the remaining devices change the key in turn (N16, S2)', async () => {
    // The tablet retires: the PC (activated first) after one delay, the phone only after two.
    expect(await afterRetirement(pc, { gone: tab, steps: [0, D - 1, D, 3 * D, 9 * D] })).toEqual([
      0, 0, 1, 1, 1,
    ]);
    expect(
      await afterRetirement(phone, { gone: tab, steps: [0, D, 2 * D - 1, 2 * D, 9 * D] }),
    ).toEqual([0, 0, 0, 1, 1]);
    // The PC itself retired: the phone is now first.
    expect(await afterRetirement(phone, { gone: pc, steps: [0, D] })).toEqual([0, 1]);
  });

  it('a key whose handoff carried the retirement costs no further key change (#131 M1, S2)', async () => {
    // The asking device (or the owner, or the PC) changed the key after the retirement: its
    // handoff carried it. Neither the PC nor the phone changes it again.
    const carried = () => [keyOf(tab)];
    expect(await afterRetirement(pc, { gone: tab, carried, steps: [D, 9 * D] })).toEqual([0, 0]);
    expect(await afterRetirement(phone, { gone: tab, carried, steps: [2 * D, 9 * D] })).toEqual([
      0, 0,
    ]);
  });

  it('a key that keeps out only some of the retired devices is changed (#131 M1)', async () => {
    const other = { deviceId: 'dev-web-old00001', pubKey: 'd'.repeat(64) };
    const db = await ledger(pc.deviceId);
    const time = { now: NOW };
    let notices: RemovalNotice[] = [];
    const rekey = vi.fn(() => Promise.resolve());
    const sync = service(
      pc,
      db,
      { rekey, removalNotices: () => notices, keyRemovals: () => Promise.resolve([keyOf(tab)]) },
      time,
    );
    try {
      await sync.run();
      notices = [retired(tab), retired(other)];
      await sync.run();
      time.now += D;
      await sync.run();
      expect(rekey).toHaveBeenCalledTimes(1);
    } finally {
      sync.stop();
      await db.db.destroy();
    }
  });

  it('a device paired by QR after the last handoff, then retired, gets its key change (#131 M1)', async () => {
    // The current key's handoff carried an earlier removal only (the phone was paired with that
    // key by QR afterwards); the phone then retires: the PC changes the key.
    const earlier = () => [keyOf({ deviceId: 'dev-web-old00001', pubKey: 'd'.repeat(64) })];
    expect(await afterRetirement(pc, { gone: phone, carried: earlier, steps: [0, D] })).toEqual([
      0, 1,
    ]);
    // A key that came by QR (nothing known): changed too.
    expect(await afterRetirement(pc, { gone: phone, steps: [0, D] })).toEqual([0, 1]);
  });

  it('a retirement already there on the first round is owed too, unless the key keeps it out (#131 S1)', async () => {
    expect(await afterRetirement(pc, { gone: tab, atFirstRound: true, steps: [D, 9 * D] })).toEqual(
      [1, 1],
    );
    expect(
      await afterRetirement(pc, {
        gone: tab,
        atFirstRound: true,
        carried: () => [keyOf(tab)],
        steps: [D, 9 * D],
      }),
    ).toEqual([0, 0]);
  });

  it('a finished removal request is skipped only when the key already keeps that device out (#131)', async () => {
    for (const [carried, expected] of [
      [null, 1],
      [[keyOf({ deviceId: 'dev-web-old00001', pubKey: 'd'.repeat(64) })], 1],
      [[keyOf(pc)], 0],
    ] as const) {
      const db = await ledger(phone.deviceId);
      const pending = [request(phone.deviceId, NOW + DAY)];
      const rekey = vi.fn(() => Promise.resolve());
      const sync = service(
        phone,
        db,
        {
          rekey,
          keyRemovals: () => Promise.resolve(carried === null ? null : [...carried]),
          removalRequests: () => pending,
          removeDevice: vi.fn(() => {
            pending.length = 0;
            return Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice);
          }),
        },
        { now: NOW + DAY },
      );
      try {
        await sync.run();
        await sync.run();
        expect(rekey).toHaveBeenCalledTimes(expected);
      } finally {
        sync.stop();
        await db.db.destroy();
      }
    }
  });

  it('the removals the current key’s handoff carried are kept across app starts (#131)', async () => {
    const db = await ledger(pc.deviceId);
    try {
      const key = 'cloud.keyRemovals.v1';
      expect(await readTransportState(db.db, key)).toBeNull();
      await writeTransportState(db.db, key, '{"kid":"k1","removed":["a|b"]}');
      await writeTransportState(db.db, key, '{"kid":"k2","removed":["c|d"]}');
      expect(await readTransportState(db.db, key)).toBe('{"kid":"k2","removed":["c|d"]}');
      // Its own namespace: the kept removal notices are untouched.
      expect(await savedRemovalNotices(db.db)).toEqual([]);
    } finally {
      await db.db.destroy();
    }
  });

  it('gives up only after a day of failures, not counting dropped lines, and says so (N17, #131 S3)', async () => {
    const db = await ledger(phone.deviceId);
    const time = { now: NOW + DAY };
    const pending = [request(phone.deviceId, NOW + DAY)];
    let answer: 'drop' | 'fail' | 'ok' = 'drop';
    const rekey = vi.fn(() =>
      answer === 'ok'
        ? Promise.resolve()
        : Promise.reject(
            answer === 'drop'
              ? Object.assign(new Error('offline'), { name: 'SyncHttpError', status: 0 })
              : Object.assign(new Error('refused'), { name: 'SyncHttpError', status: 400 }),
          ),
    );
    let kid = 'kid-1';
    const sync = service(
      phone,
      db,
      {
        rekey,
        keyId: () => kid,
        removalRequests: () => pending,
        removeDevice: vi.fn(() => {
          pending.length = 0;
          return Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice);
        }),
      },
      time,
    );
    let again: SyncService | null = null;
    try {
      // Two days of dropped lines: still owed, no warning.
      for (let i = 0; i < 24; i += 1) {
        await sync.run();
        time.now += 2 * 60 * 60_000;
      }
      expect(getSyncStatus().keyChangeWarning).toBeNull();
      const dropped = rekey.mock.calls.length;
      expect(dropped).toBe(24);
      // Refused every time: tried with a backoff (at most hourly), given up after a day.
      answer = 'fail';
      const start = time.now;
      await sync.run();
      time.now += 20_000;
      await sync.run();
      expect(rekey.mock.calls.length).toBe(dropped + 1);
      while (time.now < start + REKEY_GIVE_UP_MS - 60 * 60_000) {
        time.now += 30 * 60_000;
        await sync.run();
      }
      expect(getSyncStatus().keyChangeWarning).toBeNull();
      time.now = start + REKEY_GIVE_UP_MS + 60 * 60_000;
      await sync.run();
      expect(getSyncStatus().keyChangeWarning).toBe(KEY_CHANGE_FAILED_MESSAGE);
      expect(describeSyncStatus(getSyncStatus(), time.now).label).toBe(
        `Sync warning: ${KEY_CHANGE_FAILED_MESSAGE}`,
      );
      const tries = rekey.mock.calls.length;
      expect(tries - dropped).toBeLessThan(30);
      time.now += 4 * 60 * 60_000;
      await sync.run();
      expect(rekey.mock.calls.length).toBe(tries);
      // Kept across a restart...
      sync.stop();
      again = service(phone, db, { rekey, keyId: () => kid }, time);
      await again.run();
      expect(getSyncStatus().keyChangeWarning).toBe(KEY_CHANGE_FAILED_MESSAGE);
      // ...until the key changes, on any device.
      kid = 'kid-2';
      await again.run();
      expect(getSyncStatus().keyChangeWarning).toBeNull();
      expect(rekey.mock.calls.length).toBe(tries);
    } finally {
      sync.stop();
      again?.stop();
      await db.db.destroy();
    }
  });

  it('the day’s key changes used up: tried again tomorrow, counted; busy: backed off, not counted (#131 review M2)', async () => {
    /** Runs a round at each of `minutes` (after the start); returns the minutes it tried at. */
    const run = async (error: Record<string, unknown>, minutes: number[]) => {
      const db = await ledger(phone.deviceId);
      // 10:00 UTC on the day the request finishes.
      const start = Date.UTC(2026, 11, 6, 10, 0, 0);
      const time = { now: start };
      const pending = [request(phone.deviceId, NOW + DAY)];
      const rekey = vi.fn(() => Promise.reject(Object.assign(new Error('no'), error)));
      const sync = service(
        phone,
        db,
        {
          rekey,
          keyId: () => 'kid-1',
          removalRequests: () => pending,
          removeDevice: vi.fn(() => {
            pending.length = 0;
            return Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice);
          }),
        },
        time,
      );
      const at: number[] = [];
      try {
        for (const m of minutes) {
          time.now = start + m * 60_000;
          const before = rekey.mock.calls.length;
          await sync.run();
          if (rekey.mock.calls.length > before) at.push(m);
        }
        return { at, warning: getSyncStatus().keyChangeWarning };
      } finally {
        sync.stop();
        await db.db.destroy();
      }
    };
    const every = (step: number, until: number) =>
      Array.from({ length: Math.floor(until / step) + 1 }, (_, i) => i * step);
    // Used up: once at 10:00, then only at each midnight UTC (minutes 840 and 2280), and counted:
    // failing for a day, the owner is told.
    const daily = await run(
      { name: 'SyncHttpError', status: 429, code: 'daily_limit' },
      every(30, 40 * 60),
    );
    expect(daily.at).toEqual([0, 840, 2280]);
    expect(daily.warning).toBe(KEY_CHANGE_FAILED_MESSAGE);
    // Another till compacting: a minute, two, four... at most an hour; never given up.
    const busy = await run({ name: 'SyncHttpError', status: 409, code: 'compaction_busy' }, [
      ...every(1, 240),
      30 * 60,
      31 * 60,
    ]);
    expect(busy.at.slice(0, 8)).toEqual([0, 1, 3, 7, 15, 31, 63, 123]);
    const gaps = busy.at.slice(1, 9).map((m, i) => m - (busy.at[i] ?? 0));
    expect(Math.max(...gaps)).toBe(60);
    expect(busy.warning).toBeNull();
  }, 30_000);

  it('a key changed by hand on this device clears what it owed (N17)', async () => {
    const db = await ledger(phone.deviceId);
    const pending = [request(phone.deviceId, NOW + DAY)];
    const rekey = vi.fn(() => Promise.resolve());
    const sync = service(
      phone,
      db,
      {
        removalRequests: () => pending,
        removeDevice: vi.fn(() => {
          pending.length = 0;
          return Promise.resolve({ deviceId: pc.deviceId } as RemovalNotice);
        }),
      },
      { now: NOW + DAY },
    );
    try {
      // Owed (no `rekey` on this relay yet), then the owner changes the key by hand.
      await sync.run();
      expect((await readKeyChange(db.db)).due?.devices).toEqual([keyOf(pc)]);
      sync.stop();
      const again = service(phone, db, { rekey }, { now: NOW + DAY });
      await again.changeSyncKey();
      expect(rekey).toHaveBeenCalledTimes(1);
      expect((await readKeyChange(db.db)).due).toBeNull();
      await again.run();
      expect(rekey).toHaveBeenCalledTimes(1);
      again.stop();
    } finally {
      await db.db.destroy();
    }
  });
});

describe('a device whose clock is behind (#128 review N13)', () => {
  it('says to set its date and time when the cloud sent removals dated far ahead of it', async () => {
    const ph = await ledger(phone.deviceId);
    try {
      const ok = () => Promise.resolve({ acceptedSeq: 0 });
      const sync = new SyncService({
        ...ph,
        deviceId: phone.deviceId,
        licenceId: licence.licenceId,
        signed: licence,
        relay: {
          relayId: 'cloud:test',
          kind: 'cloud',
          push: ok,
          pull: () => Promise.resolve({ ops: [], cursor: '0', more: false }),
          noticesDatedAhead: () => 1,
        },
        manual: true,
      });
      sync.start();
      await sync.run();
      expect(getSyncStatus().clockWarning).toMatch(/clock is behind/);
      sync.stop();
    } finally {
      await ph.db.destroy();
    }
  });
});
