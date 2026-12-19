/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  createDeviceProof,
  generateDeviceKeyPair,
  keyIdOf,
  publicKeyFromSecret,
  type LicenceBody,
  signLicence,
  TEST_PUBLIC_KEY_HEX,
  TEST_LICENCE_ID,
} from '@dawa/licensing';
import { testSecretKeyHex } from '@dawa/licensing/test-issuer';
import {
  SYNC_LICENCE_PURPOSE,
  SYNC_LIMITS,
  checkPairingClaim,
  fetchLicenceForDevice,
  pairingJoinProof,
  pairingMac,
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
  asOpRelay,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { device, licenceBody } from '../test-helpers.js';
import { PULL_OWN_SKIP, TenantSyncCore, type SyncStorage } from './core.js';
import { readQuotas } from './tenant.js';
import {
  TENANT,
  device2,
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

async function errorOf(res: Response): Promise<{ code: string; message: string; high?: number }> {
  return ((await res.json()) as { error: { code: string; message: string; high?: number } }).error;
}

/** The relay's epoch (minted on first use), and a cursor of it. */
async function epochOf(rig: SyncRig): Promise<string> {
  return (
    (await (await rig.send(await rig.req({ path: '/v1/sync/heads' }))).json()) as HeadsResponse
  ).epoch;
}
const cur = (epoch: string, n: number) => `${epoch}:${String(n)}`;

/** A Durable Object storage adapter for driving the core directly. */
function coreOn(rig: SyncRig, name = `tenant:${TENANT}`): TenantSyncCore {
  rig.ns.get(rig.ns.idFromName(name));
  const st = rig.ns.states.get(name)!.storage;
  const wrap = (s: typeof st): SyncStorage => ({
    get: (k) => s.get(k),
    put: (k, v) => s.put(k, v),
    delete: async (k) => {
      await s.delete(k);
    },
    list: (o) => s.list(o),
    setAlarm: (t) => s.setAlarm(t),
    getAlarm: () => s.getAlarm(),
    transaction: (fn) => s.transaction((txn) => fn(wrap(txn))),
  });
  return new TenantSyncCore(wrap(st), TENANT, readQuotas(rig.env));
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
    // Testers who paired separately (another sync key id) get separate objects: nobody can pin
    // the key of a test tenant others use. Without a key id the test licence is refused.
    await staging.send(
      await staging.req({
        path: '/v1/sync/heads',
        licence: testLicence(),
        kid: 'fedcba9876543210',
      }),
    );
    expect([...staging.ns.objects.keys()].sort()).toEqual([
      `tenant:${TEST_LICENCE_ID}:0123456789abcdef`,
      `tenant:${TEST_LICENCE_ID}:fedcba9876543210`,
    ]);
    const noKid = await staging.req({ path: '/v1/sync/heads', licence: testLicence() });
    noKid.headers.delete('x-dawa-kid');
    expect((await staging.send(noKid)).status).toBe(400);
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
    const e = await epochOf(rig);
    expect(await first.json()).toEqual({ cursor: cur(e, 1), duplicate: false, high: 3 });
    // The same range again (a lost reply, sealed afresh): fine, nothing stored twice.
    expect(await (await push(rig, await batch(rig, 'dev-1', 1, 3))).json()).toEqual({
      cursor: cur(e, 1),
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
    expect(heads).toMatchObject({ head: cur(e, 2), epoch: e, devices: { 'dev-1': 4 } });
    expect(heads.hashes['dev-1']).toBe((await chain('dev-1', 1, 4, undefined, TENANT))[3]!.hash);
  });

  it('refuses malformed envelopes (the server can check only the framing)', async () => {
    const rig = syncRig();
    expect((await push(rig, new TextEncoder().encode('not an envelope'))).status).toBe(400);
    const good = await batch(rig, 'dev-1', 1, 1);
    const env = parseEnvelope(good)!;
    const badHeader = new TextEncoder().encode(JSON.stringify({ ...env.header, n: 7 }));
    expect((await push(rig, encodeEnvelope(badHeader, env.ciphertext))).status).toBe(400);
    const blob = await sealBlob(
      keys,
      'dev-1',
      'snapshot/dev-1',
      new Uint8Array([1, 2, 3]),
      1,
      signerFor('dev-1', () => rig.clock.now),
    );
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

describe('sync rate shared by a pharmacy', () => {
  it('one busy device does not use up the minute for the others', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '3', SYNC_RATE_PER_TENANT_MINUTE: '5' });
    const heads = (deviceId?: string) =>
      rig.req({ path: '/v1/sync/heads', ...(deviceId ? { deviceId } : {}) });
    for (let i = 0; i < 3; i++) expect((await rig.send(await heads())).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await rig.send(await heads())).status).toBe(429);
    for (let i = 0; i < 2; i++) expect((await rig.send(await heads('dev-2'))).status).toBe(200);
    expect((await rig.send(await heads('dev-2'))).status).toBe(429);
  });
});

describe('sync pull', () => {
  it("pages by cursor, oldest first, skipping the puller's own batches", async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const total = SYNC_LIMITS.pullPageBatches + 6;
    // Fill the store directly (cheap on slow CI runners): the server sees only the framing, so
    // framed envelopes with made-up ciphertext and chain ends are what it would hold. Pushing
    // through the Worker (auth, signatures) is covered by the tests above.
    const direct = coreOn(rig);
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
    const e = await epochOf(rig);
    const page = async (after: string, deviceId = 'dev-2') =>
      (await (
        await rig.send(await rig.req({ path: `/v1/sync/pull?after=${after}`, deviceId }))
      ).json()) as PullResponse;
    const p1 = await page('0');
    expect(p1.batches).toHaveLength(SYNC_LIMITS.pullPageBatches);
    expect(p1.batches[0]!.cursor).toBe(cur(e, 1));
    expect(p1.more).toBe(true);
    const p2 = await page(p1.next);
    expect(p2.batches.map((b) => b.cursor)).toEqual(
      Array.from({ length: 6 }, (_, i) => cur(e, SYNC_LIMITS.pullPageBatches + 1 + i)),
    );
    expect(p2.more).toBe(false);
    expect(p2.head).toBe(cur(e, total));
    // The pushing device gets none of its own, but the cursor still moves past them.
    const own = await page('0', 'dev-1');
    expect(own.batches).toEqual([]);
    expect(own).toMatchObject({ next: cur(e, total), more: false });
    expect((await rig.send(await rig.req({ path: '/v1/sync/pull?after=x' }))).status).toBe(400);
    expect((await rig.send(await rig.req({ path: '/v1/sync/pull?after=0&limit=0' }))).status).toBe(
      400,
    );
    // `limit` caps ops per page (whole batches); `own` returns the caller's own later batches.
    const limited = (await (
      await rig.send(await rig.req({ path: '/v1/sync/pull?after=0&limit=3', deviceId: 'dev-2' }))
    ).json()) as PullResponse;
    expect(limited.batches.map((b) => b.cursor)).toEqual([cur(e, 1), cur(e, 2), cur(e, 3)]);
    expect(limited).toMatchObject({ next: cur(e, 3), more: true });
    const mine = (await (
      await rig.send(await rig.req({ path: '/v1/sync/pull?after=0&own=68', deviceId: 'dev-1' }))
    ).json()) as PullResponse;
    expect(mine.batches.map((b) => b.cursor)).toEqual([cur(e, 69), cur(e, 70)]);
    // A cursor this relay never issued (past its head, or from another epoch): cursor_ahead.
    for (const after of [cur(e, total + 5), cur('0123456789abcdef', 3)]) {
      const res = await rig.send(await rig.req({ path: `/v1/sync/pull?after=${after}` }));
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toMatchObject({ code: 'cursor_ahead', head: cur(e, total) });
    }
  });

  it('a long run of own batches takes more pages, each listing a bounded number of rows (R2-P8)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const direct = coreOn(rig);
    const hashOf = (d: number, i: number) => (d * 100_000 + i).toString(16).padStart(64, '0');
    const put = async (deviceId: string, d: number, i: number) => {
      const header = new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          kind: 'ops',
          t: TENANT,
          d: deviceId,
          f: i,
          to: i,
          n: 1,
          p: i === 1 ? '0'.repeat(64) : hashOf(d, i - 1),
          h: hashOf(d, i),
          dir: 'up',
          kid: keys.kid,
          iv: 'A'.repeat(16),
        }),
      );
      expect(
        (await direct.push(deviceId, encodeEnvelope(header, new Uint8Array(32)), rig.clock.now)).ok,
      ).toBe(true);
    };
    const ownRun = 2 * (SYNC_LIMITS.pullPageBatches + 1 + PULL_OWN_SKIP) + 10;
    for (let i = 1; i <= ownRun; i++) await put('dev-1', 1, i);
    await put('dev-2', 2, 1);
    await put('dev-2', 2, 2);
    // Count the rows each pull lists.
    const st = rig.ns.states.get(`tenant:${TENANT}`)!.storage;
    const list = st.list.bind(st);
    const limits: number[] = [];
    st.list = (o) => {
      if (o?.limit !== undefined) limits.push(o.limit);
      return list(o);
    };
    const e = await epochOf(rig);
    let after = '0';
    const got: string[] = [];
    let pages = 0;
    for (;;) {
      const res = (await (
        await rig.send(await rig.req({ path: `/v1/sync/pull?after=${after}`, deviceId: 'dev-1' }))
      ).json()) as PullResponse;
      pages += 1;
      got.push(...res.batches.map((b) => b.cursor));
      after = res.next;
      if (!res.more) break;
    }
    expect(got).toEqual([cur(e, ownRun + 1), cur(e, ownRun + 2)]);
    expect(pages).toBe(3);
    expect(Math.max(...limits)).toBe(SYNC_LIMITS.pullPageBatches + 1 + PULL_OWN_SKIP);
  });

  it('never serves a row past the head, and a missing part is an error, not a skip', async () => {
    const rig = syncRig();
    await push(rig, await batch(rig, 'dev-1', 1, 1));
    const e = await epochOf(rig);
    const st = rig.ns.states.get(`tenant:${TENANT}`)!;
    // A stray row past the head (as if a write had landed without its meta).
    st.map.set(`b:${e}:0000000000000002`, {
      cursor: 2,
      d: 'dev-1',
      f: 2,
      to: 2,
      size: 1,
      chunks: 1,
    });
    const page = (await (
      await rig.send(await rig.req({ path: '/v1/sync/pull?after=0', deviceId: 'dev-2' }))
    ).json()) as PullResponse;
    expect(page.batches.map((b) => b.cursor)).toEqual([cur(e, 1)]);
    expect(page).toMatchObject({ next: cur(e, 1), more: false });
    // The stored bytes of batch 1 went missing: 500 (the till retries), the cursor does not move.
    st.map.delete(`c:${e}:0000000000000001:000`);
    const res = await rig.send(await rig.req({ path: '/v1/sync/pull?after=0', deviceId: 'dev-2' }));
    expect(res.status).toBe(500);
  });

  it('an overlap is checked in one step however long the history (review round 2)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    // 17,000 batches of another till ahead of this one's (more than 64 pages of 256 rows).
    const direct = coreOn(rig);
    const hashOf = (i: number) => i.toString(16).padStart(64, '0');
    for (let i = 1; i <= 17_000; i++) {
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
      await direct.push('dev-1', encodeEnvelope(header, new Uint8Array(32)), rig.clock.now);
    }
    const t = await rig.client('dev-2', KEY);
    const relay = asOpRelay(t);
    const ops = await chain('dev-2', 1, 5, undefined, TENANT);
    expect(await relay.push('dev-2', ops.slice(0, 3))).toEqual({ acceptedSeq: 3 });
    const pulls = () => rig.h.logs.filter((l) => l.sync === 'pull' || l.sync === 'held').length;
    const before = pulls();
    // The reply to 1..3 was lost; the engine re-sends 1..5: delivered, no false fork, no scan.
    expect(await relay.push('dev-2', ops)).toEqual({ acceptedSeq: 5 });
    expect(pulls()).toBe(before);
    // A re-send that stops below the mark (no op at `high` in it): one `held` lookup.
    expect(await relay.push('dev-2', ops.slice(0, 2))).toEqual({ acceptedSeq: 5 });
    expect(pulls()).toBe(before + 1);
    // A different chain below the mark is still a fork.
    const other = await chain('dev-2', 1, 2, 'c'.repeat(64), TENANT);
    expect(await relay.push('dev-2', other)).toEqual({ acceptedSeq: 5, conflict: 'fork' });
  }, 60_000);

  it('a push is all or nothing', async () => {
    const rig = syncRig();
    await push(rig, await batch(rig, 'dev-1', 1, 1));
    const st = rig.ns.states.get(`tenant:${TENANT}`)!;
    const before = new Map(st.map);
    // The storage fails half-way through the next push.
    const put = st.storage.put.bind(st.storage);
    let n = 0;
    st.storage.put = <T>(k: string, v: T) => {
      if (++n === 2) return Promise.reject(new Error('disk full'));
      return put(k, v);
    };
    expect((await push(rig, await batch(rig, 'dev-1', 2, 1))).status).toBe(500);
    st.storage.put = put;
    const nonces = (m: Map<string, unknown>) =>
      new Map([...m].filter(([k]) => !k.startsWith('u:')));
    expect(nonces(st.map)).toEqual(nonces(before));
    expect((await push(rig, await batch(rig, 'dev-1', 2, 1))).status).toBe(200);
  });

  it('wait answers at once with the head (nothing is held open)', async () => {
    const rig = syncRig();
    await push(rig, await batch(rig, 'dev-1', 1, 1));
    const e = await epochOf(rig);
    const res = await rig.send(await rig.req({ path: '/v1/sync/wait?after=0', deviceId: 'dev-2' }));
    expect(await res.json()).toEqual({ head: cur(e, 1) });
    const idle = await rig.send(
      await rig.req({ path: `/v1/sync/wait?after=${cur(e, 1)}`, deviceId: 'dev-2' }),
    );
    expect(await idle.json()).toEqual({ head: cur(e, 1) });
  });
});

describe('sync notifications and blobs', () => {
  it('a WebSocket signs in with a single-use ticket and hears only other devices', async () => {
    const rig = syncRig();
    const ticketRes = await rig.send(
      await rig.req({ method: 'POST', path: '/v1/sync/ticket', deviceId: 'dev-2' }),
    );
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const wsReq = (t = ticket) =>
      new Request(`https://reader.test/v1/sync/ws?ticket=${t}`, {
        headers: { upgrade: 'websocket' },
      });
    // A ticket the Worker did not sign never reaches an object.
    const objects = rig.ns.objects.size;
    expect((await rig.send(wsReq(`${ticket.split('.')[0]!}.${'A'.repeat(43)}`))).status).toBe(401);
    expect((await rig.send(wsReq('junk'))).status).toBe(401);
    expect(rig.ns.objects.size).toBe(objects);
    const opened = await rig.send(wsReq());
    expect(opened.headers.get('x-switched')).toBe('websocket');
    expect((await rig.send(wsReq())).status).toBe(401); // used
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    const sock = state.sockets[0]!;
    const e = await epochOf(rig);
    expect(sock.sent[0]).toEqual({ op: 'ready', cursor: cur(e, 0) });
    await push(rig, await batch(rig, 'dev-1', 1, 1));
    expect(sock.sent[1]).toEqual({ op: 'new', cursor: cur(e, 1) });
    await push(rig, await batch(rig, 'dev-2', 1, 1), 'dev-2');
    expect(sock.sent).toHaveLength(2); // its own push is not announced to it
    // An expired ticket.
    const t2 = (await (
      await rig.send(await rig.req({ method: 'POST', path: '/v1/sync/ticket' }))
    ).json()) as { ticket: string };
    rig.clock.now += 61_000;
    expect((await rig.send(wsReq(t2.ticket))).status).toBe(401);
    // A newer licence revision closes every socket (a device may have been removed).
    await rig.send(
      await rig.req({ path: '/v1/sync/heads', licence: syncLicence({ revision: 3 }) }),
    );
    expect(sock.closed).toBe('licence changed');
  });

  it("a device's new socket replaces its own oldest, never another device's", async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const open = async (deviceId: string) => {
      const { ticket } = (await (
        await rig.send(await rig.req({ method: 'POST', path: '/v1/sync/ticket', deviceId }))
      ).json()) as { ticket: string };
      const res = await rig.send(
        new Request(`https://reader.test/v1/sync/ws?ticket=${ticket}`, {
          headers: { upgrade: 'websocket' },
        }),
      );
      expect(res.headers.get('x-switched')).toBe('websocket');
      rig.clock.now += 1_000;
    };
    await open('dev-2');
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    const other = state.sockets[0]!;
    for (let i = 0; i < 40; i++) {
      if (i % 10 === 0) rig.clock.now += 60_000; // a fresh minute's rate
      await open('dev-1');
    }
    expect(other.closed).toBeNull();
    const live = state.sockets.filter((s) => s.closed === null);
    expect(live).toHaveLength(3); // dev-2's one, and dev-1's newest two
  });

  it('stores sealed blobs by name: owned by their writer, versions never go down', async () => {
    const rig = syncRig();
    const seal = (d: string, key: string, ver: number) =>
      sealBlob(
        keys,
        d,
        key,
        new Uint8Array([9, 8, 7]),
        ver,
        signerFor(d, () => rig.clock.now),
      );
    const putAs = async (d: string, key: string, body: Uint8Array) =>
      rig.send(await rig.req({ method: 'PUT', path: `/v1/sync/blob/${key}`, body, deviceId: d }));
    const data = await seal('dev-1', 'snapshot/dev-1', 5);
    expect((await putAs('dev-1', 'snapshot/dev-1', data)).status).toBe(200);
    const got = await rig.send(
      await rig.req({ path: '/v1/sync/blob/snapshot/dev-1', deviceId: 'dev-2' }),
    );
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(data);
    // Sealed for another name.
    expect((await putAs('dev-1', 'snapshot/dev-2', data)).status).toBe(400);
    // Another device's snapshot, or a file another device wrote: refused.
    expect(
      (await putAs('dev-2', 'snapshot/dev-1', await seal('dev-2', 'snapshot/dev-1', 9))).status,
    ).toBe(403);
    expect((await putAs('dev-1', 'shared/x', await seal('dev-1', 'shared/x', 1))).status).toBe(200);
    expect((await putAs('dev-2', 'shared/x', await seal('dev-2', 'shared/x', 2))).status).toBe(403);
    // An older version cannot replace a newer one (no rollback through the server).
    expect(
      (await putAs('dev-1', 'snapshot/dev-1', await seal('dev-1', 'snapshot/dev-1', 4))).status,
    ).toBe(409);
    expect(
      (await putAs('dev-1', 'snapshot/dev-1', await seal('dev-1', 'snapshot/dev-1', 6))).status,
    ).toBe(200);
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
  const viaRig = (rig: SyncRig) => async (r: Request) => {
    const body = new Uint8Array(await r.arrayBuffer());
    const headers = new Headers(r.headers);
    headers.set('content-length', String(body.length));
    return rig.send(new Request(r.url, { method: 'POST', headers, body }));
  };
  const signerOf =
    (rig: SyncRig, deviceId: string, secret: string) => (purpose: string, bind: string) =>
      Promise.resolve(
        createDeviceProof({
          deviceId,
          secretKeyHex: secret,
          licenceId: TENANT,
          purpose,
          nowMs: rig.clock.now,
          bind,
        }),
      );
  const fetchAs = (rig: SyncRig, deviceId: string, secret: string, token: string) =>
    fetchLicenceForDevice({
      baseUrl: 'https://reader.test',
      licenceId: TENANT,
      deviceId,
      pairingToken: token,
      pubKey: publicKeyFromSecret(secret),
      kid: keys.kid,
      signer: signerOf(rig, deviceId, secret),
      fetch: viaRig(rig),
    });
  const install = async (rig: SyncRig, licence: string) =>
    expect((await rig.send(await rig.req({ path: '/v1/sync/heads', licence }))).status).toBe(200);

  it('a pairing token: claimed by the first device that signs for it, used up when it gets its licence', async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const token = await pc.createPairingToken();
    expect(await pc.pairingStatus(token)).toEqual({ state: 'waiting', refused: 0 });
    // The phone scans the code: not on the licence yet, but the token is now its own.
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).toBeNull();
    // With the claimant's public key (a TEST build's PC adds it to the test licence itself).
    expect(await pc.pairingStatus(token)).toEqual({
      state: 'claimed',
      device: 'dev-3',
      pubKey: dev3.publicKeyHex,
      refused: 0,
    });
    // Another device (its own key, a valid signature) with a photo of the code: refused, told so,
    // and the PC that showed the code sees that someone else tried it.
    const evil = generateDeviceKeyPair();
    await expect(fetchAs(rig, 'dev-9', evil.secretKeyHex, token)).rejects.toMatchObject({
      code: 'pairing_used',
    });
    expect(await pc.pairingStatus(token)).toMatchObject({ device: 'dev-3', refused: 1 });
    // The same device id with another key: refused too (the claim is bound to the key).
    await expect(fetchAs(rig, 'dev-3', evil.secretKeyHex, token)).rejects.toMatchObject({
      code: 'pairing_used',
    });
    // The vendor takes a while: the claim outlives the 10 minutes an unclaimed code lasts.
    rig.clock.now += 2 * 3600_000;
    const v2 = withDev3(2);
    await install(rig, v2);
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex, 'x'.repeat(32))).toBeNull();
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).toBe(v2);
    // The PC, on the new revision too, sees the code used by dev-3, and that others tried it.
    const pcNow = await rig.client('dev-1', KEY, v2);
    expect(await pcNow.pairingStatus(token)).toEqual({
      state: 'used',
      device: 'dev-3',
      pubKey: dev3.publicKeyHex,
      refused: 2,
    });
    // Used up, for the phone too.
    await expect(fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).rejects.toMatchObject({
      code: 'pairing_used',
    });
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

  it('a photographed code cannot be claimed without a valid signature: the real phone still joins', async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const token = await pc.createPairingToken();
    const evil = generateDeviceKeyPair();
    const nonce = 'ab'.repeat(16);
    const body = JSON.stringify({
      licenceId: TENANT,
      deviceId: 'dev-evil',
      kid: keys.kid,
      nonce,
      mac: await pairingMac(await sha256Hex(token), TENANT, 'dev-evil', nonce),
      pubKey: evil.publicKeyHex,
    });
    // A garbage signature, then one by another key than the one named: neither claims.
    for (const proof of [
      'dev-evil.1.2.3.4',
      createDeviceProof({
        deviceId: 'dev-evil',
        secretKeyHex: dev3.secretKeyHex,
        licenceId: TENANT,
        purpose: SYNC_LICENCE_PURPOSE,
        nowMs: rig.clock.now,
        bind: await sha256Hex(new TextEncoder().encode(body)),
      }),
    ]) {
      const res = await viaRig(rig)(
        new Request('https://reader.test/v1/sync/licence', {
          method: 'POST',
          headers: { 'x-dawa-device': proof, 'content-type': 'application/json' },
          body,
        }),
      );
      expect(res.status).toBe(404);
    }
    expect(await pc.pairingStatus(token)).toEqual({ state: 'waiting', refused: 0 });
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).toBeNull();
    expect(await pc.pairingStatus(token)).toMatchObject({ state: 'claimed', device: 'dev-3' });
  });

  it('a licence listing the device with another key is not handed to the claimant', async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const token = await pc.createPairingToken();
    // Someone with a photo claims first AS dev-3, with their own key...
    const evil = generateDeviceKeyPair();
    expect(await fetchAs(rig, 'dev-3', evil.secretKeyHex, token)).toBeNull();
    // ...but the vendor signed the real phone's key: the claimant gets nothing.
    await install(rig, withDev3(2));
    expect(await fetchAs(rig, 'dev-3', evil.secretKeyHex, token)).toBeNull();
    // The real phone is refused and the PC is warned: show a new code.
    await expect(fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).rejects.toMatchObject({
      code: 'pairing_used',
    });
    const pcNow = await rig.client('dev-1', KEY, withDev3(2));
    expect(await pcNow.pairingStatus(token)).toMatchObject({ state: 'claimed', refused: 1 });
    const fresh = await pcNow.createPairingToken();
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex, fresh)).toBe(withDev3(2));
  });

  it("the vendor's check: only the claimant's key with a proof made from the code passes", async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const token = await pc.createPairingToken();
    const tokenHash = await sha256Hex(token);
    const check = async (deviceId: string, pubKey: string, joinProof: string) =>
      checkPairingClaim({
        baseUrl: 'https://reader.test',
        licenceId: TENANT,
        deviceId,
        pubKey,
        joinProof,
        kid: keys.kid,
        fetch: viaRig(rig),
      });
    const proof3 = await pairingJoinProof(tokenHash, TENANT, 'dev-3', dev3.publicKeyHex);
    // Not claimed yet: no.
    expect(await check('dev-3', dev3.publicKeyHex, proof3)).toEqual({
      claimed: false,
      used: false,
      refused: 0,
    });
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).toBeNull();
    expect(await check('dev-3', dev3.publicKeyHex, proof3)).toEqual({
      claimed: true,
      used: false,
      refused: 0,
    });
    // Another key, a proof not made from the code, another device: no.
    const evil = generateDeviceKeyPair();
    expect(
      await check(
        'dev-3',
        evil.publicKeyHex,
        await pairingJoinProof(tokenHash, TENANT, 'dev-3', evil.publicKeyHex),
      ),
    ).toEqual({ claimed: false, used: false, refused: 0 });
    expect(await check('dev-3', dev3.publicKeyHex, 'ab'.repeat(32))).toEqual({
      claimed: false,
      used: false,
      refused: 0,
    });
    expect(
      await check(
        'dev-9',
        dev3.publicKeyHex,
        await pairingJoinProof(tokenHash, TENANT, 'dev-9', dev3.publicKeyHex),
      ),
    ).toEqual({ claimed: false, used: false, refused: 0 });
    // After the phone has its licence the answer is still yes (for a day), marked used.
    await install(rig, withDev3(2));
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).toBe(withDev3(2));
    expect(await check('dev-3', dev3.publicKeyHex, proof3)).toEqual({
      claimed: true,
      used: true,
      refused: 0,
    });
  });

  it("the vendor's check reports a contested code: someone else tried it after the claim (MUST-C)", async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const token = await pc.createPairingToken();
    // A photographer claims first with their own key; the real phone is refused afterwards.
    const evil = generateDeviceKeyPair();
    expect(await fetchAs(rig, 'dev-evil', evil.secretKeyHex, token)).toBeNull();
    await expect(fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).rejects.toMatchObject({
      code: 'pairing_used',
    });
    const r = await checkPairingClaim({
      baseUrl: 'https://reader.test',
      licenceId: TENANT,
      deviceId: 'dev-evil',
      pubKey: evil.publicKeyHex,
      joinProof: await pairingJoinProof(
        await sha256Hex(token),
        TENANT,
        'dev-evil',
        evil.publicKeyHex,
      ),
      kid: keys.kid,
      fetch: viaRig(rig),
    });
    // Claimed by the photographer, but contested: the vendor's tool refuses it without the owner.
    expect(r).toEqual({ claimed: true, used: false, refused: 1 });
  });

  it('two devices racing for one code: exactly one claims it, the other is refused and counted', async () => {
    const rig = syncRig();
    const pc = await rig.client('dev-1', KEY);
    const token = await pc.createPairingToken();
    const other = generateDeviceKeyPair();
    const results = await Promise.allSettled([
      fetchAs(rig, 'dev-3', dev3.secretKeyHex, token),
      fetchAs(rig, 'dev-4', other.secretKeyHex, token),
    ]);
    const refused = results.filter(
      (x) => x.status === 'rejected' && (x.reason as { code?: string }).code === 'pairing_used',
    );
    expect(refused).toHaveLength(1);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const status = await pc.pairingStatus(token);
    expect(status).toMatchObject({ state: 'claimed', refused: 1 });
    expect(['dev-3', 'dev-4']).toContain(status.device);
  });

  it('an unclaimed code lasts 10 minutes', async () => {
    const rig = syncRig();
    const token = await (await rig.client('dev-1', KEY)).createPairingToken();
    await install(rig, withDev3(2));
    rig.clock.now += 11 * 60_000;
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).toBeNull();
  });

  it('the token never travels: a request carries only a proof made with it', async () => {
    const rig = syncRig();
    const token = await (await rig.client('dev-1', KEY)).createPairingToken();
    let sent = '';
    await fetchLicenceForDevice({
      baseUrl: 'https://reader.test',
      licenceId: TENANT,
      deviceId: 'dev-3',
      pairingToken: token,
      pubKey: dev3.publicKeyHex,
      kid: keys.kid,
      signer: signerOf(rig, 'dev-3', dev3.secretKeyHex),
      fetch: async (r) => {
        sent = await r.clone().text();
        return viaRig(rig)(r);
      },
    });
    expect(sent).not.toContain(token);
    expect(JSON.parse(sent)).toMatchObject({ mac: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('a till whose copy is older fetches the newest with its own copy, no pairing token', async () => {
    const rig = syncRig();
    await rig.client('dev-1', KEY);
    const v1 = syncLicence();
    const v2 = withDev3(2);
    await install(rig, v2);
    const refresh = (current: string, deviceId: string, secret: string) =>
      fetchLicenceForDevice({
        baseUrl: 'https://reader.test',
        licenceId: TENANT,
        deviceId,
        currentLicence: current,
        kid: keys.kid,
        signer: signerOf(rig, deviceId, secret),
        fetch: viaRig(rig),
      });
    expect(await refresh(v1, 'dev-1', device.secretKeyHex)).toBe(v2);
    // A device the copy does not list, the wrong key, or a copy that was altered: 404.
    expect(await refresh(v1, 'dev-3', dev3.secretKeyHex)).toBeNull();
    expect(await refresh(v1, 'dev-1', dev3.secretKeyHex)).toBeNull();
    expect(
      await refresh(v1.replace('"seats":2', '"seats":9'), 'dev-1', device.secretKeyHex),
    ).toBeNull();
  });

  it('a fetch request is single-use and bound to its body', async () => {
    const rig = syncRig();
    const token = await (await rig.client('dev-1', KEY)).createPairingToken();
    expect(
      (await rig.send(await rig.req({ path: '/v1/sync/heads', licence: withDev3(2) }))).status,
    ).toBe(200);
    const bodyOf = async (nonce: string) =>
      new TextEncoder().encode(
        JSON.stringify({
          licenceId: TENANT,
          deviceId: 'dev-3',
          kid: keys.kid,
          nonce,
          mac: await pairingMac(await sha256Hex(token), TENANT, 'dev-3', nonce),
          pubKey: dev3.publicKeyHex,
        }),
      );
    const body = await bodyOf('ab'.repeat(8));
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
    expect((await send(await bodyOf('ef'.repeat(8)), proof)).status).toBe(404); // other body
    expect((await send(body, proof)).status).toBe(200);
    expect((await send(body, proof)).status).toBe(404); // replay (and the token is used up)
    expect((await send(new TextEncoder().encode('{}'), proof)).status).toBe(400);
  });

  it('a flood of unauthenticated calls never costs the tills their rate (review MUST 3)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_TENANT_MINUTE: '5', SYNC_RATE_PER_DEVICE_MINUTE: '5' });
    await rig.send(await rig.req({ path: '/v1/sync/heads' }));
    const junk = () =>
      rig.send(
        new Request('https://reader.test/v1/sync/licence', {
          method: 'POST',
          headers: { 'content-length': '200', 'cf-connecting-ip': '198.51.100.7' },
          body: JSON.stringify({
            licenceId: TENANT,
            deviceId: 'x',
            token: 'y'.repeat(32),
            nonce: 'ab'.repeat(8),
            kid: keys.kid,
          }).padEnd(200, ' '),
        }),
      );
    const answers: number[] = [];
    for (let i = 0; i < 40; i++) answers.push((await junk()).status);
    // The per-IP limit stops it at the Worker; the tenant's own unauthenticated bucket is small.
    expect(answers.filter((s) => s === 429).length).toBeGreaterThan(20);
    // The pharmacy's tills are untouched.
    expect((await push(rig, await batch(rig, 'dev-1', 1, 1))).status).toBe(200);
  });

  const postRevision = (rig: SyncRig, text: string) =>
    rig.send(
      new Request('https://reader.test/v1/sync/revision', {
        method: 'POST',
        headers: { 'content-length': String(new TextEncoder().encode(text).length) },
        body: text,
      }),
    );
  const bound = (lastSeq: number, lastHash: string) => ({
    deviceId: 'dev-2',
    pubKey: device2.publicKeyHex,
    lastSeq,
    lastHash,
    removedAt: '2026-12-04T20:00:00Z',
  });
  const removing = (revision: number, removed: ReturnType<typeof bound>[]) =>
    syncLicence({ revision, devices: licenceBody().devices, removed });

  it("a removal bound must be the relay's head of that device: 409 with the head, only that device frozen", async () => {
    const rig = syncRig();
    const t = await rig.client('dev-2', KEY);
    const relay = asOpRelay(t);
    const ops = await chain('dev-2', 1, 3, undefined, TENANT);
    expect(await relay.push('dev-2', ops)).toEqual({ acceptedSeq: 3 });
    // The vendor's first guess is wrong: answered with the head; dev-2 can push no more.
    const first = await postRevision(rig, removing(2, [bound(0, '')]));
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({
      error: { code: 'removal_bound', device: 'dev-2', seq: 3, hash: ops[2]!.hash },
    });
    await expect(
      relay.push('dev-2', await chain('dev-2', 4, 1, ops[2]!.hash, TENANT)),
    ).rejects.toMatchObject({ status: 423, code: 'device_paused' });
    // The other tills keep syncing on the revision they have (the mark did not move).
    expect((await rig.send(await rig.req({ path: '/v1/sync/heads' }))).status).toBe(200);
    // Re-signed with that head: taken, and now the old revision is refused.
    expect((await postRevision(rig, removing(2, [bound(3, ops[2]!.hash)]))).status).toBe(200);
    expect((await rig.send(await rig.req({ path: '/v1/sync/heads' }))).status).toBe(401);
    // A later revision carrying the same bound unchanged is not checked again.
    expect((await postRevision(rig, removing(3, [bound(3, ops[2]!.hash)]))).status).toBe(200);
  });

  it('removed, added back with the same key, removed again: the new bound is checked (MUST #105)', async () => {
    const rig = syncRig();
    const relay = asOpRelay(await rig.client('dev-2', KEY));
    const ops = await chain('dev-2', 1, 5, undefined, TENANT);
    expect(await relay.push('dev-2', ops.slice(0, 3))).toEqual({ acceptedSeq: 3 });
    expect((await postRevision(rig, removing(2, [bound(3, ops[2]!.hash)]))).status).toBe(200);
    // Added back (same id and key; activateDevice drops its bound), and it pushes 4 and 5.
    const back = syncLicence({ revision: 3 });
    expect((await postRevision(rig, back)).status).toBe(200);
    const again = asOpRelay(await rig.client('dev-2', KEY, back));
    expect(await again.push('dev-2', ops)).toEqual({ acceptedSeq: 5 });
    // Removed again: the stale bound (3) or a guess (0) is refused with the head (5).
    for (const stale of [bound(3, ops[2]!.hash), bound(0, '')]) {
      const res = await postRevision(rig, removing(4, [stale]));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { seq: 5, hash: ops[4]!.hash } });
    }
    expect((await postRevision(rig, removing(4, [bound(5, ops[4]!.hash)]))).status).toBe(200);
  });

  it('the same revision number with a DIFFERENT licence is a conflict, never a no-op (MUST #105 r3)', async () => {
    const rig = syncRig();
    const relay = asOpRelay(await rig.client('dev-2', KEY));
    const ops = await chain('dev-2', 1, 3, undefined, TENANT);
    expect(await relay.push('dev-2', ops)).toEqual({ acceptedSeq: 3 });
    const right = removing(2, [bound(3, ops[2]!.hash)]);
    expect((await postRevision(rig, right)).status).toBe(200);
    // A vendor working from a stale file signs revision 2 again with an unchecked bound.
    const other = await postRevision(rig, removing(2, [bound(0, '')]));
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: { code: 'revision_conflict', revision: 2 } });
    // The very licence the relay holds, again: a no-op, however the file is formatted (the
    // signature is what is compared).
    expect((await postRevision(rig, right)).status).toBe(200);
    expect((await postRevision(rig, JSON.stringify(JSON.parse(right), null, 2))).status).toBe(200);
  });

  it('an old revision re-posted is refused before any bound check: no freeze (MUST #105 r2)', async () => {
    const rig = syncRig();
    const relay = asOpRelay(await rig.client('dev-2', KEY));
    const ops = await chain('dev-2', 1, 5, undefined, TENANT);
    expect(await relay.push('dev-2', ops.slice(0, 3))).toEqual({ acceptedSeq: 3 });
    const removal = removing(2, [bound(3, ops[2]!.hash)]);
    expect((await postRevision(rig, removal)).status).toBe(200);
    // Added back; it pushes on.
    const back = syncLicence({ revision: 3 });
    expect((await postRevision(rig, back)).status).toBe(200);
    const again = asOpRelay(await rig.client('dev-2', KEY, back));
    expect(await again.push('dev-2', ops.slice(0, 4))).toEqual({ acceptedSeq: 4 });
    // Anyone re-posts the old removal (licence files are not secret): refused, nothing frozen.
    const replay = await postRevision(rig, removal);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { code: 'stale_revision' } });
    expect(await again.push('dev-2', ops)).toEqual({ acceptedSeq: 5 });
    // The current revision posted again: a no-op.
    expect((await postRevision(rig, back)).status).toBe(200);
    expect(await again.push('dev-2', [])).toEqual({ acceptedSeq: 5 });
  });

  it('revision hand-overs never use up the licence fetches (separate buckets)', async () => {
    const rig = syncRig({ SYNC_UNAUTH_LIMIT: { limit: () => Promise.resolve({ success: true }) } });
    const token = await (await rig.client('dev-1', KEY)).createPairingToken();
    expect(
      (await rig.send(await rig.req({ path: '/v1/sync/heads', licence: withDev3(2) }))).status,
    ).toBe(200);
    const v2 = withDev3(2);
    for (let i = 0; i < 15; i++) {
      await rig.send(
        new Request('https://reader.test/v1/sync/revision', {
          method: 'POST',
          headers: { 'content-length': String(v2.length) },
          body: v2,
        }),
      );
    }
    expect(await fetchAs(rig, 'dev-3', dev3.secretKeyHex, token)).toBe(v2);
  });

  it('a read-only (lapsed) licence cannot register pairing tokens or look up held batches', async () => {
    const rig = syncRig();
    const lapsed = syncLicence({ type: 'subscription', validUntil: '2026-09-01' });
    const body = new TextEncoder().encode(JSON.stringify({ hash: 'a'.repeat(64) }));
    const res = await rig.send(
      await rig.req({ method: 'POST', path: '/v1/sync/pairing', body, licence: lapsed }),
    );
    expect(res.status).toBe(401);
    // Nor look up held batches: that only serves a push's overlap check.
    const held = await rig.send(await rig.req({ path: '/v1/sync/held?seq=1', licence: lapsed }));
    expect(held.status).toBe(401);
    // Reading stays open to it, including what became of a pairing code it showed.
    const heads = await rig.send(await rig.req({ path: '/v1/sync/heads', licence: lapsed }));
    expect(heads.status).toBe(200);
    const status = await rig.send(
      await rig.req({ method: 'POST', path: '/v1/sync/pairing/status', body, licence: lapsed }),
    );
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ state: 'expired', refused: 0 });
  });

  it('a vendor-signed revision handed over directly cuts off a removed device at once', async () => {
    const rig = syncRig();
    expect(
      (await rig.send(await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2' }))).status,
    ).toBe(200);
    const v2 = syncLicence({ revision: 2, devices: licenceBody().devices }); // dev-2 removed
    const hand = (text: string) =>
      rig.send(
        new Request('https://reader.test/v1/sync/revision', {
          method: 'POST',
          headers: { 'content-length': String(text.length) },
          body: text,
        }),
      );
    expect((await hand('{"not":"a licence"}')).status).toBe(400);
    expect(await (await hand(v2)).json()).toEqual({ revision: 2 });
    const old = await rig.send(await rig.req({ path: '/v1/sync/heads', deviceId: 'dev-2' }));
    expect(old.status).toBe(401);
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

  it('answers 503 not_enabled to everything, before any object, unless SYNC_ENABLED is "true"', async () => {
    for (const value of [undefined, 'false', 'yes']) {
      const rig = syncRig({ SYNC_ENABLED: value });
      for (const req of [
        await rig.req({ path: '/v1/sync/heads' }),
        await rig.req({ method: 'POST', path: '/v1/sync/push', body: new Uint8Array(10) }),
        new Request('https://reader.test/v1/sync/ws?ticket=x', {
          headers: { upgrade: 'websocket' },
        }),
      ]) {
        const res = await rig.send(req);
        expect(res.status).toBe(503);
        expect((await errorOf(res)).code).toBe('not_enabled');
      }
      expect(rig.ns.objects.size).toBe(0);
    }
  });
});
