/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  createDeviceProof,
  generateDeviceKeyPair,
  keyIdOf,
  type LicenceBody,
  signLicence,
  TEST_PUBLIC_KEY_HEX,
  TEST_LICENCE_ID,
} from '@dawa/licensing';
import { testSecretKeyHex } from '@dawa/licensing/test-issuer';
import {
  SYNC_LICENCE_PURPOSE,
  SYNC_LIMITS,
  fetchLicenceForDevice,
  sha256Hex,
  deriveSyncKeys,
  newSyncKey,
  parseEnvelope,
  sealBatch,
  sealBlob,
  encodeEnvelope,
  type ChainedSyncOp,
  type HeadsResponse,
  type PullResponse,
  type SyncKeys,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { device, licenceBody } from '../test-helpers.js';
import { TenantSyncCore } from './core.js';
import { readQuotas } from './tenant.js';
import {
  TENANT,
  SECRETS,
  installWebSocketPair,
  syncLicence,
  syncRig,
  type SyncRig,
} from './test-sync.js';

const KEY = newSyncKey();
let keys: SyncKeys;
beforeAll(async () => {
  keys = await deriveSyncKeys(KEY, TENANT);
  installWebSocketPair();
});

const signerFor =
  (deviceId: string, at: () => number, tenant = TENANT) =>
  (purpose: string, bind: string) =>
    Promise.resolve(
      createDeviceProof({
        deviceId,
        secretKeyHex: SECRETS[deviceId]!,
        licenceId: tenant,
        purpose,
        nowMs: at(),
        bind,
      }),
    );

/** Batches cut from one continuous chain per device and key (so consecutive ones link). */
const chains = new Map<string, ChainedSyncOp[]>();
async function opsOf(deviceId: string, from: number, count: number, tenant: string) {
  const key = `${tenant}|${deviceId}`;
  let all = chains.get(key) ?? [];
  if (all.length < from + count - 1) {
    const prev = all[all.length - 1]?.hash;
    all = [
      ...all,
      ...(await chain(deviceId, all.length + 1, from + count - 1 - all.length, prev, tenant)),
    ];
    chains.set(key, all);
  }
  return all.slice(from - 1, from - 1 + count);
}

async function batch(rig: SyncRig, deviceId: string, from: number, count: number, k = keys) {
  return sealBatch(
    k,
    deviceId,
    await opsOf(deviceId, from, count, k.tenant),
    signerFor(deviceId, () => rig.clock.now, k.tenant),
  );
}

async function push(rig: SyncRig, body: Uint8Array, deviceId = 'dev-1', extra = {}) {
  return rig.send(
    await rig.req({ method: 'POST', path: '/v1/sync/push', body, deviceId, ...extra }),
  );
}

/** Waits (polling) until `cond` holds; fails the test after `ms`. */
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 2));
  }
}

async function errorOf(res: Response): Promise<{ code: string; message: string; high?: number }> {
  return ((await res.json()) as { error: { code: string; message: string; high?: number } }).error;
}

describe('sync auth', () => {
  it('needs a licence, a proof, a listed device and the feature', async () => {
    const rig = syncRig();
    const body = await batch(rig, 'dev-1', 1, 1);
    expect((await push(rig, body, 'dev-1', { licence: null })).status).toBe(401);
    expect((await push(rig, body, 'dev-1', { noProof: true })).status).toBe(401);
    // A licence the vendor did not sign.
    const forged = JSON.stringify({ ...JSON.parse(syncLicence()), tenant: { legalName: 'X' } });
    expect((await push(rig, body, 'dev-1', { licence: forged })).status).toBe(401);
    // A device the licence does not list (or one removed from it).
    const unlisted = await push(rig, body, 'dev-9', { secret: SECRETS['dev-1'] });
    expect(unlisted.status).toBe(401);
    expect((await errorOf(unlisted)).message).toMatch(/not activated/);
    // Without the cloud-sync feature.
    const noFeature = await push(rig, body, 'dev-1', {
      licence: syncLicence({ features: ['pos'] }),
    });
    expect(noFeature.status).toBe(402);
    expect((await errorOf(noFeature)).code).toBe('not_entitled');
    // Signed by dev-1's key but claiming dev-2.
    expect((await push(rig, body, 'dev-2', { secret: SECRETS['dev-1'] })).status).toBe(401);
    expect((await push(rig, body)).status).toBe(200);
  });

  it('a proof is single-use and bound to this path and body', async () => {
    const rig = syncRig();
    const body = await batch(rig, 'dev-1', 1, 1);
    const r1 = await rig.req({
      method: 'POST',
      path: '/v1/sync/push',
      body,
      nonce: 'ab'.repeat(12),
    });
    const r2 = await rig.req({
      method: 'POST',
      path: '/v1/sync/push',
      body,
      nonce: 'ab'.repeat(12),
    });
    expect((await rig.send(r1)).status).toBe(200);
    const replay = await rig.send(r2);
    expect(replay.status).toBe(401);
    expect((await errorOf(replay)).message).toMatch(/already used/);
    // Signed for another body, or another path.
    const other = await batch(rig, 'dev-1', 2, 1);
    expect((await push(rig, other, 'dev-1', { bindTo: { body } })).status).toBe(401);
    const res = await rig.send(
      await rig.req({ path: '/v1/sync/pull?after=0', bindTo: { path: '/v1/sync/pull?after=5' } }),
    );
    expect(res.status).toBe(401);
    // A stale proof (clock more than two minutes out).
    expect((await push(rig, other, 'dev-1', { at: rig.clock.now - 10 * 60_000 })).status).toBe(401);
  });

  it('refuses an older licence revision once a newer one was seen (a removed device)', async () => {
    const rig = syncRig();
    const v2 = syncLicence({ revision: 2, devices: licenceBody().devices });
    expect((await rig.send(await rig.req({ path: '/v1/sync/heads', licence: v2 }))).status).toBe(
      200,
    );
    // dev-2 was removed in revision 2; its copy of revision 1 no longer works.
    const old = await rig.send(await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2' }));
    expect(old.status).toBe(401);
    expect((await errorOf(old)).message).toMatch(/old copy of the licence/);
  });

  it('accepts the public test licence only on staging', async () => {
    const testLicence = (): string =>
      JSON.stringify(
        signLicence(
          {
            ...licenceBody(),
            licenceId: TEST_LICENCE_ID,
            kid: keyIdOf(TEST_PUBLIC_KEY_HEX),
          },
          testSecretKeyHex(),
        ),
      );
    const prod = syncRig({ LICENCE_PUBLIC_KEYS: TEST_PUBLIC_KEY_HEX });
    const r1 = await prod.send(await prod.req({ path: '/v1/sync/heads', licence: testLicence() }));
    expect(r1.status).toBe(401);
    const staging = syncRig({
      LICENCE_PUBLIC_KEYS: TEST_PUBLIC_KEY_HEX,
      ALLOW_TEST_LICENCE: 'true',
    });
    const r2 = await staging.send(
      await staging.req({ path: '/v1/sync/heads', licence: testLicence() }),
    );
    expect(r2.status).toBe(200);
  });

  it('lets a read-only (lapsed) subscription pull but not push', async () => {
    const rig = syncRig();
    const lapsed = syncLicence({ type: 'subscription', validUntil: '2026-09-01' });
    const pull = await rig.send(await rig.req({ path: '/v1/sync/pull?after=0', licence: lapsed }));
    expect(pull.status).toBe(200);
    const body = await batch(rig, 'dev-1', 1, 1);
    expect((await push(rig, body, 'dev-1', { licence: lapsed })).status).toBe(401);
  });
});

describe('sync push', () => {
  it('checks tenant, device, seq continuity and key, and is idempotent', async () => {
    const rig = syncRig();
    const otherTenant = await deriveSyncKeys(KEY, 'lic_OTHERONE001');
    const wrongTenant = await push(rig, await batch(rig, 'dev-1', 1, 1, otherTenant));
    expect(wrongTenant.status).toBe(403);
    expect((await errorOf(wrongTenant)).code).toBe('wrong_tenant');
    // dev-2 signs the request but the batch says dev-1.
    const wrongDevice = await push(rig, await batch(rig, 'dev-1', 1, 1), 'dev-2');
    expect((await errorOf(wrongDevice)).code).toBe('wrong_device');

    // A first batch that does not start from the genesis hash: refused.
    const forgedFirst = await sealBatch(
      keys,
      'dev-1',
      await chain('dev-1', 1, 1, 'a'.repeat(64), TENANT),
      signerFor('dev-1', () => rig.clock.now),
    );
    expect(await errorOf(await push(rig, forgedFirst))).toMatchObject({ code: 'fork', high: 0 });
    const b13 = await batch(rig, 'dev-1', 1, 3);
    const first = await push(rig, b13);
    expect(await first.json()).toEqual({ cursor: '1', duplicate: false, high: 3 });
    // The same range again (a lost reply, sealed afresh): fine, nothing stored twice.
    expect(await (await push(rig, await batch(rig, 'dev-1', 1, 3))).json()).toEqual({
      cursor: '1',
      duplicate: true,
      high: 3,
    });
    const gap = await push(rig, await batch(rig, 'dev-1', 5, 1));
    expect(gap.status).toBe(409);
    expect(await errorOf(gap)).toMatchObject({ code: 'seq_gap', high: 3 });
    const overlap = await push(rig, await batch(rig, 'dev-1', 3, 2));
    expect(await errorOf(overlap)).toMatchObject({ code: 'seq_overlap', high: 3 });
    // Another sync key on the same pharmacy: a mis-paired till is told, not stored.
    const otherKey = await deriveSyncKeys(newSyncKey(), TENANT);
    const wrongKey = await push(rig, await batch(rig, 'dev-2', 1, 1, otherKey), 'dev-2');
    expect(wrongKey.status).toBe(409);
    expect((await errorOf(wrongKey)).code).toBe('wrong_key');
    // seq 4 from another chain than the one held up to 3: a fork, refused with the mark.
    const forked = await sealBatch(
      keys,
      'dev-1',
      await chain('dev-1', 4, 1, 'e'.repeat(64), TENANT),
      signerFor('dev-1', () => rig.clock.now),
    );
    const fork = await push(rig, forked);
    expect(fork.status).toBe(409);
    expect(await errorOf(fork)).toMatchObject({ code: 'fork', high: 3 });
    // The held range again with other content: a fork, not a duplicate.
    const sameRange = await sealBatch(
      keys,
      'dev-1',
      await chain('dev-1', 1, 3, 'd'.repeat(64), TENANT),
      signerFor('dev-1', () => rig.clock.now),
    );
    expect(await errorOf(await push(rig, sameRange))).toMatchObject({ code: 'fork', high: 3 });
    expect((await push(rig, await batch(rig, 'dev-1', 4, 1))).status).toBe(200);
    const heads = (await (
      await rig.send(await rig.req({ path: '/v1/sync/heads' }))
    ).json()) as HeadsResponse;
    expect(heads).toMatchObject({ head: '2', devices: { 'dev-1': 4 } });
    expect(heads.hashes['dev-1']).toBe((await chain('dev-1', 1, 4, undefined, TENANT))[3]!.hash);
  });

  it('refuses malformed envelopes (the server can check only the framing)', async () => {
    const rig = syncRig();
    expect((await push(rig, new TextEncoder().encode('not an envelope'))).status).toBe(400);
    const good = await batch(rig, 'dev-1', 1, 1);
    const env = parseEnvelope(good)!;
    const badHeader = new TextEncoder().encode(JSON.stringify({ ...env.header, n: 7 }));
    expect((await push(rig, encodeEnvelope(badHeader, env.ciphertext))).status).toBe(400);
    const blob = await sealBlob(keys, 'dev-1', 'snapshot/dev-1', new Uint8Array([1, 2, 3]));
    expect((await push(rig, blob)).status).toBe(400);
  });

  it('enforces size limits before and while reading the body', async () => {
    const rig = syncRig();
    const big = new Uint8Array(SYNC_LIMITS.maxBatchBytes + 10);
    // Declared too large: refused at the front door.
    expect((await push(rig, big)).status).toBe(413);
    // No length declared (chunked): refused while streaming.
    const res = await push(rig, big, 'dev-1', { chunked: true });
    expect(res.status).toBe(413);
    expect((await errorOf(res)).code).toBe('too_large');
    // A lying content-length.
    const small = await batch(rig, 'dev-1', 1, 1);
    const req = await rig.req({ method: 'POST', path: '/v1/sync/push', body: big, chunked: true });
    const lying = new Request(req.url, {
      method: 'POST',
      headers: { ...Object.fromEntries(req.headers), 'content-length': String(small.length) },
      body: big,
    });
    expect((await rig.send(lying)).status).toBe(413);
  });

  it('rate-limits per device and keeps a storage quota', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '3', SYNC_TENANT_MAX_MB: '1' });
    for (let i = 0; i < 3; i++) {
      expect((await rig.send(await rig.req({ path: '/v1/sync/heads' }))).status).toBe(200);
    }
    const limited = await rig.send(await rig.req({ path: '/v1/sync/heads' }));
    expect(limited.status).toBe(429);
    // Another device still gets through; the next minute the first does again.
    expect(
      (await rig.send(await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2' }))).status,
    ).toBe(200);
    rig.clock.now += 60_000;
    // Quota: 1 MB per tenant; a batch near the limit, then another.
    const ops = await chain('dev-1', 1, 400, undefined, TENANT);
    for (const op of ops) op.payload = { blob: 'x'.repeat(1500) };
    const sign = signerFor('dev-1', () => rig.clock.now);
    const b1 = await sealBatch(keys, 'dev-1', ops, sign);
    expect(b1.length).toBeGreaterThan(600_000);
    expect((await push(rig, b1)).status).toBe(200);
    const more = await chain('dev-1', 401, 400, ops[399]!.hash, TENANT);
    for (const op of more) op.payload = { blob: 'x'.repeat(1500) };
    const over = await push(rig, await sealBatch(keys, 'dev-1', more, sign));
    expect(over.status).toBe(413);
    expect((await errorOf(over)).code).toBe('quota_exceeded');
  });
});

describe('sync pull', () => {
  it("pages by cursor, oldest first, skipping the puller's own batches", async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const total = SYNC_LIMITS.pullPageBatches + 6;
    // Fill the store directly (cheap on slow CI runners): the server sees only the framing, so
    // framed envelopes with made-up ciphertext and chain ends are what it would hold. Pushing
    // through the Worker (auth, signatures) is covered by the tests above.
    rig.ns.get(rig.ns.idFromName(`tenant:${TENANT}`));
    const st = rig.ns.states.get(`tenant:${TENANT}`)!.storage;
    const direct = new TenantSyncCore(
      {
        get: (k) => st.get(k),
        put: (k, v) => st.put(k, v),
        delete: async (k) => {
          await st.delete(k);
        },
        list: (o) => st.list(o),
        setAlarm: (t) => st.setAlarm(t),
        getAlarm: () => st.getAlarm(),
      },
      TENANT,
      readQuotas(rig.env),
    );
    const hashOf = (i: number) => i.toString(16).padStart(64, '0');
    for (let i = 1; i <= total; i++) {
      const header = new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          kind: 'ops',
          t: TENANT,
          d: 'dev-1',
          f: i,
          to: i,
          n: 1,
          p: hashOf(i - 1),
          h: hashOf(i),
          dir: 'up',
          kid: keys.kid,
          iv: 'A'.repeat(16),
        }),
      );
      const r = await direct.push(
        'dev-1',
        encodeEnvelope(header, new Uint8Array(32)),
        rig.clock.now,
      );
      expect(r.ok).toBe(true);
    }
    const page = async (after: string, deviceId = 'dev-2') =>
      (await (
        await rig.send(await rig.req({ path: `/v1/sync/pull?after=${after}`, deviceId }))
      ).json()) as PullResponse;
    const p1 = await page('0');
    expect(p1.batches).toHaveLength(SYNC_LIMITS.pullPageBatches);
    expect(p1.batches[0]!.cursor).toBe('1');
    expect(p1.more).toBe(true);
    const p2 = await page(p1.next);
    expect(p2.batches.map((b) => b.cursor)).toEqual(
      Array.from({ length: 6 }, (_, i) => String(SYNC_LIMITS.pullPageBatches + 1 + i)),
    );
    expect(p2.more).toBe(false);
    expect(p2.head).toBe(String(total));
    // The pushing device gets none of its own, but the cursor still moves past them.
    const own = await page('0', 'dev-1');
    expect(own.batches).toEqual([]);
    expect(own).toMatchObject({ next: String(total), more: false });
    expect((await rig.send(await rig.req({ path: '/v1/sync/pull?after=x' }))).status).toBe(400);
    expect((await rig.send(await rig.req({ path: '/v1/sync/pull?after=0&limit=0' }))).status).toBe(
      400,
    );
    // `limit` caps ops per page (whole batches); `own` returns the caller's own later batches.
    const limited = (await (
      await rig.send(await rig.req({ path: '/v1/sync/pull?after=0&limit=3', deviceId: 'dev-2' }))
    ).json()) as PullResponse;
    expect(limited.batches.map((b) => b.cursor)).toEqual(['1', '2', '3']);
    expect(limited).toMatchObject({ next: '3', more: true });
    const mine = (await (
      await rig.send(await rig.req({ path: '/v1/sync/pull?after=0&own=68', deviceId: 'dev-1' }))
    ).json()) as PullResponse;
    expect(mine.batches.map((b) => b.cursor)).toEqual(['69', '70']);
  });

  it('long-poll answers at once when there is news, else wakes on a push', async () => {
    const rig = syncRig();
    await push(rig, await batch(rig, 'dev-1', 1, 1));
    const now = await rig.send(await rig.req({ path: '/v1/sync/wait?after=0', deviceId: 'dev-2' }));
    expect(await now.json()).toEqual({ head: '1' });
    const waiting = rig.send(await rig.req({ path: '/v1/sync/wait?after=1', deviceId: 'dev-2' }));
    await until(() => rig.ns.timers.length === 1); // the long-poll is parked
    await push(rig, await batch(rig, 'dev-1', 2, 1));
    expect(await (await waiting).json()).toEqual({ head: '2' });
    // Nothing new: the timer ends the wait.
    const idle = rig.send(await rig.req({ path: '/v1/sync/wait?after=2', deviceId: 'dev-2' }));
    await until(() => rig.ns.timers.length === 2);
    for (const t of rig.ns.timers) t();
    expect(await (await idle).json()).toEqual({ head: '2' });
  });
});

describe('sync notifications and blobs', () => {
  it('a WebSocket signs in with a single-use ticket and hears only other devices', async () => {
    const rig = syncRig();
    const ticketRes = await rig.send(
      await rig.req({ method: 'POST', path: '/v1/sync/ticket', deviceId: 'dev-2' }),
    );
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const wsReq = () =>
      new Request(`https://reader.test/v1/sync/ws?t=${TENANT}&ticket=${ticket}`, {
        headers: { upgrade: 'websocket' },
      });
    const opened = await rig.send(wsReq());
    expect(opened.headers.get('x-switched')).toBe('websocket');
    expect((await rig.send(wsReq())).status).toBe(401); // used
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    const sock = state.sockets[0]!;
    expect(sock.sent[0]).toEqual({ op: 'ready', cursor: '0' });
    await push(rig, await batch(rig, 'dev-1', 1, 1));
    expect(sock.sent[1]).toEqual({ op: 'new', cursor: '1' });
    await push(rig, await batch(rig, 'dev-2', 1, 1), 'dev-2');
    expect(sock.sent).toHaveLength(2); // its own push is not announced to it
    // An expired ticket.
    const t2 = (await (
      await rig.send(await rig.req({ method: 'POST', path: '/v1/sync/ticket' }))
    ).json()) as { ticket: string };
    rig.clock.now += 61_000;
    const late = await rig.send(
      new Request(`https://reader.test/v1/sync/ws?t=${TENANT}&ticket=${t2.ticket}`, {
        headers: { upgrade: 'websocket' },
      }),
    );
    expect(late.status).toBe(401);
    // A newer licence revision closes every socket (a device may have been removed).
    await rig.send(
      await rig.req({ path: '/v1/sync/heads', licence: syncLicence({ revision: 3 }) }),
    );
    expect(sock.closed).toBe('licence changed');
  });

  it('stores sealed blobs by name, bound to the sealing device and the name', async () => {
    const rig = syncRig();
    const data = await sealBlob(keys, 'dev-1', 'snapshot/dev-1', new Uint8Array([9, 8, 7]));
    const put = await rig.send(
      await rig.req({ method: 'PUT', path: '/v1/sync/blob/snapshot/dev-1', body: data }),
    );
    expect(put.status).toBe(200);
    const got = await rig.send(
      await rig.req({ path: '/v1/sync/blob/snapshot/dev-1', deviceId: 'dev-2' }),
    );
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(data);
    const renamed = await rig.send(
      await rig.req({ method: 'PUT', path: '/v1/sync/blob/snapshot/dev-2', body: data }),
    );
    expect(renamed.status).toBe(400);
    const byOther = await rig.send(
      await rig.req({
        method: 'PUT',
        path: '/v1/sync/blob/snapshot/dev-1',
        body: data,
        deviceId: 'dev-2',
      }),
    );
    expect(byOther.status).toBe(403);
    expect((await rig.send(await rig.req({ path: '/v1/sync/blob/none' }))).status).toBe(404);
    const huge = await rig.send(
      await rig.req({
        method: 'PUT',
        path: '/v1/sync/blob/big',
        body: new Uint8Array(SYNC_LIMITS.maxBlobBytes + 1),
      }),
    );
    expect(huge.status).toBe(413);
  });
});

describe('licence fetch for a newly added device', () => {
  const dev3 = generateDeviceKeyPair();
  const withDev3 = (rev: number) => {
    const base = JSON.parse(syncLicence()) as { devices: LicenceBody['devices'] };
    return syncLicence({
      revision: rev,
      seats: 3,
      devices: [
        ...base.devices,
        {
          deviceId: 'dev-3',
          pubKey: dev3.publicKeyHex,
          fingerprintHash: 'c'.repeat(64),
          activatedAt: '2026-12-04T08:00:00Z',
        },
      ],
    });
  };
  const fetchAs = (rig: SyncRig, deviceId: string, secret: string) =>
    fetchLicenceForDevice({
      baseUrl: 'https://reader.test',
      licenceId: TENANT,
      deviceId,
      now: () => rig.clock.now,
      signer: (purpose, bind) =>
        Promise.resolve(
          createDeviceProof({
            deviceId,
            secretKeyHex: secret,
            licenceId: TENANT,
            purpose,
            nowMs: rig.clock.now,
            bind,
          }),
        ),
      fetch: async (r) => {
        const body = new Uint8Array(await r.arrayBuffer());
        const headers = new Headers(r.headers);
        headers.set('content-length', String(body.length));
        return rig.send(new Request(r.url, { method: 'POST', headers, body }));
      },
    });

  it('serves the newest revision only to a device it lists, proven by that device key', async () => {
    const rig = syncRig();
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex)).toBeNull(); // nothing seen yet
    await rig.send(await rig.req({ path: '/v1/sync/heads' })); // revision 1: no dev-3
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex)).toBeNull();
    const v2 = withDev3(2);
    // The PC installed it.
    expect((await rig.send(await rig.req({ path: '/v1/sync/heads', licence: v2 }))).status).toBe(
      200,
    );
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex)).toBe(v2);
    // Another key claiming dev-3, or an unlisted device: the same "nothing".
    expect(await fetchAs(rig, 'dev-3', device.secretKeyHex)).toBeNull();
    expect(await fetchAs(rig, 'dev-9', dev3.secretKeyHex)).toBeNull();
    // The phone installs it and syncs normally.
    expect(
      (
        await rig.send(
          await rig.req({
            path: '/v1/sync/heads',
            licence: v2,
            deviceId: 'dev-3',
            secret: dev3.secretKeyHex,
          }),
        )
      ).status,
    ).toBe(200);
  });

  it('a fetch request is single-use and bound to its body', async () => {
    const rig = syncRig();
    expect(
      (await rig.send(await rig.req({ path: '/v1/sync/heads', licence: withDev3(2) }))).status,
    ).toBe(200);
    const body = new TextEncoder().encode(
      JSON.stringify({
        licenceId: TENANT,
        deviceId: 'dev-3',
        nonce: 'ab'.repeat(8),
        at: rig.clock.now,
      }),
    );
    const proofFor = async (b: Uint8Array<ArrayBuffer>) =>
      createDeviceProof({
        deviceId: 'dev-3',
        secretKeyHex: dev3.secretKeyHex,
        licenceId: TENANT,
        purpose: SYNC_LICENCE_PURPOSE,
        nowMs: rig.clock.now,
        bind: await sha256Hex(b),
        nonce: 'cd'.repeat(12),
      });
    const send = async (b: Uint8Array<ArrayBuffer>, proof: string) =>
      rig.send(
        new Request('https://reader.test/v1/sync/licence', {
          method: 'POST',
          headers: { 'x-dawa-device': proof, 'content-length': String(b.length) },
          body: b,
        }),
      );
    const proof = await proofFor(body);
    expect((await send(body, proof)).status).toBe(200);
    expect((await send(body, proof)).status).toBe(404); // replay
    const other = new TextEncoder().encode(
      JSON.stringify({
        licenceId: TENANT,
        deviceId: 'dev-3',
        nonce: 'ef'.repeat(8),
        at: rig.clock.now,
      }),
    );
    expect((await send(other, await proofFor(body))).status).toBe(404); // bound to another body
    expect((await send(new TextEncoder().encode('{}'), proof)).status).toBe(400);
  });
});

describe('sync logging', () => {
  it('logs counts and timings only', async () => {
    const rig = syncRig();
    await push(rig, await batch(rig, 'dev-1', 1, 2));
    await rig.send(await rig.req({ path: '/v1/sync/pull?after=0', deviceId: 'dev-2' }));
    await push(rig, await batch(rig, 'dev-1', 1, 1), 'dev-1', { licence: null });
    const text = JSON.stringify(rig.h.logs);
    expect(rig.h.logs.length).toBeGreaterThanOrEqual(3);
    for (const secret of [TENANT, 'dev-1', 'dev-2', device.publicKeyHex, keys.kid, 'Pilot']) {
      expect(text).not.toContain(secret);
    }
  });

  it('fails closed when the Durable Object is not bound', async () => {
    const rig = syncRig({ SYNC: undefined });
    const res = await rig.send(await rig.req({ path: '/v1/sync/heads' }));
    expect(res.status).toBe(500);
  });
});
