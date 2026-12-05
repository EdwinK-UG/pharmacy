/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  PENDING_REMOVALS_PAGE,
  PENDING_REMOVALS_PATH,
  REMOVAL_QUEUE_MS,
  TEST_LICENCE_ID,
  TEST_PUBLIC_KEY_HEX,
  VENDOR_HEADER,
  fetchPendingRemovals,
  generateKeyPair,
  issuePendingRemoval,
  keyIdOf,
  removalCode,
  removeDevice,
  signLicence,
  signRemovalNotice,
  signVendorRequest,
  verifyLicence,
  type Licence,
  type RemovalNoticeBody,
} from '@dawa/licensing';
import { testSecretKeyHex } from '@dawa/licensing/test-issuer';
import { asOpRelay, deriveSyncKeys, newSyncKey } from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import type { KvLike } from '../env.js';
import { device, licenceBody, vendor } from '../test-helpers.js';
import { QUEUE_KV_PREFIX, VENDOR_FORWARD_HEADER } from './tenant.js';
import {
  TENANT,
  device2,
  installWebSocketPair,
  syncLicence,
  syncRig,
  type SyncRig,
} from './test-sync.js';

/**
 * Part (b) of owner removal (ADR-026): the relay queues the verified removal notices whose seat
 * is not freed yet; the vendor's CLI reads the queue with a vendor-signed request, checks every
 * entry itself and re-signs the licence without the device. Made-up pharmacy and devices.
 */
const KEY = newSyncKey();
beforeAll(() => installWebSocketPair());

/** KV with prefix listing and expiry, on the rig's clock. */
function memoryKv(clock: {
  now: number;
}): KvLike & { map: Map<string, { v: string; exp: number }>; failPuts: number } {
  const map = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => {
    const e = map.get(k);
    if (e && e.exp <= clock.now) map.delete(k);
    return map.get(k);
  };
  const kv = {
    map,
    /** The next this many writes fail (a KV outage). */
    failPuts: 0,
    get: (k: string) => Promise.resolve(live(k)?.v ?? null),
    put: (k: string, v: string, o?: { expirationTtl?: number }) => {
      if (kv.failPuts > 0) {
        kv.failPuts -= 1;
        return Promise.reject(new Error('KV is down'));
      }
      map.set(k, { v, exp: o?.expirationTtl ? clock.now + o.expirationTtl * 1000 : Infinity });
      return Promise.resolve();
    },
    delete: (k: string) => {
      map.delete(k);
      return Promise.resolve();
    },
    /** Sorted keys; the cursor is the position to go on from. */
    list: ({ prefix, cursor, limit }: { prefix: string; cursor?: string; limit?: number }) => {
      const all = [...map.keys()].filter((k) => k.startsWith(prefix) && live(k)).sort();
      const from = cursor ? Number(cursor) : 0;
      const keys = all.slice(from, from + (limit ?? 1000)).map((name) => ({ name }));
      const end = from + keys.length;
      return Promise.resolve(
        end < all.length
          ? { keys, list_complete: false, cursor: String(end) }
          : { keys, list_complete: true },
      );
    },
  };
  return kv;
}

function queueRig(): SyncRig & { kv: ReturnType<typeof memoryKv> } {
  const clockRef = { now: 0 };
  const kv = memoryKv(clockRef);
  const rig = syncRig({ USAGE: kv });
  // The KV reads the rig's own clock.
  Object.defineProperty(clockRef, 'now', { get: () => rig.clock.now });
  return Object.assign(rig, { kv });
}

const noticeBody = (over: Partial<RemovalNoticeBody> = {}): RemovalNoticeBody => ({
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

/** The phone pushes 3 ops; the PC removes it (lost) at that head. */
async function removePhone(rig: SyncRig) {
  const phone = await rig.client('dev-2', KEY);
  const ops = await chain('dev-2', 1, 3, undefined, TENANT);
  await asOpRelay(phone).push('dev-2', ops);
  const pc = await rig.client('dev-1', KEY);
  const notice = signRemovalNotice(
    noticeBody({ lastSeq: 3, lastHash: ops[2]!.hash }),
    device.secretKeyHex,
  );
  await pc.postRemoval(notice);
  return { notice, ops };
}

/** The pharmacies in the queue index (the same KV also holds revision marks). */
const queued = (rig: { kv: { map: Map<string, unknown> } }) =>
  [...rig.kv.map.keys()].filter((k) => k.startsWith(QUEUE_KV_PREFIX));

/** Sends through the Worker with the length a real client sends on the wire. */
const viaRig = (rig: SyncRig) => async (r: Request) => {
  const body = r.body ? new Uint8Array(await r.arrayBuffer()) : null;
  const headers = new Headers(r.headers);
  if (body) headers.set('content-length', String(body.length));
  const init: RequestInit = { method: r.method, headers };
  if (body) init.body = body as Uint8Array<ArrayBuffer>;
  return rig.send(new Request(r.url, init));
};

describe("the vendor's queue of removals (ADR-026, part b)", () => {
  it('lists a verified removal with its code, and freeing it clears the queue', async () => {
    const rig = queueRig();
    const { notice, ops } = await removePhone(rig);
    expect(queued(rig)).toEqual([`${QUEUE_KV_PREFIX}tenant:${TENANT}`]);

    const nowMs = rig.clock.now;
    const { removals, skipped } = await fetchPendingRemovals({
      relay: 'https://reader.test',
      secretKeyHex: vendor.secretKeyHex,
      nowMs,
      fetch: viaRig(rig),
    });
    expect(skipped).toEqual([]);
    expect(removals).toHaveLength(1);
    const r = removals[0]!;
    expect(r).toMatchObject({
      code: removalCode(notice),
      licenceId: TENANT,
      deviceId: 'dev-2',
      reason: 'lost',
      by: 'dev-1',
      removedAt: nowMs,
    });

    const next = await issuePendingRemoval({
      relay: 'https://reader.test',
      secretKeyHex: vendor.secretKeyHex,
      removal: r,
      own: JSON.parse(syncLicence()) as Licence,
      nowMs,
      fetch: viaRig(rig),
    });
    // The seat is free, and the revision carries the owner's bound.
    expect(next.devices.map((d) => d.deviceId)).toEqual(['dev-1']);
    expect(next.revision).toBe(2);
    expect(next.removed).toEqual([
      expect.objectContaining({
        deviceId: 'dev-2',
        pubKey: device2.publicKeyHex,
        lastSeq: 3,
        lastHash: ops[2]!.hash,
      }),
    ]);
    // The queue entry cleared at once: nothing waits, and the index is gone.
    expect(queued(rig)).toEqual([]);
    const again = await fetchPendingRemovals({
      relay: 'https://reader.test',
      secretKeyHex: vendor.secretKeyHex,
      nowMs,
      fetch: viaRig(rig),
    });
    expect(again.removals).toEqual([]);

    // The PC, still on revision 1, is told its copy is old; with revision 2 installed it syncs.
    const old = await rig.send(await rig.req({ path: '/v1/sync/heads' }));
    expect(old.status).toBe(401);
    const fresh = await rig.send(
      await rig.req({ path: '/v1/sync/heads', licence: JSON.stringify(next) }),
    );
    expect(fresh.status).toBe(200);
  });

  it('clears when a till installs the vendor’s revision (posted by the till, not the CLI)', async () => {
    const rig = queueRig();
    const { notice } = await removePhone(rig);
    const current = JSON.parse(syncLicence()) as Licence;
    // The vendor signed it offline from its own file; the PC installs it and syncs with it.
    const next = removeDevice(current, 'dev-2', vendor.secretKeyHex, rig.clock.now, {
      lastSeq: notice.lastSeq,
      lastHash: notice.lastHash,
    });
    const res = await rig.send(
      await rig.req({ path: '/v1/sync/heads', licence: JSON.stringify(next) }),
    );
    expect(res.status).toBe(200);
    expect(queued(rig)).toEqual([]);
  });

  it('keeps a removal 30 days, then it leaves the queue (the block stays)', async () => {
    const rig = queueRig();
    await removePhone(rig);
    const list = () =>
      fetchPendingRemovals({
        relay: 'https://reader.test',
        secretKeyHex: vendor.secretKeyHex,
        nowMs: rig.clock.now,
        fetch: viaRig(rig),
      });
    rig.clock.now += REMOVAL_QUEUE_MS - 60_000;
    expect((await list()).removals).toHaveLength(1);
    rig.clock.now += 120_000;
    expect((await list()).removals).toEqual([]);
    // The device is still refused everything.
    const phone = await rig.send(await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2' }));
    expect(phone.status).toBe(423);
  });

  it('answers only a request signed by the vendor key, never the test key or a stale one', async () => {
    const rig = queueRig();
    await removePhone(rig);
    const ask = (header: string | null, extra: Record<string, string> = {}) => {
      const headers: Record<string, string> = { ...extra };
      if (header !== null) headers[VENDOR_HEADER] = header;
      return rig.send(
        new Request(`https://reader.test${PENDING_REMOVALS_PATH}`, { method: 'GET', headers }),
      );
    };
    const sign = (
      secretKeyHex: string,
      nowMs = rig.clock.now,
      pathAndQuery = PENDING_REMOVALS_PATH,
    ) =>
      signVendorRequest({ method: 'GET', host: 'reader.test', pathAndQuery, secretKeyHex, nowMs });
    expect((await ask(sign(vendor.secretKeyHex))).status).toBe(200);
    // No header, or a header saying the Worker checked it: refused.
    expect((await ask(null)).status).toBe(401);
    expect((await ask(null, { [VENDOR_FORWARD_HEADER]: 'checked' })).status).toBe(401);
    // Another key, the public test key, a stale time, another path.
    expect((await ask(sign(generateKeyPair().secretKeyHex))).status).toBe(401);
    expect((await ask(sign(testSecretKeyHex()))).status).toBe(401);
    expect((await ask(sign(vendor.secretKeyHex, rig.clock.now - 3 * 60_000))).status).toBe(401);
    expect((await ask(sign(vendor.secretKeyHex, rig.clock.now, '/v1/sync/heads'))).status).toBe(
      401,
    );
    // A header made for another relay (staging and production): refused.
    const forStaging = signVendorRequest({
      method: 'GET',
      host: 'reader-staging.example',
      pathAndQuery: PENDING_REMOVALS_PATH,
      secretKeyHex: vendor.secretKeyHex,
      nowMs: rig.clock.now,
    });
    expect((await ask(forStaging)).status).toBe(401);
    // Even on a staging Worker that trusts the test key.
    const staging = syncRig({
      LICENCE_PUBLIC_KEYS: `${vendor.publicKeyHex},${TEST_PUBLIC_KEY_HEX}`,
      ALLOW_TEST_LICENCE: 'true',
      USAGE: memoryKv({ now: 0 }),
    });
    const t = await staging.send(
      new Request(`https://reader.test${PENDING_REMOVALS_PATH}`, {
        headers: { [VENDOR_HEADER]: sign(testSecretKeyHex(), staging.clock.now) },
      }),
    );
    expect(t.status).toBe(401);
  });

  it('a client cannot reach the queue through a sync request, whatever it claims', async () => {
    const rig = queueRig();
    await removePhone(rig);
    // A till's signed request to the vendor op is not a sync operation.
    const r = await rig.send(
      await rig.req({ path: PENDING_REMOVALS_PATH.replace('/removals', '/removals?x=1') }),
    );
    expect(r.status).toBe(401);
  });

  it('never queues the public test licence (its devices re-sign it themselves)', async () => {
    const kv = memoryKv({ now: 0 });
    const rig = syncRig({
      LICENCE_PUBLIC_KEYS: TEST_PUBLIC_KEY_HEX,
      ALLOW_TEST_LICENCE: 'true',
      USAGE: kv,
    });
    const body = licenceBody();
    const testLicence = JSON.stringify(
      signLicence(
        {
          ...body,
          licenceId: TEST_LICENCE_ID,
          kid: keyIdOf(TEST_PUBLIC_KEY_HEX),
          features: ['pos', 'cloud-sync'],
          devices: [
            ...body.devices,
            {
              deviceId: 'dev-2',
              pubKey: device2.publicKeyHex,
              fingerprintHash: 'b'.repeat(64),
              activatedAt: '2026-12-01T08:00:00Z',
            },
          ],
        },
        testSecretKeyHex(),
      ),
    );
    expect(verifyLicence(testLicence, [TEST_PUBLIC_KEY_HEX], { allowTestLicence: true }).ok).toBe(
      true,
    );
    const pc = await rig.client('dev-1', KEY, testLicence);
    const notice = signRemovalNotice(
      noticeBody({ licenceId: TEST_LICENCE_ID }),
      device.secretKeyHex,
    );
    await pc.postRemoval(notice);
    // Removed at the relay, but nothing in the vendor's queue.
    const kid = (await deriveSyncKeys(KEY, TEST_LICENCE_ID)).kid;
    const phone = await rig.send(
      await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2', licence: testLicence, kid }),
    );
    expect(phone.status).toBe(423);
    expect([...kv.map.keys()].filter((k) => k.startsWith(QUEUE_KV_PREFIX))).toEqual([]);
  });

  it('a lost index write is repaired by the retry (#123 review S1)', async () => {
    const rig = queueRig();
    const pc = await rig.client('dev-1', KEY);
    const notice = signRemovalNotice(noticeBody(), device.secretKeyHex);
    // The licence's revision mark is written on the first request; then KV fails once.
    await pc.heads();
    rig.kv.failPuts = 1;
    // The notice is stored, but the index write failed: the app is told to try again.
    await expect(pc.postRemoval(notice)).rejects.toMatchObject({ status: 500 });
    expect(queued(rig)).toEqual([]);
    expect(await pc.postRemoval(notice)).toMatchObject({ duplicate: true });
    expect(queued(rig)).toEqual([`${QUEUE_KV_PREFIX}tenant:${TENANT}`]);
    const { removals } = await fetchPendingRemovals({
      relay: 'https://reader.test',
      secretKeyHex: vendor.secretKeyHex,
      nowMs: rig.clock.now,
      fetch: viaRig(rig),
    });
    expect(removals.map((r) => r.code)).toEqual([removalCode(notice)]);
  });

  it('takes a new notice only from a clock that is about right (#123 review S4)', async () => {
    const rig = queueRig();
    const pc = await rig.client('dev-1', KEY);
    const dated = (at: string) =>
      pc.postRemoval(signRemovalNotice(noticeBody({ at }), device.secretKeyHex));
    const off = (ms: number) => new Date(rig.clock.now + ms).toISOString();
    // Dated far ahead (it would never be superseded), or too far either way: refused, nothing held.
    for (const at of ['2099-01-01T00:00:00.000Z', off(6 * 60_000), off(-6 * 60_000)]) {
      await expect(dated(at)).rejects.toMatchObject({
        status: 403,
        code: 'removal_refused',
        message: expect.stringMatching(/clock is wrong.*date and time/) as unknown,
      });
    }
    expect(queued(rig)).toEqual([]);
    expect(
      (await rig.send(await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2' }))).status,
    ).toBe(200);
    // A few minutes off is taken; the same notice sent again later (a lost reply) still answers.
    const n = signRemovalNotice(noticeBody({ at: off(4 * 60_000) }), device.secretKeyHex);
    expect(await pc.postRemoval(n)).toMatchObject({ duplicate: false });
    rig.clock.now += 60 * 60_000;
    expect(await pc.postRemoval(n)).toMatchObject({ duplicate: true });
  });

  it('a device added back within a day stays removed (fails closed)', async () => {
    const rig = queueRig();
    await removePhone(rig);
    rig.clock.now += 20 * 60 * 60_000;
    const base = JSON.parse(syncLicence()) as Licence;
    const readded = syncLicence({
      revision: 2,
      devices: base.devices.map((d) =>
        d.deviceId === 'dev-2' ? { ...d, activatedAt: new Date(rig.clock.now).toISOString() } : d,
      ),
    });
    await viaRig(rig)(
      new Request('https://reader.test/v1/sync/revision', { method: 'POST', body: readded }),
    );
    const phone = await rig.send(
      await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2', licence: readded }),
    );
    expect(phone.status).toBe(423);
    expect(queued(rig)).toEqual([`${QUEUE_KV_PREFIX}tenant:${TENANT}`]);
  });

  it('a device the vendor added back with the same key is no longer removed (#123 review S2)', async () => {
    const rig = queueRig();
    await removePhone(rig);
    rig.clock.now += 3 * 86_400_000;
    const base = JSON.parse(syncLicence()) as Licence;
    const readded = syncLicence({
      revision: 2,
      devices: base.devices.map((d) =>
        d.deviceId === 'dev-2' ? { ...d, activatedAt: new Date(rig.clock.now).toISOString() } : d,
      ),
    });
    const posted = await viaRig(rig)(
      new Request('https://reader.test/v1/sync/revision', { method: 'POST', body: readded }),
    );
    expect(posted.status).toBe(200);
    // The old notice is gone: not queued, not served, and the device is taken again.
    expect(queued(rig)).toEqual([]);
    const phone = await rig.send(
      await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2', licence: readded }),
    );
    expect(phone.status).toBe(200);
    const pull = await rig.send(await rig.req({ path: '/v1/sync/pull?after=0', licence: readded }));
    expect(((await pull.json()) as { removals?: unknown[] }).removals).toBeUndefined();
  });

  it('answers in pages, and the vendor reads them all (#123 review N2)', async () => {
    const rig = queueRig();
    const codes: string[] = [];
    for (let i = 0; i < PENDING_REMOVALS_PAGE + 2; i += 1) {
      const id = `lic_PAGETEST${String(i).padStart(4, '0')}`;
      const licence = syncLicence({ licenceId: id });
      const pc = await rig.client('dev-1', KEY, licence);
      const notice = signRemovalNotice(noticeBody({ licenceId: id }), device.secretKeyHex);
      await pc.postRemoval(notice);
      codes.push(removalCode(notice));
    }
    const first = await rig.send(
      new Request(`https://reader.test${PENDING_REMOVALS_PATH}`, {
        headers: {
          [VENDOR_HEADER]: signVendorRequest({
            method: 'GET',
            host: 'reader.test',
            pathAndQuery: PENDING_REMOVALS_PATH,
            secretKeyHex: vendor.secretKeyHex,
            nowMs: rig.clock.now,
          }),
        },
      }),
    );
    const page = (await first.json()) as { tenants: unknown[]; next?: string };
    expect(page.tenants).toHaveLength(PENDING_REMOVALS_PAGE);
    expect(page.next).toBeDefined();
    const { removals } = await fetchPendingRemovals({
      relay: 'https://reader.test',
      secretKeyHex: vendor.secretKeyHex,
      nowMs: rig.clock.now,
      fetch: viaRig(rig),
    });
    expect(removals.map((r) => r.code).sort()).toEqual([...codes].sort());
  });
});
