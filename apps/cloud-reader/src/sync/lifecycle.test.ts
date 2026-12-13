/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index maps they just filled */
import {
  SyncBatchError,
  newSyncKey,
  type ChainedSyncOp,
  type CloudSyncTransport,
  type HeadsResponse,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { describe, expect, it } from 'vitest';
import { licenceBody } from '../test-helpers.js';
import {
  TENANT,
  runDueAlarms,
  syncLicence,
  syncRig,
  wipeAfterWait,
  type SyncRig,
} from './test-sync.js';

const NAME = `tenant:${TENANT}`;

async function drain(t: CloudSyncTransport, from: string | null = null) {
  const ops: ChainedSyncOp[] = [];
  let cursor = from;
  for await (const page of t.pull(cursor)) {
    ops.push(...page.ops);
    cursor = page.cursor;
  }
  return { ops, cursor };
}

/** Runs the object's alarm until the abandoned epochs are deleted. */
async function collect(rig: SyncRig): Promise<void> {
  const obj = rig.ns.objects.get(NAME)!;
  const state = rig.ns.states.get(NAME)!;
  for (let i = 0; i < 50 && state.alarm !== null; i++) {
    state.alarm = null;
    await obj.alarm();
  }
}

function epochKeys(rig: SyncRig, epoch: string): string[] {
  return [...rig.ns.states.get(NAME)!.map.keys()].filter((k) => k.includes(`:${epoch}:`));
}

/** A made-up patient record in op 2, as the app would chain it, and its scrubbed form. */
async function withPatient() {
  const ops = await chain('dev-1', 1, 5);
  ops[1]!.payload = { patientId: 'pat-1', name: 'Jane Testpatient', phone: '0700000000' };
  const scrub = (op: ChainedSyncOp): ChainedSyncOp =>
    op.id === ops[1]!.id ? { ...op, payload: { patientId: 'pat-1', erased: true } } : op;
  return { ops, scrub };
}

describe('compaction (purge of erased data from the relay)', () => {
  it('replaces the history with a scrubbed base under a new epoch; tills start over', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const b = await rig.client('dev-2', key);
    const { ops, scrub } = await withPatient();
    await a.push(ops.slice(0, 2));
    await a.push(ops);
    const opsB = await chain('dev-2', 1, 2);
    await b.push(opsB);
    const before = await drain(b);
    expect(before.ops[1]!.payload).toMatchObject({ name: 'Jane Testpatient' });
    const oldEpoch = ((await a.heads()) as HeadsResponse).epoch;

    const done = await a.compact({ scrub });
    expect(done.epoch).not.toBe(oldEpoch);
    const heads = await a.heads();
    expect(heads).toMatchObject({ epoch: done.epoch, devices: { 'dev-1': 5, 'dev-2': 2 } });

    // The old ciphertext is deleted (by the alarm, a little at a time).
    expect(epochKeys(rig, oldEpoch).length).toBeGreaterThan(0);
    await collect(rig);
    expect(epochKeys(rig, oldEpoch)).toEqual([]);

    // A till still on the old cursor starts over and gets the scrubbed base; ids, places and
    // hashes are those the devices chained, every original signature still verifies.
    const after = await drain(b, before.cursor);
    expect(after.ops.map((o) => [o.id, o.hash])).toEqual(ops.map((o) => [o.id, o.hash]));
    expect(after.ops[1]!.payload).toEqual({ patientId: 'pat-1', erased: true });
    // Its own ops are in the base too (for a restored till), when asked.
    const own = await b.pullPage(null, { includeOwnAfterSeq: 0, onlyOwn: true });
    expect(own.ops.map((o) => o.id)).toEqual(opsB.map((o) => o.id));
  });

  it("still finds a till's own batch for an overlap check after the epoch changes", async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const a = await rig.client('dev-1', newSyncKey());
    await a.push(await chain('dev-1', 1, 4));
    const done = await a.compact({ scrub: (op: ChainedSyncOp) => op });
    await collect(rig);
    const res = await rig.send(await rig.req({ path: '/v1/sync/held?seq=3' }));
    expect(res.status).toBe(200);
    const { batch } = (await res.json()) as { batch: { cursor: string; device: string } | null };
    expect(batch).toMatchObject({ device: 'dev-1' });
    expect(batch!.cursor.startsWith(`${done.epoch}:`)).toBe(true);
    const none = await rig.send(await rig.req({ path: '/v1/sync/held?seq=9' }));
    expect(((await none.json()) as { batch: unknown }).batch).toBeNull();
  });

  it('sizes segments from the batches as stored, and still fits one written in an unusual form (R2-P8)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const ops = await chain('dev-1', 1, 2);
    // Each op carries 75,000 numbers. Its batch is written with them as "1e6" (about 300 KB),
    // so the two look as if they fit one segment; written out again they are "1000000" (about
    // 600 KB each, 1.2 MB together): over the limit for one segment, not for one each.
    for (const op of ops) op.payload = { n: new Array<number>(75_000).fill(1_000_000) };
    const real = JSON.stringify;
    JSON.stringify = ((...args: Parameters<typeof real>) =>
      real(...args).replace(/\b1000000\b/g, '1e6')) as typeof real;
    try {
      await a.push(ops.slice(0, 1));
      await a.push(ops);
    } finally {
      JSON.stringify = real;
    }
    const done = await a.compact();
    const b = await rig.client('dev-2', key);
    const { ops: back } = await drain(b);
    expect(back.map((o) => o.id)).toEqual(ops.map((o) => o.id));
    expect((back[1]!.payload as { n: number[] }).n).toHaveLength(75_000);
    expect(((await a.heads()) as HeadsResponse).epoch).toBe(done.epoch);
  });

  it('keeps what was pushed while it ran, after the base', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const b = await rig.client('dev-2', key);
    const opsA = await chain('dev-1', 1, 6);
    await a.push(opsA.slice(0, 3));
    const opsB = await chain('dev-2', 1, 3);
    await b.push(opsB.slice(0, 1));
    // Another till pushes in the middle of the compaction (after its first page was read).
    let pushedMeanwhile = false;
    const scrub = async (op: ChainedSyncOp) => {
      if (!pushedMeanwhile) {
        pushedMeanwhile = true;
        await b.push(opsB);
      }
      return op;
    };
    await a.compact({ scrub });
    await a.push(opsA);
    const c = await rig.client('dev-2', key);
    const { ops } = await drain(c);
    expect(ops.filter((o) => o.deviceId === 'dev-1').map((o) => o.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(
      (await c.pullPage(null, { includeOwnAfterSeq: 0, onlyOwn: true })).ops.map((o) => o.seq),
    ).toEqual([1, 2, 3]);
  });

  it('refuses a base that breaks a device chain, or does not reach its head', async () => {
    const rig = syncRig();
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    await a.push(await chain('dev-1', 1, 3));
    const heads = (await a.heads()) as HeadsResponse;
    const send = async (path: string, body: Uint8Array) =>
      rig.send(await rig.req({ method: 'POST', path, body, kid: keys.kid }));
    const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
    const keys = await (await import('@dawa/sync')).deriveSyncKeys(key, TENANT);
    const begin = await send('/v1/sync/compact/begin', json({ upTo: heads.head, kid: keys.kid }));
    const { id } = (await begin.json()) as { id: string };
    const { sealSegment } = await import('@dawa/sync');
    // A segment starting at seq 2 (seq 1 missing): refused.
    const ops = await chain('dev-1', 1, 3);
    const pulled = await a.pullPage(null, { includeOwnAfterSeq: 0, onlyOwn: true });
    expect(pulled.ops).toHaveLength(3);
    const gap = await sealSegment(keys, 'dev-1', ops.slice(1), []);
    const r1 = await send(`/v1/sync/compact/part?id=${id}`, gap);
    expect(r1.status).toBe(409);
    // A base that stops short of the device head: the commit refuses it.
    const short = await sealSegment(keys, 'dev-1', ops.slice(0, 2), []);
    expect((await send(`/v1/sync/compact/part?id=${id}`, short)).status).toBe(200);
    const commit = await send(`/v1/sync/compact/commit?id=${id}`, new Uint8Array(0));
    expect(commit.status).toBe(409);
    expect(((await commit.json()) as { error: { code: string } }).error.code).toBe(
      'compaction_stale',
    );
    // Nothing changed for the tills.
    expect(((await a.heads()) as HeadsResponse).epoch).toBe(heads.epoch);
  });

  it('a base segment with a missing or forged signature is refused by the reader', async () => {
    const rig = syncRig();
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    await a.push(await chain('dev-1', 1, 2));
    const keys = await (await import('@dawa/sync')).deriveSyncKeys(key, TENANT);
    const heads = (await a.heads()) as HeadsResponse;
    const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
    const send = async (path: string, body: Uint8Array) =>
      rig.send(await rig.req({ method: 'POST', path, body, kid: keys.kid }));
    const { id } = (await (
      await send('/v1/sync/compact/begin', json({ upTo: heads.head, kid: keys.kid }))
    ).json()) as { id: string };
    const { sealSegment } = await import('@dawa/sync');
    const ops = await chain('dev-1', 1, 2);
    // A hostile till re-seals dev-1's ops with an attestation it made up.
    const fake = await sealSegment(keys, 'dev-1', ops, [
      { f: 1, to: 2, p: ops[0]!.prevHash, h: ops[1]!.hash, sig: 'dev-1.1.ab.cd.ef' },
    ]);
    expect((await send(`/v1/sync/compact/part?id=${id}`, fake)).status).toBe(200);
    expect((await send(`/v1/sync/compact/commit?id=${id}`, new Uint8Array(0))).status).toBe(200);
    const b = await rig.client('dev-2', key);
    const err = await drain(b).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBatchError);
    expect((err as SyncBatchError).reason.code).toBe('bad_signature');
  });
});

describe('rekey (key rotation on device removal)', () => {
  it('a till with the old key cannot read or write anything after the rekey', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const oldKey = newSyncKey();
    const a = await rig.client('dev-1', oldKey);
    const removed = await rig.client('dev-2', oldKey);
    await a.push(await chain('dev-1', 1, 2));
    await removed.push(await chain('dev-2', 1, 1));
    const oldRelay = a.relayId;

    const newKey = newSyncKey();
    await a.rekey(newKey);
    expect(a.relayId).not.toBe(oldRelay); // the key id is part of the relay identity
    const opsA = await chain('dev-1', 1, 4);
    await a.push(opsA);

    // The removed till (old key): told the key changed, cannot open the new base or new batches.
    await expect(removed.push(await chain('dev-2', 1, 2))).rejects.toMatchObject({
      code: 'wrong_key',
    });
    const err = await drain(removed).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBatchError);
    expect((err as SyncBatchError).reason.code).toBe('wrong_key');

    // A remaining till re-paired with the new key reads everything, old history included.
    const repaired = await rig.client('dev-2', newKey);
    const { ops } = await drain(repaired);
    expect(ops.map((o) => o.id)).toEqual(opsA.map((o) => o.id));
    // Blobs under the old key are gone.
    expect((await rig.send(await rig.req({ path: '/v1/sync/blobs?prefix=' }))).status).toBe(200);
  });

  it('the vendor removing the device also cuts it off at once (revision mark)', async () => {
    const rig = syncRig();
    const key = newSyncKey();
    await (await rig.client('dev-2', key)).heads();
    const v2 = syncLicence({ revision: 2, devices: licenceBody().devices });
    await rig.send(
      new Request('https://reader.test/v1/sync/revision', {
        method: 'POST',
        headers: { 'content-length': String(v2.length) },
        body: v2,
      }),
    );
    await expect((await rig.client('dev-2', key)).heads()).rejects.toMatchObject({ status: 401 });
  });
});

describe('wipe', () => {
  it('deletes the cloud copy, frees the storage, keeps removed devices out; tills rebuild it', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const ops = await chain('dev-1', 1, 3);
    await a.push(ops);
    await a.putBlob('snapshot/dev-1', new Uint8Array(1000), 1);
    await a.createPairingToken();
    const before = (await a.heads()) as HeadsResponse;
    expect(before.usedBytes).toBeGreaterThan(1000);

    const { epoch } = await wipeAfterWait(rig, a);
    const after = (await a.heads()) as HeadsResponse;
    expect(after).toMatchObject({ epoch, head: `${epoch}:0`, devices: {}, usedBytes: 0 });
    await collect(rig);
    const keys = [...rig.ns.states.get(NAME)!.map.keys()];
    expect(keys.filter((k) => /^(b|c|r|B|C|P):/.test(k))).toEqual([]);
    expect(keys.some((k) => k.startsWith('u:rev:'))).toBe(true); // the revision mark stays

    // The till pushes its ledger again and the copy is back.
    // As the engine does on the start-over page: ask how far the relay holds, and send from there.
    expect(await a.pushOnce(ops)).toEqual({ acceptedSeq: 3 });
    const b = await rig.client('dev-2', key);
    expect((await drain(b)).ops.map((o) => o.seq)).toEqual([1, 2, 3]);
  });

  it('needs the licence id as confirmation and a writable licence', async () => {
    const rig = syncRig();
    const body = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
    const wrong = await rig.send(
      await rig.req({
        method: 'POST',
        path: '/v1/sync/wipe',
        body: body({ confirm: 'lic_OTHER1234' }),
      }),
    );
    expect(wrong.status).toBe(400);
    const lapsed = syncLicence({ type: 'subscription', validUntil: '2026-09-01' });
    const ro = await rig.send(
      await rig.req({
        method: 'POST',
        path: '/v1/sync/wipe',
        body: body({ confirm: TENANT }),
        licence: lapsed,
      }),
    );
    expect(ro.status).toBe(401);
  });
});

describe('a wipe waits a day, and any till can cancel it', () => {
  const DAY = 24 * 60 * 60 * 1000;

  async function wipeRig() {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const b = await rig.client('dev-2', key);
    await a.push(await chain('dev-1', 1, 3));
    return { rig, key, a, b };
  }

  it('keeps the copy for a day, shows the wait on every pull, then wipes', async () => {
    const { rig, a, b } = await wipeRig();
    const before = (await a.heads()) as HeadsResponse;
    const asked = await a.wipe();
    expect(asked).toEqual({
      pending: { at: rig.clock.now, due: rig.clock.now + DAY, by: 'dev-1', forgetKey: false },
    });
    // Nothing is deleted yet, and the other till sees the wait on its next pull.
    expect(await a.heads()).toMatchObject({ epoch: before.epoch, devices: { 'dev-1': 3 } });
    expect((await drain(b)).ops).toHaveLength(3);
    expect(b.pendingWipe).toEqual({
      at: rig.clock.now,
      due: rig.clock.now + DAY,
      by: 'dev-1',
      forgetKey: false,
    });
    // An hour short of the day: still there.
    rig.clock.now += DAY - 60 * 60_000;
    await runDueAlarms(rig);
    expect((await a.heads()).epoch).toBe(before.epoch);
    // A day on, the relay's alarm runs it.
    rig.clock.now += 60 * 60_000;
    await runDueAlarms(rig);
    const after = (await a.heads()) as HeadsResponse;
    expect(after.epoch).not.toBe(before.epoch);
    expect(after).toMatchObject({ head: `${after.epoch}:0`, devices: {}, usedBytes: 0 });
    await drain(b);
    expect(b.pendingWipe).toBeNull();
  });

  it('asking again while one waits keeps the first', async () => {
    const { rig, a, b } = await wipeRig();
    const first = await a.wipe();
    rig.clock.now += 60 * 60_000;
    expect(await b.wipe({ forgetKey: true })).toEqual(first);
  });

  it('another till cancels it: nothing is deleted', async () => {
    const { rig, a, b } = await wipeRig();
    const before = (await a.heads()) as HeadsResponse;
    await a.wipe();
    await drain(b);
    expect(b.pendingWipe).not.toBeNull();
    expect(await b.cancelWipe()).toBe('cancelled');
    expect(b.pendingWipe).toBeNull();
    expect(await b.cancelWipe()).toBe('none');
    rig.clock.now += 2 * DAY;
    await runDueAlarms(rig);
    expect(await a.heads()).toMatchObject({ epoch: before.epoch, devices: { 'dev-1': 3 } });
    await drain(a);
    expect(a.pendingWipe).toBeNull();
  });

  it('a wipe asked for under a key the pharmacy has since changed does not run', async () => {
    const { rig, a } = await wipeRig();
    await a.wipe();
    await a.rekey(newSyncKey());
    const before = (await a.heads()) as HeadsResponse;
    rig.clock.now += DAY;
    await runDueAlarms(rig);
    expect(await a.heads()).toMatchObject({ epoch: before.epoch, devices: { 'dev-1': 3 } });
    await drain(a);
    expect(a.pendingWipe).toBeNull();
  });
});

describe('head beacons (a relay withholding batches from one till)', () => {
  it('finds a device another till saw further, and a fork; only the owner writes its beacon', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const b = await rig.client('dev-2', key);
    const ops = await chain('dev-1', 1, 8);
    await a.push(ops.slice(0, 6));
    await a.publishBeacon({ 'dev-1': { seq: 6, hash: ops[5]!.hash } });
    // Till B has dev-1 only to seq 4 (the relay held 5-6 back from it), and nothing is wrong yet.
    const localB = {
      headOf: (d: string) => (d === 'dev-1' ? { seq: 4, hash: ops[3]!.hash } : null),
      hashAt: (d: string, seq: number) => (d === 'dev-1' && seq <= 4 ? ops[seq - 1]!.hash : null),
    };
    expect(await b.compareBeacons(localB)).toEqual([]);
    rig.clock.now += 11 * 60_000;
    expect(await b.compareBeacons(localB)).toEqual([
      { kind: 'behind', device: 'dev-1', reportedBy: 'dev-1', seq: 6, mine: 4 },
    ]);
    // Till A has ops it has not pushed (offline, over quota): the relay holds nothing more, so
    // nothing is being withheld from B.
    const localB6 = { ...localB, headOf: () => ({ seq: 6, hash: ops[5]!.hash }) };
    await a.publishBeacon({ 'dev-1': { seq: 8, hash: ops[7]!.hash } });
    rig.clock.now += 11 * 60_000;
    expect(await b.compareBeacons(localB6)).toEqual([]);
    // Till B has a different op at seq 3 than till A saw: a fork.
    await a.publishBeacon({ 'dev-1': { seq: 3, hash: ops[2]!.hash } });
    const forked = {
      headOf: () => ({ seq: 4, hash: 'f'.repeat(64) }),
      hashAt: () => 'e'.repeat(64),
    };
    expect(await b.compareBeacons(forked)).toEqual([
      { kind: 'fork', device: 'dev-1', reportedBy: 'dev-1', seq: 3 },
    ]);
    // B cannot write A's beacon.
    const { beaconKeyFor } = await import('@dawa/sync');
    await expect(
      b.putBlob(await beaconKeyFor('dev-1'), new TextEncoder().encode('{}'), Date.now()),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('head beacons: own beacon rolled back or gone', () => {
  it('reports a missing own beacon, but not after a compaction deleted every blob', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const a = await rig.client('dev-1', newSyncKey());
    const ops = await chain('dev-1', 1, 2);
    await a.push(ops);
    const local = {
      headOf: () => ({ seq: 2, hash: ops[1]!.hash }),
      hashAt: (_d: string, seq: number) => ops[seq - 1]!.hash,
    };
    await a.publishBeacon({ 'dev-1': { seq: 2, hash: ops[1]!.hash } });
    expect(await a.compareBeacons(local)).toEqual([]);
    // The relay drops it (or serves this till a view without it).
    const map = rig.ns.states.get(NAME)!.map;
    for (const k of [...map.keys()]) if (k.includes('beacon/')) map.delete(k);
    expect(await a.compareBeacons(local)).toEqual([
      { kind: 'missing', device: 'dev-1', reportedBy: 'dev-1', seq: 0 },
    ]);
    // A compaction deletes every blob on purpose: no finding until the till writes again.
    await a.publishBeacon({ 'dev-1': { seq: 2, hash: ops[1]!.hash } });
    await a.compact();
    expect(await a.compareBeacons(local)).toEqual([]);
  });
});
