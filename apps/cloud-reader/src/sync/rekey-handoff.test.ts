/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  canonicalJson,
  createDeviceProof,
  deviceKeyAgreement,
  generateDeviceKeyPair,
  sha256Hex,
  removeDevice,
  signRemovalNotice,
  type Licence,
  type RemovalNotice,
} from '@dawa/licensing';
import {
  ClockSkewError,
  KEY_REMOVALS_STATE,
  RekeyRefusedError,
  SyncHttpError,
  buildRekey,
  deriveSyncKeys,
  memoryStateStore,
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
import { REKEYS_PER_DAY } from './core.js';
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
  wipeAfterWait,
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
function lyingFetch(rig: SyncRig, rewrite: Rewrite): (r: Request) => Promise<Response> {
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
    /** Pass the licence's `removed` list as bounds, as the app does. */
    bounds?: boolean;
  } = {},
): Promise<Till> {
  const stored: Uint8Array[] = [];
  const over = { ...(opts.over ?? {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) };
  const t = await rig.client(id, key, opts.licence ?? LICENCE, over, {
    keyAgreement: (eph) => Promise.resolve(deviceKeyAgreement(SECRETS[id]!, eph)),
    onRekey: (k) => void stored.push(new Uint8Array(k)),
    ...(opts.notices ? { savedNotices: opts.notices } : {}),
    ...(opts.bounds
      ? { removedBounds: (JSON.parse(opts.licence ?? LICENCE) as Licence).removed ?? [] }
      : {}),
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
    // A key from pairing: what came before it is not known.
    expect(await pc.t.keyRemovals()).toBeNull();
    const k1 = await removeAndRekey(rig, pc, k0);
    expect(pc.t.kid).toBe(await kidOf(k1));
    expect(toB64u(pc.stored[0]!)).toBe(toB64u(k1));
    // The removals the new key's handoff carried (#131 M1: a removal it carried costs no second
    // key change): the phone's.
    const removed = (h: string[] | null) => h?.map((x) => x.split('|')[0]).sort();
    expect(removed(await pc.t.keyRemovals())).toEqual(['dev-2']);

    // The tablet is told the key changed, follows the handoff and carries on.
    const opsT = await chain('dev-3', 1, 2, undefined, TENANT);
    expect(await codeOf(tab.t.push(opsT))).toBe('wrong_key');
    expect(await tab.t.followRekey()).toBe(1);
    expect(tab.t.kid).toBe(await kidOf(k1));
    expect(toB64u(tab.stored[0]!)).toBe(toB64u(k1));
    expect(tab.t.retiredKids).toEqual([await kidOf(k0)]);
    expect(removed(await tab.t.keyRemovals())).toEqual(['dev-2']);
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

  it('the removals kept are only ever the current key’s, in one row (#131 review N1)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const state = memoryStateStore();
    const pc = await till(rig, 'dev-1', k0, { over: { state } });
    await removeAndRekey(rig, pc, k0);
    expect((await pc.t.keyRemovals())?.map((k) => k.split('|')[0])).toEqual(['dev-2']);
    // The same device paired again by QR with another key keeps its stored state: it knows
    // nothing of that key, whatever the row says of the last one.
    const repaired = await till(rig, 'dev-1', newSyncKey(), { over: { state } });
    expect(await repaired.t.keyRemovals()).toBeNull();
    expect([...state.data.keys()].filter((k) => k.includes('keyRemovals'))).toEqual([
      KEY_REMOVALS_STATE,
    ]);
  });

  it('past the day’s key changes the relay says so before the history is read (#131 review M2)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await pc.t.push(await chain('dev-1', 1, 50, undefined, TENANT));
    for (let i = 0; i < REKEYS_PER_DAY; i += 1) await pc.t.rekey(newSyncKey());
    rig.h.logs.length = 0;
    const kid = pc.t.kid;
    const refused = await pc.t.rekey(newSyncKey()).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SyncHttpError);
    expect((refused as SyncHttpError).code).toBe('daily_limit');
    // Not a passing problem: it continues tomorrow.
    expect((refused as SyncHttpError).retryable).toBe(false);
    // One cheap call, and nothing pulled, sealed or begun.
    expect(rig.h.logs.map((l) => l.sync)).toEqual(['compact-begin']);
    expect(pc.t.kid).toBe(kid);
    // The checks counted nothing: tomorrow it goes through.
    rig.clock.now += 24 * 3600_000;
    await pc.t.rekey(newSyncKey());
    expect(pc.t.kid).not.toBe(kid);
  });

  it('keeps only removals it verified, never one a handoff carried that it cannot check (#131 review S5)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    await pc.t.postRemoval(phoneGone());
    // A listed device signs a handoff that hands the tablet the key, and carries a "removal" of
    // the tablet signed by a key no licence lists (the till skips it as settled).
    const stranger = generateDeviceKeyPair();
    const fake = signRemovalNotice(
      {
        v: 1,
        licenceId: TENANT,
        deviceId: 'dev-3',
        pubKey: device3.publicKeyHex,
        lastSeq: 0,
        lastHash: '',
        reason: 'lost',
        by: 'dev-9',
        at: new Date(rig.clock.now).toISOString(),
      },
      stranger.secretKeyHex,
    );
    const honest = await buildRekey({
      licenceId: TENANT,
      devices: LIC.devices,
      by: 'dev-1',
      oldKid: await kidOf(k0),
      newKey: newSyncKey(),
      nowMs: rig.clock.now,
      notices: [phoneGone()],
      removed: () => false,
      signer: (purpose, bind) =>
        Promise.resolve(
          createDeviceProof({
            deviceId: 'dev-1',
            secretKeyHex: device.secretKeyHex,
            licenceId: TENANT,
            purpose,
            nowMs: rig.clock.now,
            bind,
          }),
        ),
    });
    expect(honest.to.map((r) => r.d)).toEqual(['dev-1', 'dev-3']);
    const { sig: _sig, ...body } = { ...honest, notices: [...honest.notices, fake] };
    void _sig;
    const forged: RekeyMessage = {
      ...body,
      sig: createDeviceProof({
        deviceId: 'dev-1',
        secretKeyHex: device.secretKeyHex,
        licenceId: TENANT,
        purpose: 'dawa-sync-rekey-v1',
        nowMs: rig.clock.now,
        bind: sha256Hex(`dawa-sync-rekey-v1\n${canonicalJson(body)}`),
      }),
    };
    const serve = lyingFetch(rig, (path, json) =>
      path.endsWith('/rekey') ? { messages: [forged] } : json,
    );
    const tab = await till(rig, 'dev-3', k0, { fetch: serve, notices: [phoneGone()] });
    expect(await tab.t.followRekey()).toBe(1);
    // The phone's removal (verified) is kept; the tablet's "removal" is not: the key was
    // handed to it, and a later retirement of the tablet is still owed its key change.
    expect((await tab.t.keyRemovals())?.map((k) => k.split('|')[0])).toEqual(['dev-2']);
  });

  it('a till paired by QR inherits what the pairing device knew of the key, as far as it verifies it (#131 review S4)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    const k1 = await removeAndRekey(rig, pc, k0);
    const known = (await pc.t.keyRemovals()) ?? [];
    expect(known.map((k) => k.split('|')[0])).toEqual(['dev-2']);
    // The tablet is paired by QR with the new key: it knows nothing of it yet...
    const tab = await till(rig, 'dev-3', k1, { notices: [phoneGone()] });
    expect(await tab.t.keyRemovals()).toBeNull();
    // ...and inherits the PC's word, with one entry it cannot verify: only the phone counts.
    await tab.t.inheritKeyRemovals([...known, `dev-9|${'e'.repeat(64)}`]);
    expect((await tab.t.keyRemovals())?.map((k) => k.split('|')[0])).toEqual(['dev-2']);
    // Without the phone's notice it counts nothing.
    const blind = await till(rig, 'dev-3', k1);
    await blind.t.inheritKeyRemovals(known);
    expect(await blind.t.keyRemovals()).toEqual([]);
    // What a till learned of its key itself is never replaced by a pairing code.
    await pc.t.inheritKeyRemovals([]);
    expect((await pc.t.keyRemovals())?.map((k) => k.split('|')[0])).toEqual(['dev-2']);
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

describe('removal notices signed by a device known to be removed (hardening)', () => {
  /** The PC retires itself; a notice "by the PC" removing the tablet (a removed key can sign). */
  const pcRetired = (at: number) =>
    signRemovalNotice(
      {
        v: 1,
        licenceId: TENANT,
        deviceId: 'dev-1',
        pubKey: device.publicKeyHex,
        lastSeq: 0,
        lastHash: '',
        reason: 'retired',
        by: 'dev-1',
        at: new Date(at).toISOString(),
      },
      device.secretKeyHex,
    );
  const tabByPc = (at: number) =>
    signRemovalNotice(
      {
        v: 1,
        licenceId: TENANT,
        deviceId: 'dev-3',
        pubKey: device3.publicKeyHex,
        lastSeq: 0,
        lastHash: '',
        reason: 'lost',
        by: 'dev-1',
        at: new Date(at).toISOString(),
      },
      device.secretKeyHex,
    );
  const held = (t: CloudSyncTransport) =>
    t
      .removalNotices()
      .map((n) => n.deviceId)
      .sort();

  it('a notice by a device this till knows was removed is ignored, wherever the relay puts it', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const now = rig.clock.now;
    const k0 = newSyncKey();
    // Known before.
    const a = await till(rig, 'dev-2', k0);
    await a.t.applyRemovalNotices([pcRetired(now)]);
    await a.t.applyRemovalNotices([tabByPc(now)]);
    expect(held(a.t)).toEqual(['dev-1']);
    expect(a.t.noticesSignedByRemoved).toBe(1);
    // In the same page, before or after the removal: the relay's order proves nothing.
    for (const page of [
      [tabByPc(now), pcRetired(now)],
      [pcRetired(now), tabByPc(now)],
    ]) {
      const b = await till(rig, 'dev-2', k0);
      await b.t.applyRemovalNotices(page);
      expect(held(b.t)).toEqual(['dev-1']);
    }
    // Held before the signer's removal was known: kept.
    const c = await till(rig, 'dev-2', k0);
    await c.t.applyRemovalNotices([tabByPc(now)]);
    await c.t.applyRemovalNotices([pcRetired(now)]);
    expect(held(c.t)).toEqual(['dev-1', 'dev-3']);
  });

  it('kept notices are judged in the order this till took them', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const now = rig.clock.now;
    const k0 = newSyncKey();
    const first = await till(rig, 'dev-2', k0, { notices: [tabByPc(now), pcRetired(now)] });
    expect(held(first.t)).toEqual(['dev-1', 'dev-3']);
    const after = await till(rig, 'dev-2', k0, { notices: [pcRetired(now), tabByPc(now)] });
    expect(held(after.t)).toEqual(['dev-1']);
  });
});

describe('a followed chain and notices of a removed signer (#135 review M1)', () => {
  const lic4 = () => JSON.parse(LICENCE4) as Licence;
  const notice = (by: Id, target: Id, at: number) =>
    signRemovalNotice(
      {
        v: 1,
        licenceId: TENANT,
        deviceId: target,
        pubKey: lic4().devices.find((d) => d.deviceId === target)!.pubKey,
        lastSeq: 0,
        lastHash: '',
        reason: 'lost',
        by,
        at: new Date(at).toISOString(),
      },
      SECRETS[by]!,
    );
  const link = (by: Id, oldKid: string, notices: RemovalNotice[], at: number) =>
    buildRekey({
      licenceId: TENANT,
      devices: lic4().devices,
      by,
      oldKid,
      newKey: newSyncKey(),
      nowMs: at,
      notices,
      removed: () => false,
      signer: (purpose, bind) =>
        Promise.resolve(
          createDeviceProof({
            deviceId: by,
            secretKeyHex: SECRETS[by]!,
            licenceId: TENANT,
            purpose,
            nowMs: at,
            bind,
          }),
        ),
    });
  /** Till D (offline throughout) knows B was removed, then follows `chain` as served. */
  async function follow(rig: SyncRig, k0: Uint8Array, chain: RekeyMessage[], bGone: RemovalNotice) {
    const serve = lyingFetch(rig, (path, json) =>
      path.endsWith('/rekey') ? { messages: chain } : json,
    );
    const d = await till(rig, 'dev-4', k0, { licence: LICENCE4, fetch: serve, notices: [bGone] });
    const followed = await codeOf(d.t.followRekey());
    return {
      followed,
      held: d.t
        .removalNotices()
        .map((n) => n.deviceId)
        .sort(),
      t: d.t,
    };
  }

  it('B’s removal of C, carried by A before A removed B: D follows and takes it', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const now = rig.clock.now;
    const k0 = newSyncKey();
    const cByB = notice('dev-2', 'dev-3', now);
    const bByA = notice('dev-1', 'dev-2', now + 60_000);
    // A held B's removal of C and changed the key (L1); then A removed B and changed it (L2).
    const l1 = await link('dev-1', await kidOf(k0), [cByB], now);
    const l2 = await link('dev-1', l1.newKid, [cByB, bByA], now + 60_000);
    const d = await follow(rig, k0, [l1, l2], bByA);
    expect(d.followed).toBe('ok');
    expect(d.held).toEqual(['dev-2', 'dev-3']);
  });

  it('B’s own link carrying B’s removal of C, after B was removed: D ignores it', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const now = rig.clock.now;
    const k0 = newSyncKey();
    const cByB = notice('dev-2', 'dev-3', now + 120_000);
    const bByA = notice('dev-1', 'dev-2', now);
    // A relay that checks nothing serves B's link (made after its removal), then A's.
    const l1 = await link('dev-2', await kidOf(k0), [cByB], now + 120_000);
    expect(l1.to.map((r) => r.d)).not.toContain('dev-3');
    const l2 = await link('dev-1', l1.newKid, [bByA], now + 180_000);
    expect(l2.to.map((r) => r.d)).toContain('dev-3');
    const d = await follow(rig, k0, [l1, l2], bByA);
    // D ends on A's key, and C is not bounded on B's word.
    expect(d.followed).toBe('ok');
    expect(d.t.kid).toBe(l2.newKid);
    expect(d.held).toEqual(['dev-2']);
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
    await wipeAfterWait(rig, pc.t, { forgetKey: true });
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
/** The PC's notice removing `target` (lost), dated `at`. */
const removalAt = (at: number, target: 'dev-2' | 'dev-3') =>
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
      at: new Date(at).toISOString(),
    },
    device.secretKeyHex,
  );

/** Sends through the Worker with the length a real client sends on the wire. */
const viaRig = (rig: SyncRig) => async (r: Request) => {
  const body = r.body ? new Uint8Array(await r.arrayBuffer()) : null;
  const headers = new Headers(r.headers);
  if (body) headers.set('content-length', String(body.length));
  const init: RequestInit = { method: r.method, headers };
  if (body) init.body = body as Uint8Array<ArrayBuffer>;
  return rig.send(new Request(r.url, init));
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
  for (const skew of [-30, 30]) {
    it(`a till whose own clock is ${String(skew)} minutes off still removes and changes the key`, async () => {
      const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
      const k0 = newSyncKey();
      const off = { now: () => rig.clock.now + skew * 60_000 };
      const pc = await till(rig, 'dev-1', k0, { over: off });
      await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
      // It has seen the relay's Date header: its relay time is right.
      expect(Math.abs(pc.t.relayNow() - rig.clock.now)).toBeLessThan(1000);
      await pc.t.postRemoval(removalAt(pc.t.relayNow(), 'dev-2'));
      const k1 = newSyncKey();
      await pc.t.rekey(k1);
      expect(pc.t.kid).toBe(await kidOf(k1));
    });
  }

  it('a lying relay dating the PC three days back gets nothing signed, and the phone no key (#128 M2)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const back =
      (ms: number): CloudTransportOptions['fetch'] =>
      async (r) => {
        const res = await viaRig(rig)(r);
        const h = new Headers(res.headers);
        h.set('date', new Date(rig.clock.now - ms).toUTCString());
        return new Response(res.body, { status: res.status, headers: h });
      };
    // The phone was activated on 12-01; the relay says it is three days earlier than it is.
    const pc = await till(rig, 'dev-1', k0, { fetch: back(3 * 86_400_000) });
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    // Nothing is dated by that clock: the owner is told to check the date and time.
    expect(() => pc.t.relayNow()).toThrow(ClockSkewError);
    expect(() => pc.t.relayNow()).toThrow(/date and time/);
    await expect(pc.t.rekey(newSyncKey())).rejects.toBeInstanceOf(ClockSkewError);
    // A notice dated that far back (superseded: before the phone was added) is never sent...
    // (Refused on this device, before anything is sent: not the relay's refusal.)
    const sent = await pc.t
      .postRemoval(removalAt(Date.UTC(2026, 10, 28), 'dev-2'))
      .catch((e: unknown) => e);
    expect(sent).toBeInstanceOf(Error);
    expect(sent).not.toBeInstanceOf(SyncHttpError);
    expect((sent as Error).message).toMatch(/dated before the device was added/);
    // ...and the phone is never a recipient of this PC's handoff, whatever the notice's fate.
    const honest = await till(rig, 'dev-1', k0);
    const inner = honest.t as unknown as { r: { signedRemovals: Set<string> } };
    inner.r.signedRemovals = (
      pc.t as unknown as { r: { signedRemovals: Set<string> } }
    ).r.signedRemovals;
    // The relay holds no removal of the phone, so it refuses a handoff without it: no key moves.
    await expect(honest.t.rekey(newSyncKey())).rejects.toMatchObject({ code: 'handoff_coverage' });
    const state = rig.ns.states.get(`tenant:${TENANT}`)!;
    expect([...state.map.keys()].filter((k) => k.startsWith('K:'))).toEqual([]);
    // Hours back is refused too (a backdated handoff could include a removed device).
    const hours = await till(rig, 'dev-1', k0, { fetch: back(3 * 3_600_000) });
    await hours.t.heads();
    await expect(hours.t.rekey(newSyncKey())).rejects.toBeInstanceOf(ClockSkewError);
  });

  it('a removal that reaches the relay during the key change: the change runs again without it (S6)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    // A second owner device (the same PC id, another tab) removes the tablet just as this one
    // commits its key change: the relay refuses the handoff that still lists the tablet.
    const other = await till(rig, 'dev-1', k0);
    let raced = false;
    const racing: CloudTransportOptions['fetch'] = async (r) => {
      if (!raced && new URL(r.url).pathname.endsWith('/compact/commit')) {
        raced = true;
        await other.t.postRemoval(removalBy(rig, 'dev-3'));
      }
      return viaRig(rig)(r);
    };
    const pc = await till(rig, 'dev-1', k0, { fetch: racing });
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    const k1 = newSyncKey();
    await pc.t.rekey(k1);
    expect(raced).toBe(true);
    expect(pc.t.kid).toBe(await kidOf(k1));
    const res = await rig.send(
      await rig.req({ path: `/v1/sync/rekey?from=${await kidOf(k0)}`, licence: LICENCE }),
    );
    const msg = ((await res.json()) as { messages: RekeyMessage[] }).messages[0]!;
    expect(msg.to.map((r) => r.d).sort()).toEqual(['dev-1', 'dev-2']);
  });

  it('a till does not take a removal notice dated more than a day ahead (#128 review S7)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const ahead = removalAt(rig.clock.now + 2 * 86_400_000, 'dev-2');
    const tab = await till(rig, 'dev-3', newSyncKey(), { notices: [ahead] });
    expect(tab.t.removalNotices()).toEqual([]);
    const fine = removalAt(rig.clock.now + 60 * 60_000, 'dev-2');
    const tab2 = await till(rig, 'dev-3', newSyncKey(), { notices: [fine] });
    expect(tab2.t.removalNotices()).toHaveLength(1);
  });

  it('a handoff to a device whose removal the relay hid is never followed, however dated (#128 M3)', async () => {
    // P never saw the tablet's removal (the relay hid it) and handed the key to the tablet; the
    // relay serves that handoff dated ten minutes, or two hours, back. A till that holds the
    // removal does not take it: the chain would end on a key the tablet holds. No clock decides.
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0);
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    const tabletGone = removalAt(rig.clock.now, 'dev-3');
    for (const back of [10 * 60_000, 2 * 3_600_000]) {
      const backdated = await buildRekey({
        licenceId: TENANT,
        devices: LIC.devices,
        by: 'dev-1',
        oldKid: await kidOf(k0),
        newKey: newSyncKey(),
        nowMs: rig.clock.now - back,
        notices: [],
        removed: () => false,
        signer: (purpose, bind) =>
          Promise.resolve(
            createDeviceProof({
              deviceId: 'dev-1',
              secretKeyHex: device.secretKeyHex,
              licenceId: TENANT,
              purpose,
              nowMs: rig.clock.now,
              bind,
            }),
          ),
      });
      expect(backdated.to.map((r) => r.d).sort()).toEqual(['dev-1', 'dev-2', 'dev-3']);
      const serve = lyingFetch(rig, (path, json) =>
        path.endsWith('/rekey') ? { messages: [backdated] } : json,
      );
      const phone = await till(rig, 'dev-2', k0, { fetch: serve, notices: [tabletGone] });
      expect(await codeOf(phone.t.followRekey())).toBe('chain_incomplete');
      expect(phone.stored).toEqual([]);
      expect(phone.t.kid).toBe(await kidOf(k0));
    }
  });

  it('two removals minutes apart: a till that pulls the second first ends on the final key (#128 M3)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0, { licence: LICENCE4 });
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    // The back office is online but between polls.
    const office = await till(rig, 'dev-4', k0, { licence: LICENCE4 });
    await pc.t.postRemoval(removalBy(rig, 'dev-2'));
    await pc.t.rekey(newSyncKey());
    rig.clock.now += 2 * 60_000;
    await pc.t.postRemoval(removalBy(rig, 'dev-3'));
    const k2 = newSyncKey();
    await pc.t.rekey(k2);
    // Its next pull brings the tablet's removal before it follows the first handoff.
    expect(await codeOf(drain(office.t))).toMatch(/different sync key/);
    expect(
      office.t
        .removalNotices()
        .map((n) => n.deviceId)
        .sort(),
    ).toEqual(['dev-2', 'dev-3']);
    expect(await office.t.followRekey()).toBe(2);
    expect(office.t.kid).toBe(await kidOf(k2));
  });

  it('two removals minutes apart, then the vendor drops the tablet: a till offline throughout installs that revision first and still follows (#128 M4)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0, { licence: LICENCE4 });
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    await pc.t.postRemoval(removalBy(rig, 'dev-2'));
    const k1 = newSyncKey();
    await pc.t.rekey(k1);
    rig.clock.now += 2 * 60_000;
    await pc.t.postRemoval(removalBy(rig, 'dev-3'));
    const k2 = newSyncKey();
    await pc.t.rekey(k2);
    // The vendor's queue: the next revision drops the tablet, and the one after drops the phone
    // too. The relay takes each as the newest.
    const noBound = { lastSeq: 0, lastHash: '' };
    const lic4 = JSON.parse(LICENCE4) as Licence;
    const dropTab = removeDevice(lic4, 'dev-3', vendor.secretKeyHex, rig.clock.now, noBound);
    const dropBoth = removeDevice(dropTab, 'dev-2', vendor.secretKeyHex, rig.clock.now, noBound);
    for (const rev of [dropTab, dropBoth]) {
      const body = JSON.stringify(rev);
      const posted = await rig.send(
        new Request('https://reader.test/v1/sync/revision', {
          method: 'POST',
          headers: { 'content-length': String(body.length) },
          body,
        }),
      );
      expect(posted.status).toBe(200);
      // The back office was off throughout: it comes back on this revision, holding no notice
      // (with the revision's bounds or not), and follows both handoffs to the final key.
      for (const bounds of [false, true]) {
        const office = await till(rig, 'dev-4', k0, { licence: body, bounds });
        expect(await office.t.followRekey()).toBe(2);
        expect(office.t.kid).toBe(await kidOf(k2));
      }
    }
    // The same till on the newest revision, served only the first handoff (which gave the tablet the
    // key), switches nothing: the final key must leave every removed device out.
    const cut = lyingFetch(rig, (path, json) =>
      path.endsWith('/rekey') ? { messages: (json.messages as unknown[]).slice(0, 1) } : json,
    );
    const misled = await till(rig, 'dev-4', k0, {
      licence: JSON.stringify(dropBoth),
      bounds: true,
      fetch: async (r) => {
        // Never anything past the first handoff.
        if (new URL(r.url).pathname.endsWith('/rekey') && !r.url.includes(await kidOf(k0))) {
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return cut(r);
      },
    });
    expect(await codeOf(misled.t.followRekey())).toBe('chain_incomplete');
    expect(misled.t.kid).toBe(await kidOf(k0));
    expect(misled.stored).toEqual([]);
  });

  it('a chain the relay cuts short is not followed, and nobody is locked out (#128 M3)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const k0 = newSyncKey();
    const pc = await till(rig, 'dev-1', k0, { licence: LICENCE4 });
    await pc.t.push(await chain('dev-1', 1, 1, undefined, TENANT));
    await pc.t.postRemoval(removalBy(rig, 'dev-2'));
    await pc.t.rekey(newSyncKey());
    rig.clock.now += 2 * 60_000;
    const tabletGone = removalBy(rig, 'dev-3');
    await pc.t.postRemoval(tabletGone);
    const k2 = newSyncKey();
    await pc.t.rekey(k2);
    // The relay serves only the first handoff (which still gives the tablet the key).
    const first = lyingFetch(rig, (path, json) =>
      path.endsWith('/rekey') ? { messages: (json.messages as unknown[]).slice(0, 1) } : json,
    );
    // (one message at a time is still followed when nothing in it is known removed: above)
    const office = await till(rig, 'dev-4', k0, {
      licence: LICENCE4,
      fetch: async (r) => {
        // Never anything past the first handoff.
        if (new URL(r.url).pathname.endsWith('/rekey') && !r.url.includes(await kidOf(k0))) {
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return first(r);
      },
      notices: [tabletGone],
    });
    expect(await codeOf(office.t.followRekey())).toBe('chain_incomplete');
    expect(office.t.kid).toBe(await kidOf(k0));
    expect(office.stored).toEqual([]);
    // With the whole chain served it ends on the final key: nobody had to pair again.
    const honest = await till(rig, 'dev-4', k0, { licence: LICENCE4, notices: [tabletGone] });
    expect(await honest.t.followRekey()).toBe(2);
    expect(honest.t.kid).toBe(await kidOf(k2));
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
    // Eighteen real key changes (each a compaction, signed and wrapped): about 5 s on a CI runner.
  }, 30_000);
});
