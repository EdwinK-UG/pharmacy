/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  createDeviceProof,
  deviceKeyAgreement,
  removeDevice,
  signRemovalNotice,
  type Licence,
  type RemovalNotice,
} from '@dawa/licensing';
import {
  RekeyRefusedError,
  SyncHttpError,
  buildRekey,
  deriveSyncKeys,
  newSyncKey,
  openRekey,
  toB64u,
  type ChainedSyncOp,
  type CloudSyncTransport,
  type CloudTransportOptions,
  type RekeyMessage,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { device, vendor } from '../test-helpers.js';
import {
  SECRETS,
  TENANT,
  device2,
  device3,
  device4,
  installWebSocketPair,
  syncLicence,
  syncRig,
  type SyncRig,
} from './test-sync.js';

/**
 * The key handoff through the real relay code (ADR-026, part c): after the owner removes a device
 * and the PC changes the sync key, the other tills switch by themselves; the removed device never
 * gets the new key; no op is lost across the switch. A lying relay, replays, the removed device's
 * attempts and partial delivery are refused or survived. Made-up pharmacy and devices.
 */
beforeAll(() => installWebSocketPair());

type Id = 'dev-1' | 'dev-2' | 'dev-3' | 'dev-4';
/** dev-1 the PC (oldest), dev-2 the phone (to be removed), dev-3 the tablet. */
const LICENCE = syncLicence({
  seats: 3,
  devices: [
    ...(JSON.parse(syncLicence()) as Licence).devices,
    {
      deviceId: 'dev-3',
      pubKey: device3.publicKeyHex,
      fingerprintHash: 'c'.repeat(64),
      activatedAt: '2026-12-02T08:00:00Z',
    },
  ],
});
const LIC = JSON.parse(LICENCE) as Licence;

const phoneGone = (lastSeq = 0, lastHash = ''): RemovalNotice =>
  signRemovalNotice(
    {
      v: 1,
      licenceId: TENANT,
      deviceId: 'dev-2',
      pubKey: device2.publicKeyHex,
      lastSeq,
      lastHash,
      reason: 'lost',
      by: 'dev-1',
      at: '2026-12-04T09:00:00.000Z',
    },
    device.secretKeyHex,
  );

/** A relay that rewrites its answers on their way (it cannot change a till's signed requests). */
type Rewrite = (path: string, json: Record<string, unknown>) => Record<string, unknown>;
function lyingFetch(rig: SyncRig, rewrite: Rewrite): CloudTransportOptions['fetch'] {
  return async (r) => {
    const path = new URL(r.url).pathname;
    const body = r.body ? new Uint8Array(await r.arrayBuffer()) : null;
    const headers = new Headers(r.headers);
    if (body) headers.set('content-length', String(body.length));
    const init: RequestInit = { method: r.method, headers };
    if (body) init.body = body as Uint8Array<ArrayBuffer>;
    const res = await rig.send(new Request(r.url, init));
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return res;
    const json = rewrite(path, (await res.json()) as Record<string, unknown>);
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

interface Till {
  t: CloudSyncTransport;
  /** Keys handed to the app by `onRekey`, in order. */
  stored: Uint8Array[];
}

async function till(
  rig: SyncRig,
  id: Id,
  key: Uint8Array,
  opts: {
    fetch?: CloudTransportOptions['fetch'];
    notices?: RemovalNotice[];
    licence?: string;
    over?: Partial<CloudTransportOptions>;
  } = {},
): Promise<Till> {
  const stored: Uint8Array[] = [];
  const over = { ...(opts.over ?? {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) };
  const t = await rig.client(id, key, opts.licence ?? LICENCE, over, {
    keyAgreement: (eph) => Promise.resolve(deviceKeyAgreement(SECRETS[id]!, eph)),
    onRekey: (k) => void stored.push(new Uint8Array(k)),
    ...(opts.notices ? { savedNotices: opts.notices } : {}),
  });
  return { t, stored };
}

async function drain(t: CloudSyncTransport): Promise<ChainedSyncOp[]> {
  const ops: ChainedSyncOp[] = [];
  for await (const page of t.pull(null)) ops.push(...page.ops);
  return ops;
}

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) =>
      e instanceof SyncHttpError ? e.code : e instanceof RekeyRefusedError ? e.reason : String(e),
  );

/** The PC removes the phone (lost) at its head, then changes the key. */
async function removeAndRekey(rig: SyncRig, pc: Till, oldKey: Uint8Array) {
  void oldKey;
  void rig;
  // The relay pins the pharmacy's key id with its first write.
  if (((await pc.t.heads()).devices['dev-1'] ?? 0) === 0) {
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
  }
  await pc.t.postRemoval(phoneGone());
  const newKey = newSyncKey();
  await pc.t.rekey(newKey);
  return newKey;
}

const kidOf = async (k: Uint8Array) => (await deriveSyncKeys(k, TENANT)).kid;

describe('key handoff after a removal (ADR-026, part c)', () => {
  it('the remaining tills switch by themselves; the removed one never gets the key', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    const tab = await till(rig, 'dev-3', k0);
    const phone = await till(rig, 'dev-2', k0);
    await pc.t.push(await chain('dev-1', 1, 2, undefined, TENANT));
    const k1 = await removeAndRekey(rig, pc, k0);
    expect(pc.t.kid).toBe(await kidOf(k1));
    expect(toB64u(pc.stored[0]!)).toBe(toB64u(k1));

    // The tablet is told the key changed, follows the handoff and carries on.
    const opsT = await chain('dev-3', 1, 2, undefined, TENANT);
    expect(await codeOf(tab.t.push(opsT))).toBe('wrong_key');
    expect(await tab.t.followRekey()).toBe(1);
    expect(tab.t.kid).toBe(await kidOf(k1));
    expect(toB64u(tab.stored[0]!)).toBe(toB64u(k1));
    expect(tab.t.retiredKids).toEqual([await kidOf(k0)]);
    await tab.t.push(opsT);
    // The PC reads them (its own ops are not sent back to it).
    expect((await drain(pc.t)).map((o) => o.id)).toEqual(opsT.map((o) => o.id));

    // The removed phone: refused everything, the handoff included, and it cannot rekey itself.
    expect(await codeOf(phone.t.followRekey())).toBe('device_removed');
    expect(await codeOf(phone.t.rekey(newSyncKey()))).toBe('device_removed');
    // Even if a relay handed it the message, it has no entry to open, and none opens with its key.
    const res = await rig.send(
      await rig.req({
        path: `/v1/sync/rekey?from=${await kidOf(k0)}`,
        deviceId: 'dev-3',
        licence: LICENCE,
      }),
    );
    const msg = ((await res.json()) as { messages: RekeyMessage[] }).messages[0]!;
    expect(msg.to.map((r) => r.d).sort()).toEqual(['dev-1', 'dev-3']);
    const phoneAgrees = (eph: Uint8Array) =>
      Promise.resolve(deviceKeyAgreement(device2.secretKeyHex, eph));
    for (const r of msg.to) {
      await expect(openRekey(msg, { deviceId: r.d, pubKey: r.k }, phoneAgrees)).rejects.toThrow();
    }
  });

  it('a till offline during the rekey (twice) catches up, and none of its ops is lost', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    const tab = await till(rig, 'dev-3', k0);
    const ops = await chain('dev-3', 1, 6, undefined, TENANT);
    // Before going offline it sent two ops; it makes four more while offline.
    await tab.t.push(ops.slice(0, 2));
    const k1 = await removeAndRekey(rig, pc, k0);
    const k2 = newSyncKey();
    await pc.t.rekey(k2);
    expect(await codeOf(tab.t.push(ops))).toBe('wrong_key');
    // Back online: it follows both handoffs, then pushes everything again from its ledger.
    expect(await tab.t.followRekey()).toBe(2);
    expect(tab.stored.map(toB64u)).toEqual([toB64u(k1), toB64u(k2)]);
    await tab.t.push(ops);
    const seen = (await drain(pc.t)).filter((o) => o.deviceId === 'dev-3');
    expect(seen.map((o) => o.id)).toEqual(ops.map((o) => o.id));
  });

  it('a crash before the app stored the key is harmless: it follows again to the same key', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    const k1 = await removeAndRekey(rig, pc, k0);
    const first = await till(rig, 'dev-3', k0);
    expect(await first.t.followRekey()).toBe(1);
    const again = await till(rig, 'dev-3', k0);
    expect(await again.t.followRekey()).toBe(1);
    expect(toB64u(again.stored[0]!)).toBe(toB64u(k1));
  });

  it('partial delivery: a relay that serves one message at a time still gets it there', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await removeAndRekey(rig, pc, k0);
    const k2 = newSyncKey();
    await pc.t.rekey(k2);
    const tab = await till(rig, 'dev-3', k0, {
      fetch: lyingFetch(rig, (path, json) =>
        path.endsWith('/rekey') ? { messages: (json.messages as unknown[]).slice(0, 1) } : json,
      ),
    });
    expect(await tab.t.followRekey()).toBe(2);
    expect(tab.t.kid).toBe(await kidOf(k2));
  });

  it('a till that is not a recipient switches nothing and is told to pair again', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    // Before any rekey there is nothing to follow.
    expect(await codeOf(pc.t.followRekey())).toBe('no_message');
    await removeAndRekey(rig, pc, k0);
    // A till without its device key cannot open its entry.
    const blind = await rig.client('dev-3', k0, LICENCE);
    expect(await codeOf(blind.followRekey())).toBe('no_key_agreement');
    expect(blind.kid).toBe(await kidOf(k0));
  });
});

describe('key handoff: a lying relay', () => {
  it('a replayed (earlier) message switches nothing', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await removeAndRekey(rig, pc, k0);
    const res = await rig.send(
      await rig.req({
        path: `/v1/sync/rekey?from=${await kidOf(k0)}`,
        deviceId: 'dev-3',
        licence: LICENCE,
      }),
    );
    const old = ((await res.json()) as { messages: unknown[] }).messages;
    const k2 = newSyncKey();
    await pc.t.rekey(k2);
    // The tablet already on k1 is served the k0 → k1 message again, whatever it asks.
    const tab = await till(rig, 'dev-3', k0);
    await tab.t.followRekey();
    expect(tab.t.kid).toBe(await kidOf(k2));
    const replayed = await till(rig, 'dev-3', k0, {
      fetch: lyingFetch(rig, (path, json) => (path.endsWith('/rekey') ? { messages: old } : json)),
    });
    expect(await replayed.t.followRekey()).toBe(1);
    // Now on k1, the relay keeps serving the k0 message: a replay, nothing moves.
    expect(await codeOf(replayed.t.followRekey())).toBe('replay');
    expect(replayed.stored).toHaveLength(1);
  });

  it('a tampered message (a recipient dropped, a wrapped key swapped) switches nothing', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await removeAndRekey(rig, pc, k0);
    const tamper = (f: (m: RekeyMessage) => RekeyMessage) =>
      lyingFetch(rig, (path, json) =>
        path.endsWith('/rekey') ? { messages: (json.messages as RekeyMessage[]).map(f) } : json,
      );
    const cases: ((m: RekeyMessage) => RekeyMessage)[] = [
      (m) => ({ ...m, to: m.to.filter((r) => r.d !== 'dev-1') }),
      (m) => ({ ...m, to: [m.to[1]!, m.to[0]!].map((r, i) => ({ ...r, w: m.to[i]!.w })) }),
      (m) => ({ ...m, notices: [] }),
      (m) => ({ ...m, newKid: '0'.repeat(16) }),
    ];
    for (const f of cases) {
      const tab = await till(rig, 'dev-3', k0, { fetch: tamper(f) });
      expect(['bad_signature', 'coverage']).toContain(await codeOf(tab.t.followRekey()));
      expect(tab.t.kid).toBe(await kidOf(k0));
      expect(tab.stored).toEqual([]);
    }
  });

  it('a relay hiding the notice cannot get a removed device’s own rekey past a till that holds it', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await pc.t.postRemoval(phoneGone());
    // The stolen phone signs a handoff of a key it chose to everyone (the relay refused it, but
    // a lying relay serves it anyway).
    const evil = await buildRekey({
      licenceId: TENANT,
      devices: LIC.devices,
      by: 'dev-2',
      oldKid: await kidOf(k0),
      newKey: newSyncKey(),
      nowMs: rig.clock.now,
      notices: [],
      removed: () => false,
      signer: (purpose, bind) =>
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
    });
    const serveEvil = lyingFetch(rig, (path, json) =>
      path.endsWith('/rekey') ? { messages: [evil] } : json,
    );
    const tab = await till(rig, 'dev-3', k0, { fetch: serveEvil, notices: [phoneGone()] });
    expect(await codeOf(tab.t.followRekey())).toBe('signer_removed');
    expect(tab.stored).toEqual([]);
  });
});

describe('key handoff: the relay keeps the key id and the message together', () => {
  it('refuses a key change without its handoff, or with one signed by another device', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    await (await till(rig, 'dev-3', k0)).t.push(await chain('dev-3', 1, 1, undefined, TENANT));
    // A till that sends the key change without its handoff.
    const pc = await till(rig, 'dev-1', k0);
    (pc.t as unknown as { buildHandoff: () => Promise<undefined> }).buildHandoff = () =>
      Promise.resolve(undefined);
    expect(await codeOf(pc.t.rekey(newSyncKey()))).toBe('invalid_request');

    // A handoff signed with another device's key than the one making the request.
    const pc2 = await rig.client('dev-1', k0, LICENCE, {}, {});
    const proofs = pc2 as unknown as { r: { signer: (p: string, b: string) => Promise<string> } };
    const own = proofs.r.signer;
    proofs.r.signer = (purpose, bind) =>
      purpose === 'dawa-sync-rekey-v1'
        ? Promise.resolve(
            createDeviceProof({
              deviceId: 'dev-1',
              secretKeyHex: device3.secretKeyHex,
              licenceId: TENANT,
              purpose,
              nowMs: rig.clock.now,
              bind,
            }),
          )
        : own(purpose, bind);
    expect(await codeOf(pc2.rekey(newSyncKey()))).toBe('invalid_request');
    // Nothing changed: the relay still takes the old key.
    const ok = await till(rig, 'dev-3', k0);
    await ok.t.push(await chain('dev-3', 1, 2, undefined, TENANT));
  });

  it('keeps the newest 16 handoffs; a wipe with a new key forgets them', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await removeAndRekey(rig, pc, k0);
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    expect([...state.map.keys()].filter((k) => k.startsWith('K:'))).toHaveLength(1);
    await pc.t.wipe({ forgetKey: true });
    expect([...state.map.keys()].filter((k) => k.startsWith('K:'))).toHaveLength(0);
  });
});

/** Four tills: the PC (oldest), the phone, the tablet and a back-office PC. */
const LICENCE4 = syncLicence({
  seats: 4,
  devices: [
    ...LIC.devices,
    {
      deviceId: 'dev-4',
      pubKey: device4.publicKeyHex,
      fingerprintHash: 'd'.repeat(64),
      activatedAt: '2026-12-02T09:00:00Z',
    },
  ],
});
const PUB: Record<string, string> = {
  'dev-2': device2.publicKeyHex,
  'dev-3': device3.publicKeyHex,
};
/** The PC removes `target` (lost), dated by the relay's clock. */
const removalBy = (rig: SyncRig, target: 'dev-2' | 'dev-3') =>
  signRemovalNotice(
    {
      v: 1,
      licenceId: TENANT,
      deviceId: target,
      pubKey: PUB[target]!,
      lastSeq: 0,
      lastHash: '',
      reason: 'lost',
      by: 'dev-1',
      at: new Date(rig.clock.now).toISOString(),
    },
    device.secretKeyHex,
  );

describe('key handoff: a till catching up on older handoffs (#128 review M1)', () => {
  it('two removals while a till was offline: it follows both, never locked out', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0, { licence: LICENCE4 });
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    // The back office (dev-4) is off for the weekend.
    const office = await till(rig, 'dev-4', k0, { licence: LICENCE4 });
    await pc.t.postRemoval(removalBy(rig, 'dev-2'));
    await pc.t.rekey(newSyncKey());
    // Three days later the owner removes the tablet too, and changes the key again.
    rig.clock.now += 3 * 86_400_000;
    await pc.t.postRemoval(removalBy(rig, 'dev-3'));
    const k2 = newSyncKey();
    await pc.t.rekey(k2);
    // Back on Monday: its pull sees the tablet's removal before anything else...
    expect(await codeOf(drain(office.t))).toMatch(/different sync key/);
    // ...yet the first handoff (which gave the tablet the key then) is followed, then the second.
    expect(await office.t.followRekey()).toBe(2);
    expect(office.t.kid).toBe(await kidOf(k2));
    await office.t.push(await chain('dev-4', 1, 1, undefined, TENANT));
  });

  it('a till that installed the vendor revision without the removed device still follows', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    await pc.t.postRemoval(removalBy(rig, 'dev-2'));
    const k1 = newSyncKey();
    await pc.t.rekey(k1);
    // The vendor frees the phone's seat (revision 2 without it, bounded at the notice).
    const v2 = JSON.stringify(
      removeDevice(LIC, 'dev-2', vendor.secretKeyHex, rig.clock.now, { lastSeq: 0, lastHash: '' }),
    );
    const posted = await rig.send(
      new Request('https://reader.test/v1/sync/revision', {
        method: 'POST',
        headers: { 'content-length': String(v2.length) },
        body: v2,
      }),
    );
    expect(posted.status).toBe(200);
    // The tablet was off; it comes back on revision 2 and follows the handoff that carries the
    // phone's (now settled) notice.
    const tab = await till(rig, 'dev-3', k0, { licence: v2 });
    expect(await tab.t.followRekey()).toBe(1);
    expect(tab.t.kid).toBe(await kidOf(k1));
  });
});

describe("key handoff: dated by the relay's clock (#128 review S1, S3)", () => {
  it('a till whose own clock is an hour off still removes a device and changes the key', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const slow = { now: () => rig.clock.now - 3_600_000 };
    const pc = await till(rig, 'dev-1', k0, { over: slow });
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    // It has seen the relay's Date header: its relay time is right.
    expect(Math.abs(pc.t.relayNow() - rig.clock.now)).toBeLessThan(1000);
    await pc.t.postRemoval(removalBy(rig, 'dev-2'));
    const k1 = newSyncKey();
    await pc.t.rekey(k1);
    expect(pc.t.kid).toBe(await kidOf(k1));
  });

  it('a key change dated by a wrong clock is refused at the relay', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    // No Date header reaches it, and its clock is ten minutes behind.
    const noDate: CloudTransportOptions['fetch'] = async (r) => {
      const body = r.body ? new Uint8Array(await r.arrayBuffer()) : null;
      const headers = new Headers(r.headers);
      if (body) headers.set('content-length', String(body.length));
      const init: RequestInit = { method: r.method, headers };
      if (body) init.body = body as Uint8Array<ArrayBuffer>;
      const res = await rig.send(new Request(r.url, init));
      const h = new Headers(res.headers);
      h.delete('date');
      return new Response(res.body, { status: res.status, headers: h });
    };
    const pc = await till(rig, 'dev-1', k0, {
      fetch: noDate,
      over: { now: () => rig.clock.now - 10 * 60_000 },
    });
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    const err = await pc.t.rekey(newSyncKey()).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 400, code: 'invalid_request' });
    expect((err as Error).message).toMatch(/clock/);
    expect(pc.t.kid).toBe(await kidOf(k0));
  });
});

describe('key handoff: more relay limits (#128 review S5, N7)', () => {
  it('after a device sent everything and retired itself, the key still changes without it', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    const phone = await till(rig, 'dev-2', k0);
    // The broken phone retires itself at its own head (it holds the key on disk still).
    const { sig: _s, ...body } = removalBy(rig, 'dev-2');
    void _s;
    await phone.t.postRemoval(
      signRemovalNotice({ ...body, reason: 'retired', by: 'dev-2' }, device2.secretKeyHex),
    );
    const k1 = newSyncKey();
    await pc.t.rekey(k1);
    const tab = await till(rig, 'dev-3', k0);
    expect(await tab.t.followRekey()).toBe(1);
    expect(await codeOf(phone.t.followRekey())).toBe('device_removed');
    const res = await rig.send(
      await rig.req({
        path: `/v1/sync/rekey?from=${await kidOf(k0)}`,
        deviceId: 'dev-3',
        licence: LICENCE,
      }),
    );
    const msg = ((await res.json()) as { messages: RekeyMessage[] }).messages[0]!;
    expect(msg.to.map((r) => r.d).sort()).toEqual(['dev-1', 'dev-3']);
  });

  it('refuses an oversized handoff', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    const n = removalBy(rig, 'dev-2');
    await pc.t.postRemoval(n);
    // The same (valid) notice sixty times: well formed, but past the size limit.
    const inner = pc.t as unknown as {
      r: { notices: Map<string, RemovalNotice> };
      buildHandoff: (k: Uint8Array) => Promise<RekeyMessage>;
    };
    const build = inner.buildHandoff.bind(pc.t);
    inner.buildHandoff = async (k) => {
      const m = await build(k);
      const padded = { ...m, notices: Array.from({ length: 60 }, () => n) };
      const { sig: _x, ...rest } = padded;
      void _x;
      const { canonicalJson } = await import('@dawa/licensing');
      const { sha256Hex } = await import('@dawa/sync');
      const bind = await sha256Hex(`dawa-sync-rekey-v1\n${canonicalJson(rest)}`);
      return {
        ...rest,
        sig: createDeviceProof({
          deviceId: 'dev-1',
          secretKeyHex: device.secretKeyHex,
          licenceId: TENANT,
          purpose: 'dawa-sync-rekey-v1',
          nowMs: rig.clock.now,
          bind,
        }),
      };
    };
    expect(await codeOf(pc.t.rekey(newSyncKey()))).toBe('invalid_request');
    expect(pc.t.kid).toBe(await kidOf(k0));
  });

  it('keeps only the newest 16 handoffs', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const pc = await till(rig, 'dev-1', newSyncKey());
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    for (let i = 0; i < 18; i += 1) {
      // Three key changes a day at most: one a day.
      rig.clock.now += 86_400_000;
      await pc.t.rekey(newSyncKey());
    }
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    expect([...state.map.keys()].filter((k) => k.startsWith('K:'))).toHaveLength(16);
  });
});
