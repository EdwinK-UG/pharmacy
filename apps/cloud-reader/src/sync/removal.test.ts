/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  signRemovalAsk,
  signRemovalNotice,
  signRemovalRequest,
  verifyRemovalAsk,
  type RemovalNoticeBody,
  type RemovalRequest,
} from '@dawa/licensing';
import { createDeviceProof, generateDeviceKeyPair, type LicenceBody } from '@dawa/licensing';
import {
  asOpRelay,
  deriveSyncKeys,
  newSyncKey,
  sealBatch,
  type CloudInit,
  type CloudTransportOptions,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { device, licenceBody } from '../test-helpers.js';
import { TenantSyncCore, type SyncStorage } from './core.js';
import { readQuotas } from './tenant.js';
import {
  SECRETS,
  TENANT,
  device2,
  device3,
  syncLicence3,
  installWebSocketPair,
  syncLicence,
  syncRig,
  type SyncRig,
  wipeAfterWait,
} from './test-sync.js';

/**
 * The owner removes a device in the app (ADR-026): a notice signed by a listed device blocks the
 * removed one at the relay, and every till refuses that key's ops beyond the bound. Made-up data.
 */
const KEY = newSyncKey();
beforeAll(() => installWebSocketPair());

// In `syncLicence`, dev-1 is listed first with the same activation time: dev-1 is the older.
const notice = (over: Partial<RemovalNoticeBody> = {}): RemovalNoticeBody => ({
  v: 1,
  licenceId: TENANT,
  deviceId: 'dev-2',
  pubKey: device2.publicKeyHex,
  lastSeq: 0,
  lastHash: '',
  reason: 'lost',
  by: 'dev-1',
  at: '2026-12-04T09:00:00.000Z',
  ...over,
});
const signedBy = (secret: string, over: Partial<RemovalNoticeBody> = {}) =>
  signRemovalNotice(notice(over), secret);
/** Asks the relay to remove `target` after 24 hours, with the request signed by that device. */
const signedRequests = new Map<string, RemovalRequest>();
async function requested(
  rig: SyncRig,
  t: Awaited<ReturnType<SyncRig['client']>>,
  target: { deviceId: string; pubKey: string },
  reason: 'lost' | 'broken' | 'replaced',
) {
  const request = signRemovalRequest(
    {
      v: 1,
      kind: 'request',
      licenceId: TENANT,
      deviceId: target.deviceId,
      pubKey: target.pubKey,
      reason,
      by: t.deviceId,
      at: new Date(rig.clock.now).toISOString(),
    },
    SECRETS[t.deviceId as keyof typeof SECRETS]!,
  );
  const r = await t.requestRemoval(request);
  // The notice that finishes it carries the request the relay holds.
  if (r.state === 'requested' && r.request !== undefined) {
    signedRequests.set(`${t.deviceId}|${target.deviceId}`, r.request as RemovalRequest);
  }
  return r;
}

/** An ask's body without its signature (to change a field and sign again). */
const stripSig = <T extends { sig: string }>(a: T): Omit<T, 'sig'> => {
  const { sig: _s, ...rest } = a;
  void _s;
  return rest;
};
/** The PC's signed ask to the phone (or as given) to send everything and retire, for 10 minutes. */
const askOf = (
  now: number,
  over: { deviceId?: string; pubKey?: string; by?: string } = {},
  secret = device.secretKeyHex,
) =>
  signRemovalAsk(
    {
      v: 1,
      kind: 'ask',
      licenceId: TENANT,
      deviceId: 'dev-2',
      pubKey: device2.publicKeyHex,
      reason: 'broken',
      by: 'dev-1',
      at: new Date(now).toISOString(),
      until: new Date(now + 10 * 60_000).toISOString(),
      ...over,
    },
    secret,
  );

/** A client whose pull answers can be rewritten (a relay that lies about what it holds). */
function clientVia(
  rig: SyncRig,
  deviceId: 'dev-1' | 'dev-2',
  rewritePull: (json: Record<string, unknown>) => Record<string, unknown>,
  opts: { licence?: string; init?: Partial<CloudInit> } = {},
) {
  const fetch: CloudTransportOptions['fetch'] = async (r) => {
    const body = r.body ? new Uint8Array(await r.arrayBuffer()) : null;
    const headers = new Headers(r.headers);
    if (body) headers.set('content-length', String(body.length));
    // This relay rewrites JSON pages: it asks the real one for JSON, not the binary page.
    headers.delete('accept');
    const init: RequestInit = { method: r.method, headers };
    if (body) init.body = body as Uint8Array<ArrayBuffer>;
    const res = await rig.send(new Request(r.url, init));
    if (!new URL(r.url).pathname.endsWith('/pull') || !res.ok) return res;
    const json = rewritePull((await res.json()) as Record<string, unknown>);
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return rig.client(deviceId, KEY, opts.licence ?? syncLicence(), { fetch }, opts.init ?? {});
}

describe('starting a new ledger after removing the other devices', () => {
  it('accepts a different sequence 1 from the surviving device after the wipe and new key', async () => {
    const rig = syncRig();
    const oldKey = newSyncKey();
    const owner = await rig.client('dev-1', oldKey);
    const phone = await rig.client('dev-2', oldKey);
    const oldOwnerOps = await chain('dev-1', 1, 3);
    const phoneOps = await chain('dev-2', 1, 2);
    await owner.push(oldOwnerOps);
    await phone.push(phoneOps);
    await owner.postRemoval(
      signedBy(device.secretKeyHex, { lastSeq: 2, lastHash: phoneOps[1]!.hash }),
    );

    await wipeAfterWait(rig, owner, { forgetKey: true });
    const fresh = await rig.client('dev-1', newSyncKey());
    const newOwnerOps = await chain('dev-1', 1, 1, undefined, 'ten-reset-fixture');
    expect(newOwnerOps[0]!.hash).not.toBe(oldOwnerOps[0]!.hash);
    await expect(fresh.pushOnce(newOwnerOps)).resolves.toEqual({ acceptedSeq: 1 });
    expect((await fresh.heads()).devices).toEqual({ 'dev-1': 1 });

    await expect(
      phone.pushOnce(await chain('dev-2', 3, 1, phoneOps[1]!.hash)),
    ).rejects.toMatchObject({ status: 423, code: 'device_removed' });
  });
});

describe('the owner removes a device in the app (ADR-026)', () => {
  it('blocks the device at once; the other tills get the notice and keep syncing', async () => {
    const rig = syncRig();
    const phone = await rig.client('dev-2', KEY);
    const ops = await chain('dev-2', 1, 3, undefined, TENANT);
    expect(await asOpRelay(phone).push('dev-2', ops)).toEqual({ acceptedSeq: 3 });
    // The phone has its notification socket open.
    const { ticket } = (await (
      await rig.send(await rig.req({ method: 'POST', path: '/v1/sync/ticket', deviceId: 'dev-2' }))
    ).json()) as { ticket: string };
    await rig.send(
      new Request(`https://reader.test/v1/sync/ws?ticket=${ticket}`, {
        headers: { upgrade: 'websocket' },
      }),
    );
    const phoneSocket = rig.ns.states.get(`tenant:${TENANT}`)!.sockets.at(-1)!;
    expect(phoneSocket.closed).toBeNull();

    const pc = await rig.client('dev-1', KEY);
    const n = signedBy(device.secretKeyHex, { lastSeq: 3, lastHash: ops[2]!.hash });
    expect(await pc.postRemoval(n)).toEqual({ notice: n, duplicate: false });
    expect(phoneSocket.closed).toBe('removed'); // it hears nothing more
    // Sent again (a lost reply): the same answer, nothing changes.
    expect(await pc.postRemoval(n)).toEqual({ notice: n, duplicate: true });

    // The phone is refused everything from now on, so its bound cannot move.
    await expect(
      asOpRelay(phone).push('dev-2', await chain('dev-2', 4, 1, ops[2]!.hash, TENANT)),
    ).rejects.toMatchObject({ status: 423, code: 'device_removed' });
    await expect(phone.heads()).rejects.toMatchObject({ status: 423, code: 'device_removed' });

    // Another till pulls the notice with the history, verifies it and keeps the phone's 3 ops.
    const other = await rig.client('dev-1', KEY);
    const got: string[] = [];
    for await (const page of other.pull(null)) got.push(...page.ops.map((o) => o.id));
    expect(got).toEqual(ops.map((o) => o.id));
    expect(other.removalNotices()).toEqual([n]);
    expect((await other.heads()).devices['dev-2']).toBe(3);

    // The vendor's signed revision with the same bound follows: taken (the head did not move).
    const revision = syncLicence({
      revision: 2,
      devices: licenceBody().devices,
      removed: [
        {
          deviceId: 'dev-2',
          pubKey: device2.publicKeyHex,
          lastSeq: 3,
          lastHash: ops[2]!.hash,
          removedAt: '2026-12-04T10:00:00Z',
        },
      ],
    });
    const res = await rig.send(
      new Request('https://reader.test/v1/sync/revision', {
        method: 'POST',
        headers: { 'content-length': String(new TextEncoder().encode(revision).length) },
        body: revision,
      }),
    );
    expect(res.status).toBe(200);
  });

  it('the stated bound must be the relay head: 409 with the head, then signed again', async () => {
    const rig = syncRig();
    const phone = asOpRelay(await rig.client('dev-2', KEY));
    const ops = await chain('dev-2', 1, 5, undefined, TENANT);
    expect(await phone.push('dev-2', ops.slice(0, 2))).toEqual({ acceptedSeq: 2 });
    const pc = await rig.client('dev-1', KEY);
    // The app read the head (2), then the phone sent 3 more before the notice arrived.
    expect(await phone.push('dev-2', ops.slice(2))).toEqual({ acceptedSeq: 5 });
    const stale = signedBy(device.secretKeyHex, { lastSeq: 2, lastHash: ops[1]!.hash });
    await expect(pc.postRemoval(stale)).rejects.toMatchObject({
      status: 409,
      code: 'removal_bound',
      high: 5,
      highHash: ops[4]!.hash,
    });
    // Nothing was blocked by the refused notice.
    expect(
      (await rig.send(await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2' }))).status,
    ).toBe(200);
    const fresh = signedBy(device.secretKeyHex, { lastSeq: 5, lastHash: ops[4]!.hash });
    expect((await pc.postRemoval(fresh)).duplicate).toBe(false);
    expect(
      (await rig.send(await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2' }))).status,
    ).toBe(423);
  });

  it('a newer device cannot remove an older one; only itself retires; never the last device', async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const phone = await rig.client('dev-2', KEY);
    // The phone (newer) removing the PC (older): refused, nothing blocked.
    const fromPhone = signedBy(device2.secretKeyHex, {
      deviceId: 'dev-1',
      pubKey: device.publicKeyHex,
      by: 'dev-2',
    });
    await expect(phone.postRemoval(fromPhone)).rejects.toMatchObject({
      status: 403,
      code: 'removal_refused',
    });
    // A notice signed by the PC, sent by the phone: a device sends only its own.
    await expect(phone.postRemoval(signedBy(device.secretKeyHex))).rejects.toMatchObject({
      status: 403,
      code: 'removal_refused',
    });
    // "lost" for itself, or "retired" for another: refused.
    await expect(
      pc.postRemoval(
        signedBy(device.secretKeyHex, { deviceId: 'dev-1', pubKey: device.publicKeyHex }),
      ),
    ).rejects.toMatchObject({ status: 403, code: 'removal_refused' });
    await expect(
      pc.postRemoval(signedBy(device.secretKeyHex, { reason: 'retired' })),
    ).rejects.toMatchObject({ status: 403, code: 'removal_refused' });
    expect((await pc.heads()).epoch).toBeTruthy();

    // The phone retires itself: fine (the PC stays). Then the PC cannot retire: it is the last.
    const retired = signedBy(device2.secretKeyHex, { by: 'dev-2', reason: 'retired' });
    expect((await phone.postRemoval(retired)).duplicate).toBe(false);
    await expect(phone.heads()).rejects.toMatchObject({ status: 423, code: 'device_removed' });
    await expect(
      pc.postRemoval(
        signedBy(device.secretKeyHex, {
          deviceId: 'dev-1',
          pubKey: device.publicKeyHex,
          reason: 'retired',
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'removal_refused' });
    expect((await pc.heads()).devices).toEqual({});
  });

  it('a till refuses the removed key beyond the bound even when the relay serves it', async () => {
    const rig = syncRig();
    const phone = asOpRelay(await rig.client('dev-2', KEY));
    const ops = await chain('dev-2', 1, 5, undefined, TENANT);
    expect(await phone.push('dev-2', ops)).toEqual({ acceptedSeq: 5 });
    // A relay that kept the phone's ops 4 and 5 after the owner's notice bounded it at 3.
    const n = signedBy(device.secretKeyHex, { lastSeq: 3, lastHash: ops[2]!.hash });
    const lying = await clientVia(rig, 'dev-1', (json) => ({ ...json, removals: [n] }));
    const pulling = async () => {
      for await (const page of lying.pull(null)) void page;
    };
    await expect(pulling()).rejects.toMatchObject({
      name: 'SyncBatchError',
      reason: { code: 'beyond_removal' },
    });
    // A notice the licence's rule refuses (the newer phone removing the PC) is ignored.
    const forged = signedBy(device2.secretKeyHex, {
      deviceId: 'dev-1',
      pubKey: device.publicKeyHex,
      by: 'dev-2',
    });
    const ignoring = await clientVia(rig, 'dev-1', (json) => ({ ...json, removals: [forged] }));
    for await (const page of ignoring.pull(null)) void page;
    expect(ignoring.removalNotices()).toEqual([]);
  });

  it('a push already on its way when the removal lands is refused in its transaction', async () => {
    const rig = syncRig();
    // Open the object, then drive its core directly: the request passed the entry check before
    // the removal was recorded (the body was still arriving).
    await rig.send(await rig.req({ path: '/v1/sync/heads' }));
    const name = [...rig.ns.states.keys()][0]!;
    const st = rig.ns.states.get(name)!.storage;
    const wrap = (x: typeof st): SyncStorage => ({
      get: (k) => x.get(k),
      put: (k, v) => x.put(k, v),
      delete: async (k) => {
        await x.delete(k);
      },
      list: (o) => x.list(o),
      setAlarm: (t) => x.setAlarm(t),
      getAlarm: () => x.getAlarm(),
      transaction: (fn) => x.transaction((txn) => fn(wrap(txn))),
    });
    const core = new TenantSyncCore(wrap(st), TENANT, readQuotas(rig.env));
    const keys = await deriveSyncKeys(KEY, TENANT);
    const ops = await chain('dev-2', 1, 2, undefined, TENANT);
    const sealed = await sealBatch(keys, 'dev-2', ops, (purpose, bind) =>
      Promise.resolve(
        createDeviceProof({
          deviceId: 'dev-2',
          secretKeyHex: device2.secretKeyHex,
          licenceId: TENANT,
          purpose,
          nowMs: rig.clock.now,
          bind,
        }),
      ),
    );
    const n = signedBy(device.secretKeyHex);
    const listed = [
      { deviceId: 'dev-1', pubKey: device.publicKeyHex },
      { deviceId: 'dev-2', pubKey: device2.publicKeyHex },
    ];
    expect(await core.recordRemoval(n, JSON.stringify(n), listed, rig.clock.now)).toMatchObject({
      ok: true,
      duplicate: false,
    });
    expect(await core.push('dev-2', sealed, rig.clock.now, device2.publicKeyHex)).toMatchObject({
      ok: false,
      status: 423,
      code: 'device_removed',
    });
    expect((await core.heads(rig.clock.now)).devices['dev-2']).toBeUndefined();
    // The same device id under a NEW key (the vendor added it back) is not blocked.
    expect(await core.push('dev-2', sealed, rig.clock.now, 'f'.repeat(64))).toMatchObject({
      ok: true,
    });
  });

  it('sync first: a broken device is asked to send everything, then retires itself at its head', async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const phone = await rig.client('dev-2', KEY);
    const pull = async (t: typeof pc) => {
      for await (const page of t.pull(null)) void page;
    };
    // Only an older device may ask, and only about a newer one.
    await expect(
      phone.askToSend(
        askOf(
          rig.clock.now,
          { deviceId: 'dev-1', pubKey: device.publicKeyHex, by: 'dev-2' },
          device2.secretKeyHex,
        ),
      ),
    ).rejects.toMatchObject({ status: 403, code: 'removal_refused' });
    // An ask the PC signed, sent by the phone: refused (a device sends only its own).
    await expect(phone.askToSend(askOf(rig.clock.now))).rejects.toMatchObject({
      status: 403,
      code: 'removal_refused',
    });
    const ask = askOf(rig.clock.now);
    const asked = await pc.askToSend(ask);
    expect(asked).toEqual({ state: 'waiting', until: rig.clock.now + 10 * 60_000 });
    expect(await pc.removalStatus('dev-2')).toEqual(asked);
    // The phone gets the signed ask on its next pull, and can verify it; the PC is not asked.
    await pull(phone);
    expect(phone.removalRequested).toEqual(ask);
    expect(
      verifyRemovalAsk(phone.removalRequested, JSON.parse(syncLicence()), rig.clock.now).ok,
    ).toBe(true);
    await pull(pc);
    expect(pc.removalRequested).toBeNull();
    // The phone sends what it still held, then retires itself at its own head.
    const ops = await chain('dev-2', 1, 4, undefined, TENANT);
    expect(await asOpRelay(phone).push('dev-2', ops)).toEqual({ acceptedSeq: 4 });
    const retired = signedBy(device2.secretKeyHex, {
      by: 'dev-2',
      reason: 'retired',
      lastSeq: 4,
      lastHash: ops[3]!.hash,
    });
    await phone.postRemoval(retired);
    // The PC sees it removed, with every op it sent; asking again says so too.
    expect(await pc.removalStatus('dev-2')).toEqual({ state: 'removed', notice: retired });
    expect(await pc.askToSend(askOf(rig.clock.now))).toEqual({
      state: 'removed',
      notice: retired,
    });
    expect((await pc.heads()).devices['dev-2']).toBe(4);
  });

  it('an ask that is not answered lapses after 10 minutes; the remover then blocks at the head', async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const phone = await rig.client('dev-2', KEY);
    await pc.askToSend(askOf(rig.clock.now));
    rig.clock.now += 10 * 60_000 + 1;
    expect(await pc.removalStatus('dev-2')).toEqual({ state: 'none' });
    for await (const page of phone.pull(null)) void page;
    expect(phone.removalRequested).toBeNull();
    const n = signedBy(device.secretKeyHex, {
      reason: 'broken',
      at: new Date(rig.clock.now).toISOString(),
    });
    expect((await pc.postRemoval(n)).duplicate).toBe(false);
    expect(await pc.removalStatus('dev-2')).toEqual({ state: 'removed', notice: n });
  });

  it('a removed device is told with the signed notice; status only for devices of the licence', async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const phone = await rig.client('dev-2', KEY);
    const n = signedBy(device.secretKeyHex);
    await pc.postRemoval(n);
    await expect(phone.heads()).rejects.toMatchObject({
      status: 423,
      code: 'device_removed',
      notice: n,
    });
    await expect(pc.removalStatus('dev-not-ours')).rejects.toMatchObject({ status: 404 });
  });

  it('two notices on one page are both kept (one awaited save); after a restart the relay withholds both', async () => {
    const rig = syncRig();
    const phone = asOpRelay(await rig.client('dev-2', KEY));
    const ops = await chain('dev-2', 1, 5, undefined, TENANT);
    expect(await phone.push('dev-2', ops)).toEqual({ acceptedSeq: 5 });
    // A third device (a tablet) on the licence, so two removals can arrive together.
    const tablet = generateDeviceKeyPair();
    const three = syncLicence({
      seats: 3,
      devices: [
        ...(JSON.parse(syncLicence()) as { devices: LicenceBody['devices'] }).devices,
        {
          deviceId: 'dev-3',
          pubKey: tablet.publicKeyHex,
          fingerprintHash: 'c'.repeat(64),
          activatedAt: '2026-12-03T08:00:00Z',
        },
      ],
    });
    const n2 = signedBy(device.secretKeyHex, { lastSeq: 3, lastHash: ops[2]!.hash });
    const n3 = signedBy(device.secretKeyHex, { deviceId: 'dev-3', pubKey: tablet.publicKeyHex });
    // A store that reads, waits, then writes (as the app's ledger does): saves that overlapped
    // would lose one. The transport hands both over in one awaited batch.
    let kept: unknown[] = [];
    const calls: number[] = [];
    const onNotices = async (ns: unknown[]) => {
      calls.push(ns.length);
      const before = kept;
      await new Promise((r) => setTimeout(r, 5));
      kept = [...before, ...ns];
    };
    const first = await clientVia(rig, 'dev-1', (json) => ({ ...json, removals: [n2, n3] }), {
      licence: three,
      init: { onNotices },
    });
    const pullAll = async (t: typeof first) => {
      for await (const page of t.pull(null)) void page;
    };
    await expect(pullAll(first)).rejects.toMatchObject({ reason: { code: 'beyond_removal' } });
    expect(calls).toEqual([2]);
    expect(kept).toEqual([n2, n3]);
    // After a restart, with neither notice served any more: both still bound their keys.
    const restarted = await rig.client('dev-1', KEY, three, {}, { savedNotices: kept });
    expect(restarted.removalNotices()).toEqual([n2, n3]);
    await expect(pullAll(restarted)).rejects.toMatchObject({
      name: 'SyncBatchError',
      reason: { code: 'beyond_removal' },
    });
  });

  it('a notice that could not be kept is offered again on the next pull', async () => {
    const rig = syncRig();
    const n = signedBy(device.secretKeyHex);
    let fail = true;
    const kept: unknown[] = [];
    const t = await clientVia(rig, 'dev-1', (json) => ({ ...json, removals: [n] }), {
      init: {
        onNotices: async (ns) => {
          if (fail) throw new Error('disk full');
          kept.push(...ns);
        },
      },
    });
    const pullAll = async () => {
      for await (const page of t.pull(null)) void page;
    };
    await pullAll();
    expect(kept).toEqual([]);
    // Not counted as known (so offered again); its bound applies meanwhile.
    expect(t.removalNotices()).toEqual([]);
    fail = false;
    await pullAll();
    expect(kept).toEqual([n]);
  });

  describe('a newer device removing an older one (24-hour wait)', () => {
    const DAY = 24 * 3600_000;
    const pcAsTarget = { deviceId: 'dev-1', pubKey: device.publicKeyHex };
    const fromPhone = (over: Partial<RemovalNoticeBody>) =>
      signedBy(device2.secretKeyHex, {
        ...pcAsTarget,
        by: 'dev-2',
        reason: 'broken',
        // After a request: the signed request the relay holds (removal-notice hardening).
        ...(over.waitFrom !== undefined && signedRequests.has('dev-2|dev-1')
          ? { request: signedRequests.get('dev-2|dev-1') }
          : {}),
        ...over,
      });
    const pullAll = async (t: Awaited<ReturnType<SyncRig['client']>>) => {
      for await (const page of t.pull(null)) void page;
    };
    /**
     * The PC pulls (the reply carries the request) and then calls again: it got that reply, so
     * it could see the banner. Returns when that counts from.
     */
    const see = async (t: Awaited<ReturnType<SyncRig['client']>>, rig: SyncRig) => {
      await pullAll(t);
      await t.heads();
      return rig.clock.now;
    };
    const stampOf = (
      r: Awaited<ReturnType<Awaited<ReturnType<SyncRig['client']>>['requestRemoval']>>,
    ) => (r.state === 'requested' ? r.waitFrom : '');

    it('waits 24 hours by the relay clock once the PC could see it, then removes', async () => {
      const rig = syncRig();
      const pc = await rig.client('dev-1', KEY);
      const phone = await rig.client('dev-2', KEY);
      // The older PC removes the phone at once, so it is told no wait is needed.
      await expect(
        requested(rig, pc, { deviceId: 'dev-2', pubKey: device2.publicKeyHex }, 'lost'),
      ).rejects.toMatchObject({ status: 409, code: 'removal_refused' });
      const req = await requested(rig, phone, pcAsTarget, 'broken');
      const waitFrom = stampOf(req);
      // Not seen yet: a week while the PC has not pulled.
      expect(req).toMatchObject({
        state: 'requested',
        by: 'dev-2',
        reason: 'broken',
        waitFrom: new Date(rig.clock.now).toISOString(),
        until: rig.clock.now + 7 * DAY,
        seen: false,
        expires: rig.clock.now + 30 * DAY,
      });
      // The PC pulls (it shows the banner) and calls again: from then on the 24 hours count.
      rig.clock.now += 1000;
      const seenAt = await see(pc, rig);
      await pullAll(pc);
      expect(pc.removalRequests).toEqual([
        expect.objectContaining({ deviceId: 'dev-1', seen: true, until: seenAt + DAY }),
      ]);
      // Asked again: the same request (the wait does not restart).
      expect(stampOf(await requested(rig, phone, pcAsTarget, 'broken'))).toBe(waitFrom);
      // Signed as if 24 hours had passed, but the relay's clock says no: a notice dated a day
      // ahead of the relay is refused before anything else (#123 review S4).
      const early = fromPhone({ waitFrom, at: new Date(Date.parse(waitFrom) + DAY).toISOString() });
      await expect(phone.postRemoval(early)).rejects.toMatchObject({
        status: 403,
        code: 'removal_refused',
        message: expect.stringMatching(/clock is wrong/) as unknown,
      });
      // A notice that does not even claim the wait is refused by the rule (as by every till).
      await expect(
        phone.postRemoval(
          fromPhone({ waitFrom, at: new Date(Date.parse(waitFrom) + 1000).toISOString() }),
        ),
      ).rejects.toMatchObject({ status: 403, code: 'removal_refused' });
      // A day after it could see it: removed.
      rig.clock.now = seenAt + DAY;
      expect(
        (
          await phone.postRemoval(
            fromPhone({ waitFrom, at: new Date(rig.clock.now).toISOString() }),
          )
        ).duplicate,
      ).toBe(false);
      await expect(pc.heads()).rejects.toMatchObject({ status: 423, code: 'device_removed' });
      await pullAll(phone);
      expect(phone.removalRequests).toEqual([]);
    });

    it('a PC offline all along (never saw the banner) is removable only after a week', async () => {
      const rig = syncRig();
      const phone = await rig.client('dev-2', KEY);
      const waitFrom = stampOf(await requested(rig, phone, pcAsTarget, 'lost'));
      rig.clock.now = Date.parse(waitFrom) + DAY;
      const at = () => new Date(rig.clock.now).toISOString();
      await expect(
        phone.postRemoval(fromPhone({ waitFrom, at: at(), reason: 'lost' })),
      ).rejects.toMatchObject({ status: 409, code: 'removal_refused' });
      rig.clock.now = Date.parse(waitFrom) + 7 * DAY;
      expect(
        (await phone.postRemoval(fromPhone({ waitFrom, at: at(), reason: 'lost' }))).duplicate,
      ).toBe(false);
    });

    it('cancel; a new request gets a fresh stamp and the old one is refused; backdating too', async () => {
      const rig = syncRig();
      const pc = await rig.client('dev-1', KEY);
      const phone = await rig.client('dev-2', KEY);
      const old = stampOf(await requested(rig, phone, pcAsTarget, 'lost'));
      await pullAll(pc);
      expect(await pc.cancelRemovalRequest('dev-1')).toBe('cancelled');
      expect(await pc.cancelRemovalRequest('dev-1')).toBe('none');
      await pullAll(pc);
      expect(pc.removalRequests).toEqual([]);
      rig.clock.now += 1000;
      const fresh = stampOf(await requested(rig, phone, pcAsTarget, 'lost'));
      expect(fresh).not.toBe(old);
      rig.clock.now = (await see(pc, rig)) + DAY;
      const at = new Date(rig.clock.now).toISOString();
      // The cancelled request's stamp, and one backdated two days: not this relay's stamp (the
      // second is also before the request itself: refused by the rule, 403).
      for (const waitFrom of [old, new Date(rig.clock.now - 2 * DAY).toISOString()]) {
        await expect(
          phone.postRemoval(fromPhone({ waitFrom, at, reason: 'lost' })),
        ).rejects.toMatchObject({ code: 'removal_refused' });
      }
      expect((await pc.heads()).epoch).toBeTruthy();
      expect(
        (await phone.postRemoval(fromPhone({ waitFrom: fresh, at, reason: 'lost' }))).duplicate,
      ).toBe(false);
    });

    it('takes only a request signed by the asking device, and a notice must carry that very one (hardening)', async () => {
      const rig = syncRig();
      const pc = await rig.client('dev-1', KEY);
      const phone = await rig.client('dev-2', KEY);
      const body = {
        v: 1 as const,
        kind: 'request' as const,
        licenceId: TENANT,
        ...pcAsTarget,
        reason: 'lost' as const,
        by: 'dev-2',
        at: new Date(rig.clock.now).toISOString(),
      };
      // Signed by another key, said to be by another device, dated by a wrong clock: refused.
      for (const [bad, status] of [
        [signRemovalRequest(body, device3.secretKeyHex), 400],
        [signRemovalRequest({ ...body, by: 'dev-1' }, device.secretKeyHex), 403],
        [
          signRemovalRequest(
            { ...body, at: new Date(rig.clock.now - 10 * 60_000).toISOString() },
            device2.secretKeyHex,
          ),
          403,
        ],
      ] as const) {
        await expect(phone.requestRemoval(bad)).rejects.toMatchObject({ status });
      }
      // The relay serves the request it took, as signed.
      const r = await requested(rig, phone, pcAsTarget, 'lost');
      expect(r.state === 'requested' && r.request).toEqual(signedRequests.get('dev-2|dev-1'));
      const waitFrom = stampOf(r);
      rig.clock.now = (await see(pc, rig)) + DAY;
      const at = new Date(rig.clock.now).toISOString();
      // Another request by the phone, signed later (valid, but not the one this relay holds).
      const other = signRemovalRequest(
        { ...body, at: new Date(Date.parse(waitFrom) + 1000).toISOString() },
        device2.secretKeyHex,
      );
      await expect(
        phone.postRemoval(fromPhone({ waitFrom, at, reason: 'lost', request: other })),
      ).rejects.toMatchObject({ status: 409, code: 'removal_refused' });
      expect((await phone.postRemoval(fromPhone({ waitFrom, at, reason: 'lost' }))).duplicate).toBe(
        false,
      );
    });

    it('another device cannot finish a request it did not make', async () => {
      const rig = syncRig();
      const three = syncLicence3();
      const pc = await rig.client('dev-1', KEY, three);
      const phone = await rig.client('dev-2', KEY, three);
      const tablet = await rig.client('dev-3', KEY, three);
      const waitFrom = stampOf(await requested(rig, phone, pcAsTarget, 'lost'));
      rig.clock.now = (await see(pc, rig)) + DAY;
      const byTablet = signedBy(device3.secretKeyHex, {
        ...pcAsTarget,
        by: 'dev-3',
        reason: 'lost',
        waitFrom,
        at: new Date(rig.clock.now).toISOString(),
      });
      await expect(tablet.postRemoval(byTablet)).rejects.toMatchObject({
        code: 'removal_refused',
      });
      // Not with the phone's own signed request either: it is not the tablet's.
      const withPhones = signedBy(device3.secretKeyHex, {
        ...pcAsTarget,
        by: 'dev-3',
        reason: 'lost',
        waitFrom,
        at: new Date(rig.clock.now).toISOString(),
        request: signedRequests.get('dev-2|dev-1')!,
      });
      await expect(tablet.postRemoval(withPhones)).rejects.toMatchObject({
        status: 403,
        code: 'removal_refused',
      });
    });

    it('a matured request lets the newer device ask the older one to send everything first', async () => {
      const rig = syncRig();
      const pc = await rig.client('dev-1', KEY);
      const phone = await rig.client('dev-2', KEY);
      const waitFrom = stampOf(await requested(rig, phone, pcAsTarget, 'replaced'));
      await see(pc, rig);
      const askAt = (now: number) =>
        askOf(
          now,
          { deviceId: 'dev-1', pubKey: device.publicKeyHex, by: 'dev-2' },
          device2.secretKeyHex,
        );
      const withStamp = (now: number) =>
        signRemovalAsk(
          {
            ...stripSig(askAt(now)),
            reason: 'replaced',
            waitFrom,
            request: signedRequests.get('dev-2|dev-1')!,
          },
          device2.secretKeyHex,
        );
      // Too early (signed as if a day had passed, but the relay's clock says no).
      rig.clock.now = Date.parse(waitFrom) + 3600_000;
      // The ask itself is well formed and claims the wait (dated a day after the stamp); only the
      // relay's own record of the request says it has not matured.
      const fake = signRemovalAsk(
        {
          ...stripSig(askAt(Date.parse(waitFrom) + DAY)),
          reason: 'replaced',
          waitFrom,
          request: signedRequests.get('dev-2|dev-1')!,
        },
        device2.secretKeyHex,
      );
      await expect(phone.askToSend(fake)).rejects.toMatchObject({
        status: 409,
        code: 'removal_refused',
      });
      rig.clock.now = Date.parse(waitFrom) + DAY;
      const ask = withStamp(rig.clock.now);
      expect(await phone.askToSend(ask)).toMatchObject({ state: 'waiting' });
      // The PC gets the signed ask on its next pull, and it verifies (sync first, ADR-026).
      await pullAll(pc);
      expect(pc.removalRequested).toEqual(ask);
      expect(
        verifyRemovalAsk(pc.removalRequested, JSON.parse(syncLicence()), rig.clock.now).ok,
      ).toBe(true);
      // The relay is strict on the ask's time (no skew allowance there).
      const lapsed = signRemovalAsk(
        {
          ...stripSig(askAt(rig.clock.now - 20 * 60_000)),
          reason: 'replaced',
          waitFrom,
          request: signedRequests.get('dev-2|dev-1')!,
          until: new Date(rig.clock.now - 1).toISOString(),
        },
        device2.secretKeyHex,
      );
      await expect(phone.askToSend(lapsed)).rejects.toMatchObject({ status: 403 });
    });

    it('Cancel also stops an ask already sent: the PC is never served it again (M1)', async () => {
      const rig = syncRig();
      const pc = await rig.client('dev-1', KEY);
      const phone = await rig.client('dev-2', KEY);
      const waitFrom = stampOf(await requested(rig, phone, pcAsTarget, 'replaced'));
      rig.clock.now = (await see(pc, rig)) + DAY;
      const ask = signRemovalAsk(
        {
          ...stripSig(
            askOf(
              rig.clock.now,
              { deviceId: 'dev-1', pubKey: device.publicKeyHex, by: 'dev-2' },
              device2.secretKeyHex,
            ),
          ),
          reason: 'replaced',
          waitFrom,
          request: signedRequests.get('dev-2|dev-1')!,
        },
        device2.secretKeyHex,
      );
      expect(await phone.askToSend(ask)).toMatchObject({ state: 'waiting' });
      await pullAll(pc);
      expect(pc.removalRequested).toEqual(ask);
      expect(await pc.cancelRemovalRequest('dev-1')).toBe('cancelled');
      // The PC's last check before it would retire says the ask is gone.
      expect(await pc.removalStatus('dev-1')).toEqual({ state: 'none' });
      await pullAll(pc);
      expect(pc.removalRequested).toBeNull();
      expect(pc.removalRequests).toEqual([]);
      const storage = rig.ns.states.get([...rig.ns.states.keys()][0]!)!.storage;
      expect([...(await storage.list({ prefix: 'Y:' })).keys()]).toEqual([]);
      // Already removed: Cancel says it is too late.
      await pc.postRemoval(
        signedBy(device.secretKeyHex, { at: new Date(rig.clock.now).toISOString() }),
      );
      expect(await pc.cancelRemovalRequest('dev-2')).toBe('removed');
      // The vendor added the phone back under a new key: that old removal is not "already
      // removed" for it; there is simply nothing to cancel.
      const rekeyed = syncLicence({
        revision: 2,
        devices: (JSON.parse(syncLicence()) as LicenceBody).devices.map((d) =>
          d.deviceId === 'dev-2' ? { ...d, pubKey: 'e'.repeat(64) } : d,
        ),
      });
      const pcNow = await rig.client('dev-1', KEY, rekeyed);
      expect(await pcNow.cancelRemovalRequest('dev-2')).toBe('none');
    });

    it('a sent ask stops being served when its request goes another way (its requester removed)', async () => {
      const rig = syncRig();
      const pc = await rig.client('dev-1', KEY);
      const phone = await rig.client('dev-2', KEY);
      const waitFrom = stampOf(await requested(rig, phone, pcAsTarget, 'broken'));
      rig.clock.now = (await see(pc, rig)) + DAY;
      const ask = signRemovalAsk(
        {
          ...stripSig(
            askOf(
              rig.clock.now,
              { deviceId: 'dev-1', pubKey: device.publicKeyHex, by: 'dev-2' },
              device2.secretKeyHex,
            ),
          ),
          waitFrom,
          request: signedRequests.get('dev-2|dev-1')!,
        },
        device2.secretKeyHex,
      );
      await phone.askToSend(ask);
      // The owner removes the (stolen) phone from the PC: its request goes, and so does its ask.
      await pc.postRemoval(
        signedBy(device.secretKeyHex, { at: new Date(rig.clock.now).toISOString() }),
      );
      await pullAll(pc);
      expect(pc.removalRequested).toBeNull();
      expect(await pc.removalStatus('dev-1')).toEqual({ state: 'none' });
    });

    it('a request past 30 days cannot be finished, even before any listing drops it', async () => {
      const rig = syncRig();
      const pc = await rig.client('dev-1', KEY);
      const phone = await rig.client('dev-2', KEY);
      const waitFrom = stampOf(await requested(rig, phone, pcAsTarget, 'lost'));
      await see(pc, rig);
      rig.clock.now = Date.parse(waitFrom) + 30 * DAY;
      await expect(
        phone.postRemoval(
          fromPhone({ waitFrom, at: new Date(rig.clock.now).toISOString(), reason: 'lost' }),
        ),
      ).rejects.toMatchObject({ status: 409, code: 'removal_refused' });
    });

    it('one pull late does not mature a request at once: a full day after it could see it (M2)', async () => {
      const rig = syncRig();
      const pc = await rig.client('dev-1', KEY);
      const phone = await rig.client('dev-2', KEY);
      const waitFrom = stampOf(await requested(rig, phone, pcAsTarget, 'lost'));
      const at = () => new Date(rig.clock.now).toISOString();
      // The PC was offline; it comes back on day 3. A pull alone (its reply may be lost) does not
      // count as seen; its next call does.
      rig.clock.now = Date.parse(waitFrom) + 3 * DAY;
      await pullAll(pc);
      await pullAll(phone);
      expect(phone.removalRequests[0]?.seen).toBe(false);
      // A call whose body does not match its proof does not count either (refused before it).
      const forged = await rig.send(
        await rig.req({
          method: 'POST',
          path: '/v1/sync/pairing',
          deviceId: 'dev-1',
          body: new TextEncoder().encode(JSON.stringify({ hash: 'a'.repeat(64) })),
          bindTo: { body: new TextEncoder().encode('{}') },
        }),
      );
      expect(forged.status).toBe(401);
      await pullAll(phone);
      expect(phone.removalRequests[0]?.seen).toBe(false);
      const seenAt = await see(pc, rig);
      await pullAll(phone);
      expect(phone.removalRequests[0]).toMatchObject({ seen: true, until: seenAt + DAY });
      rig.clock.now = seenAt + 1000;
      await expect(
        phone.postRemoval(fromPhone({ waitFrom, at: at(), reason: 'lost' })),
      ).rejects.toMatchObject({ status: 409, code: 'removal_refused' });
      rig.clock.now = seenAt + DAY - 1;
      await expect(
        phone.postRemoval(fromPhone({ waitFrom, at: at(), reason: 'lost' })),
      ).rejects.toMatchObject({ status: 409 });
      rig.clock.now = seenAt + DAY;
      expect(
        (await phone.postRemoval(fromPhone({ waitFrom, at: at(), reason: 'lost' }))).duplicate,
      ).toBe(false);
    });

    it('a removed device or a read-only licence can neither request nor cancel', async () => {
      const rig = syncRig();
      const three = syncLicence3();
      const pc = await rig.client('dev-1', KEY, three);
      const tablet = await rig.client('dev-3', KEY, three);
      await pc.postRemoval(
        signedBy(device.secretKeyHex, { deviceId: 'dev-3', pubKey: device3.publicKeyHex }),
      );
      await expect(requested(rig, tablet, pcAsTarget, 'lost')).rejects.toMatchObject({
        status: 423,
      });
      await expect(tablet.cancelRemovalRequest('dev-1')).rejects.toMatchObject({ status: 423 });
      const lapsed = syncLicence({ type: 'subscription', validUntil: '2026-09-01' });
      const phoneRO = await rig.client('dev-2', KEY, lapsed);
      await expect(requested(rig, phoneRO, pcAsTarget, 'lost')).rejects.toMatchObject({
        status: 401,
      });
      await expect(phoneRO.cancelRemovalRequest('dev-1')).rejects.toMatchObject({ status: 401 });
    });

    it('a tie in activation time goes by list order at the relay too', async () => {
      const rig = syncRig();
      const tied = syncLicence({
        devices: (JSON.parse(syncLicence()) as LicenceBody).devices.map((d) => ({
          ...d,
          activatedAt: '2026-12-01T08:00:00Z',
        })),
      });
      const pc = await rig.client('dev-1', KEY, tied);
      const phone = await rig.client('dev-2', KEY, tied);
      // The phone (listed second) cannot remove the PC at once; it can only request.
      await expect(phone.postRemoval(fromPhone({ reason: 'lost' }))).rejects.toMatchObject({
        status: 403,
        code: 'removal_refused',
      });
      expect(await requested(rig, phone, pcAsTarget, 'lost')).toMatchObject({ state: 'requested' });
      // The PC (listed first) is told no wait is needed for the phone.
      await expect(
        requested(rig, pc, { deviceId: 'dev-2', pubKey: device2.publicKeyHex }, 'lost'),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('stale requests go: the requester removed, lapsed after 30 days, the target key changed', async () => {
      const rig = syncRig();
      const three = syncLicence3();
      const pc = await rig.client('dev-1', KEY, three);
      const tablet = await rig.client('dev-3', KEY, three);
      // The tablet asks to remove the phone; the PC then removes the tablet: its request goes.
      await requested(rig, tablet, { deviceId: 'dev-2', pubKey: device2.publicKeyHex }, 'lost');
      await pullAll(pc);
      expect(pc.removalRequests.map((r) => r.by)).toEqual(['dev-3']);
      await pc.postRemoval(
        signedBy(device.secretKeyHex, { deviceId: 'dev-3', pubKey: device3.publicKeyHex }),
      );
      // Gone with the removal itself (not only hidden at the next listing).
      const storage = rig.ns.states.get([...rig.ns.states.keys()][0]!)!.storage;
      expect([...(await storage.list({ prefix: 'W:' })).keys()]).toEqual([]);
      await pullAll(pc);
      expect(pc.removalRequests).toEqual([]);
      // A request lapses 30 days after it was made.
      const phone = await rig.client('dev-2', KEY, three);
      await requested(rig, phone, pcAsTarget, 'lost');
      await pullAll(pc);
      expect(pc.removalRequests).toHaveLength(1);
      rig.clock.now += 30 * 24 * 3600_000;
      await pullAll(pc);
      expect(pc.removalRequests).toEqual([]);
      // A request for a key the licence no longer lists (the vendor replaced the PC's key).
      await requested(rig, phone, pcAsTarget, 'lost');
      const newKey = syncLicence3({
        devices: (JSON.parse(three) as LicenceBody).devices.map((d) =>
          d.deviceId === 'dev-1' ? { ...d, pubKey: 'e'.repeat(64) } : d,
        ),
        revision: 2,
      });
      const phoneNew = await rig.client('dev-2', KEY, newKey);
      await pullAll(phoneNew);
      expect(phoneNew.removalRequests).toEqual([]);
    });
  });
});
