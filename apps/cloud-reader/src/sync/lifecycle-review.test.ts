/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index maps they just filled */
import { keyIdOf, signLicence, TEST_LICENCE_ID, TEST_PUBLIC_KEY_HEX } from '@dawa/licensing';
import { testSecretKeyHex } from '@dawa/licensing/test-issuer';
import {
  SyncHttpError,
  deriveSyncKeys,
  newSyncKey,
  sealSegment,
  type ChainedSyncOp,
  type CloudSyncTransport,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { describe, expect, it } from 'vitest';
import { licenceBody } from '../test-helpers.js';
import { COMPACT_BEGINS_PER_DAY, REKEY_LEASE_MS } from './core.js';
import { TENANT, syncRig, wipeAfterWait, type SyncRig } from './test-sync.js';

/** Review round 1 of the relay lifecycle (PR #92): budgets, the rekey lease, keys, erasures. */

const NAME = `tenant:${TENANT}`;
const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

function meta(rig: SyncRig, name = NAME): Record<string, unknown> {
  return rig.ns.states.get(name)!.map.get('m') as Record<string, unknown>;
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return e instanceof SyncHttpError ? e.code : String(e);
  }
}

/** Direct compaction calls, as a hostile or buggy till could make them. */
function raw(rig: SyncRig, kid: string, deviceId: 'dev-1' | 'dev-2' = 'dev-1') {
  const post = async (path: string, body: Uint8Array) =>
    rig.send(await rig.req({ method: 'POST', path, body, kid, deviceId }));
  return {
    begin: async (newKid = kid) => {
      const r = await post('/v1/sync/compact/begin', json({ kid: newKid }));
      return {
        status: r.status,
        body: (await r.json()) as { id?: string; error?: { code: string } },
      };
    },
    part: (id: string, bytes: Uint8Array) => post(`/v1/sync/compact/part?id=${id}`, bytes),
    commit: (id: string, erased: unknown[] = []) =>
      post(`/v1/sync/compact/commit?id=${id}`, json({ erased })),
    wipe: (extra: Record<string, unknown> = {}) =>
      post('/v1/sync/wipe', json({ confirm: TENANT, ...extra })),
  };
}

/** A made-up op with a large payload, so a few fill a part. */
async function bigOps(device: string, n: number, bytes: number): Promise<ChainedSyncOp[]> {
  const ops = await chain(device, 1, n);
  for (const op of ops) op.payload = { blob: 'x'.repeat(bytes) };
  return ops;
}

describe('compaction budget (review MUST 1)', () => {
  it('counts every base byte against a daily allowance, across begins', async () => {
    // A 1 MB pharmacy: a base may be at most 1 MB and a day allows three (3 MB).
    const rig = syncRig({ SYNC_TENANT_MAX_MB: '1', SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    // A base holds only what the relay holds: dev-1 up to seq 6.
    await a.push(await chain('dev-1', 1, 6));
    const keys = await deriveSyncKeys(key, TENANT);
    const t = raw(rig, keys.kid);
    const ops = await bigOps('dev-1', 3, 290_000);
    const part = await sealSegment(keys, 'dev-1', ops, []);
    expect(part.length).toBeGreaterThan(800_000);
    // Three rounds of begin + a 0.9 MB part fit; a fourth is refused, however often it begins.
    for (let i = 0; i < 3; i++) {
      const { body } = await t.begin();
      expect((await t.part(body.id!, part)).status).toBe(200);
    }
    const { body } = await t.begin();
    const over = await t.part(body.id!, part);
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe('quota_exceeded');
    // Tomorrow: a new allowance, but one base may not grow past what the pharmacy may store.
    rig.clock.now += 24 * 3600_000;
    const next = (await t.begin()).body.id!;
    expect((await t.part(next, part)).status).toBe(200);
    const tail = await bigOps('dev-1', 6, 290_000);
    const second = await sealSegment(keys, 'dev-1', tail.slice(3), []);
    const r = await t.part(next, second);
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: { message: string } }).error.message).toMatch(
      /larger than what the pharmacy stores/,
    );
  });

  it('allows a few compactions a day, then waits for tomorrow', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    await a.push(await chain('dev-1', 1, 1));
    const t = raw(rig, (await deriveSyncKeys(key, TENANT)).kid);
    for (let i = 0; i < COMPACT_BEGINS_PER_DAY; i++) expect((await t.begin()).status).toBe(200);
    const no = await t.begin();
    expect(no.status).toBe(429);
    expect(no.body.error?.code).toBe('daily_limit');
    // An abandoned begin that wrote nothing leaves nothing for the garbage collector.
    expect(meta(rig).garbage ?? []).toEqual([]);
    rig.clock.now += 24 * 3600_000;
    expect((await t.begin()).status).toBe(200);
    // A real compaction still works the next day.
    rig.clock.now += REKEY_LEASE_MS + 1;
    await expect(a.compact()).resolves.toMatchObject({ epoch: expect.any(String) as string });
  });

  it('leaves another till’s live compaction alone (retryable), and answers a retried commit', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    await a.push(await chain('dev-1', 1, 2));
    const kid = (await deriveSyncKeys(key, TENANT)).kid;
    const one = raw(rig, kid, 'dev-1');
    const two = raw(rig, kid, 'dev-2');
    const first = await one.begin();
    const busy = await two.begin();
    expect(busy.status).toBe(409);
    expect(busy.body.error?.code).toBe('compaction_busy');
    expect(new SyncHttpError(409, 'compaction_busy', '').retryable).toBe(true);
    // The same till may start over; once the first goes quiet, another till may take over.
    rig.clock.now += REKEY_LEASE_MS + 1;
    expect(first.status).toBe(200);
    expect((await two.begin()).status).toBe(200);
    // A lost reply to the commit: the retry gets the same answer, not "start again".
    rig.clock.now += REKEY_LEASE_MS + 1;
    const done = await a.compact();
    const id = (meta(rig).lastCommit as { id: string }).id;
    const again = await one.commit(id);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(done);
  });
});

describe('rekey under a till that keeps pushing (review MUST 2)', () => {
  it('holds old-key writes back while it runs, so the rekey finishes first time', async () => {
    const rig = syncRig({
      SYNC_RATE_PER_DEVICE_MINUTE: '100000',
      SYNC_RATE_PER_TENANT_MINUTE: '100000',
    });
    const oldKey = newSyncKey();
    const a = await rig.client('dev-1', oldKey);
    const b = await rig.client('dev-2', oldKey);
    await a.push(await chain('dev-1', 1, 3));
    const opsB = await chain('dev-2', 1, 400);
    let next = 0;
    const seen = new Set<string>();
    let stop = false;
    // Till B pushes one op after another, all the time.
    const pusher = (async () => {
      while (!stop && next < opsB.length) {
        try {
          const r = await b.pushOnce([opsB[next]!]);
          next = r.acceptedSeq;
        } catch (e) {
          seen.add(e instanceof SyncHttpError ? e.code : String(e));
          if (e instanceof SyncHttpError && e.code === 'wrong_key') return;
        }
        await new Promise((r) => setTimeout(r, 0));
      }
    })();
    while (next < 5) await new Promise((r) => setTimeout(r, 0));
    const newKey = newSyncKey();
    const done = await a.rekey(newKey);
    expect(done.epoch).toEqual(expect.any(String));
    // One begin: nothing went stale, nothing was retried.
    expect((meta(rig).cday as { begins: number }).begins).toBe(1);
    stop = true;
    await pusher;
    expect(seen.has('rekey_in_progress')).toBe(true);
    expect(seen.has('compaction_stale')).toBe(false);
    // Everything B had pushed is in the rekeyed copy; B carries on once paired with the new key.
    const pushedBefore = (await a.heads()).devices['dev-2']!;
    expect(pushedBefore).toBeGreaterThanOrEqual(5);
    const b2 = await rig.client('dev-2', newKey);
    const r = await b2.pushOnce(opsB.slice(pushedBefore, pushedBefore + 3));
    expect(r).toEqual({ acceptedSeq: pushedBefore + 3 });
  });

  it('lets old-key writes through again when the rekeying till goes quiet', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const oldKey = newSyncKey();
    const a = await rig.client('dev-1', oldKey);
    const b = await rig.client('dev-2', oldKey);
    await a.push(await chain('dev-1', 1, 1));
    const newKid = (await deriveSyncKeys(newSyncKey(), TENANT)).kid;
    const oldKid = (await deriveSyncKeys(oldKey, TENANT)).kid;
    expect((await raw(rig, oldKid).begin(newKid)).status).toBe(200);
    const opsB = await chain('dev-2', 1, 2);
    expect(await codeOf(b.pushOnce(opsB.slice(0, 1)))).toBe('rekey_in_progress');
    rig.clock.now += REKEY_LEASE_MS + 1;
    await expect(b.pushOnce(opsB)).resolves.toEqual({ acceptedSeq: 2 });
  });
});

describe('keys across wipe, compaction and test licences (review SHOULD 1, 2)', () => {
  it('a wipe keeps the pharmacy key: only tills on it write again (unless the owner re-pairs)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const oldKey = newSyncKey();
    const a = await rig.client('dev-1', oldKey);
    const stale = await rig.client('dev-2', oldKey);
    await a.push(await chain('dev-1', 1, 1));
    const newKey = newSyncKey();
    await a.rekey(newKey);
    await wipeAfterWait(rig, a);
    // The till still on the old key cannot pin it by pushing first.
    expect(await codeOf(stale.pushOnce(await chain('dev-2', 1, 1)))).toBe('wrong_key');
    await expect(a.pushOnce(await chain('dev-1', 1, 2))).resolves.toEqual({ acceptedSeq: 2 });
    // forgetKey lets a newly paired key in (the owner is starting over with new keys).
    await wipeAfterWait(rig, a, { forgetKey: true });
    const fresh = await rig.client('dev-2', newSyncKey());
    await expect(fresh.pushOnce(await chain('dev-2', 1, 1))).resolves.toEqual({ acceptedSeq: 1 });
  });

  it('compact, rekey and wipe need the pharmacy key id', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    await a.push(await chain('dev-1', 1, 1));
    const other = raw(rig, 'fedcba9876543210', 'dev-2');
    const begin = await other.begin();
    expect(begin.status).toBe(409);
    expect(begin.body.error?.code).toBe('wrong_key');
    expect((await other.wipe()).status).toBe(409);
    expect((await a.heads()).devices).toEqual({ 'dev-1': 1 });
  });

  it('a test-licence pharmacy cannot rekey (its relay is found by its key id)', async () => {
    const testLicence = JSON.stringify(
      signLicence(
        { ...licenceBody(), licenceId: TEST_LICENCE_ID, kid: keyIdOf(TEST_PUBLIC_KEY_HEX) },
        testSecretKeyHex(),
      ),
    );
    const rig = syncRig({ LICENCE_PUBLIC_KEYS: TEST_PUBLIC_KEY_HEX, ALLOW_TEST_LICENCE: 'true' });
    const key = newSyncKey();
    const a: CloudSyncTransport = await rig.client('dev-1', key, testLicence);
    await a.push(await chain('dev-1', 1, 1));
    await expect(a.rekey(newSyncKey())).rejects.toThrow(/test licence cannot change its sync key/);
    // Asked directly, the relay refuses too.
    const kid = (await deriveSyncKeys(key, TEST_LICENCE_ID)).kid;
    const res = await rig.send(
      await rig.req({
        method: 'POST',
        path: '/v1/sync/compact/begin',
        body: json({ kid: 'fedcba9876543210' }),
        licence: testLicence,
        kid,
      }),
    );
    expect(res.status).toBe(400);
    // A plain compaction (same key) is fine.
    await expect(a.compact()).resolves.toBeTruthy();
  });

  it('the test licence (made-up data only) is wiped at once', async () => {
    const testLicence = JSON.stringify(
      signLicence(
        { ...licenceBody(), licenceId: TEST_LICENCE_ID, kid: keyIdOf(TEST_PUBLIC_KEY_HEX) },
        testSecretKeyHex(),
      ),
    );
    const rig = syncRig({ LICENCE_PUBLIC_KEYS: TEST_PUBLIC_KEY_HEX, ALLOW_TEST_LICENCE: 'true' });
    const a: CloudSyncTransport = await rig.client('dev-1', newSyncKey(), testLicence);
    await a.push(await chain('dev-1', 1, 1));
    const r = await a.wipe({ forgetKey: true });
    if (!('epoch' in r)) throw new Error('The test licence wipe waited');
    expect(await a.heads()).toMatchObject({ epoch: r.epoch, devices: {} });
  });
});

describe('erased data does not come back (review SHOULD 5)', () => {
  async function erasedRig() {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const ops = await chain('dev-1', 1, 4);
    ops[1]!.payload = { patientId: 'pat-1', name: 'Jane Testpatient' };
    const placeholder = { patientId: 'pat-1', erased: true };
    const scrubbed = ops.map((o) => (o.id === ops[1]!.id ? { ...o, payload: placeholder } : o));
    const a = await rig.client('dev-1', key);
    await a.push(ops);
    await a.compact({ scrub: (op) => scrubbed.find((s) => s.id === op.id)! });
    return { rig, key, ops, scrubbed, a };
  }

  it('records the scrubbed ops; after a wipe the original is refused, the scrubbed copy accepted', async () => {
    const { rig, key, ops, scrubbed, a } = await erasedRig();
    expect(rig.ns.states.get(NAME)!.map.get(`E:dev-1\u0000${'0'.repeat(10)}`)).toEqual({
      r: [[2, 2]],
    });
    await wipeAfterWait(rig, a);
    // A till that never ingested the erasure re-pushes its ledger: refused.
    const lagging = await rig.client('dev-1', key);
    expect(await codeOf(lagging.pushOnce(ops))).toBe('erased_op');
    // One whose ledger says the op is scrubbed (the engine's hook) gets it in.
    const t = await rig.client('dev-1', key);
    (t as unknown as { ready: { isScrubbed: (o: ChainedSyncOp) => boolean } }).ready.isScrubbed = (
      o,
    ) => o.id === ops[1]!.id;
    await expect(t.pushOnce(scrubbed)).resolves.toEqual({ acceptedSeq: 4 });
    // A second compaction keeps listing it (from the batch header) without a hook.
    await expect(a.compact()).resolves.toBeTruthy();
  });

  it('refuses a snapshot from a till that has not ingested the current epoch', async () => {
    const { rig, key } = await erasedRig();
    const b = await rig.client('dev-2', key);
    const snap = new TextEncoder().encode('made-up snapshot');
    expect(await codeOf(b.putBlob('snapshot/dev-2', snap, 1, { ingestedCursor: null }))).toBe(
      'erased_op',
    );
    const head = (await b.heads()).head;
    await expect(
      b.putBlob('snapshot/dev-2', snap, 1, { ingestedCursor: head }),
    ).resolves.toBeUndefined();
  });
});
