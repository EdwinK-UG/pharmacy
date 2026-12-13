/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index maps they just filled */
import {
  CompactionRunningError,
  CompactionTooSlowError,
  SyncHttpError,
  deriveSyncKeys,
  newSyncKey,
  sealSegment,
  type ChainedSyncOp,
  type PartSpool,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { describe, expect, it } from 'vitest';
import { ERASED_BLOCK, REKEYS_PER_DAY, STAGING_LEASE_MAX_MS } from './core.js';
import { TENANT, runDueAlarms, syncRig, wipeAfterWait, type SyncRig } from './test-sync.js';

/** Follow-up to the relay lifecycle review (after PR #92): lease abuse, the erased record. */

const NAME = `tenant:${TENANT}`;
const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const MIN = 60_000;

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return e instanceof SyncHttpError ? e.code : String(e);
  }
}

function raw(rig: SyncRig, kid: string) {
  const post = async (path: string, body: Uint8Array, deviceId: 'dev-1' | 'dev-2' = 'dev-1') =>
    rig.send(await rig.req({ method: 'POST', path, body, kid, deviceId }));
  return {
    beginAs: async (deviceId: 'dev-1' | 'dev-2') =>
      post('/v1/sync/compact/begin', json({ kid }), deviceId),
    begin: async (newKid = kid) => {
      const r = await post('/v1/sync/compact/begin', json({ kid: newKid }));
      return {
        status: r.status,
        body: (await r.json()) as { id?: string; error?: { code: string } },
      };
    },
    part: async (id: string, bytes: Uint8Array) => {
      const r = await post(`/v1/sync/compact/part?id=${id}`, bytes);
      return { status: r.status, body: (await r.json()) as { error?: { code: string } } };
    },
  };
}

describe('a staging cannot hold the pharmacy hostage', () => {
  it('refuses base parts for a device the relay does not hold, or past its head', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    await a.push(await chain('dev-1', 1, 2));
    const keys = await deriveSyncKeys(key, TENANT);
    const t = raw(rig, keys.kid);
    const { id } = (await t.begin()).body;
    const madeUp = await sealSegment(keys, 'dev-9', await chain('dev-9', 1, 1), []);
    expect((await t.part(id!, madeUp)).body.error?.code).toBe('wrong_device');
    const past = await sealSegment(keys, 'dev-1', await chain('dev-1', 1, 3), []);
    expect((await t.part(id!, past)).body.error?.code).toBe('wrong_device');
    const ok = await sealSegment(keys, 'dev-1', await chain('dev-1', 1, 2), []);
    expect((await t.part(id!, ok)).status).toBe(200);
  });

  it('a rekey holds old-key writes back for at most 20 minutes, however often it is renewed', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const oldKey = newSyncKey();
    const a = await rig.client('dev-1', oldKey);
    const b = await rig.client('dev-2', oldKey);
    const ops = await chain('dev-1', 1, 6);
    await a.push(ops);
    const oldKid = (await deriveSyncKeys(oldKey, TENANT)).kid;
    const newKeys = await deriveSyncKeys(newSyncKey(), TENANT);
    const t = raw(rig, oldKid);
    const { id } = (await t.begin(newKeys.kid)).body;
    const opsB = await chain('dev-2', 1, 1);
    // The rekeying till keeps the lease alive with a part every four minutes.
    for (let i = 0; i < 5; i++) {
      rig.clock.now += 4 * MIN;
      const part = await sealSegment(newKeys, 'dev-1', ops.slice(i, i + 1), []);
      expect((await t.part(id!, part)).status).toBe(200);
      expect(await codeOf(b.pushOnce(opsB))).toBe('rekey_in_progress');
    }
    rig.clock.now += STAGING_LEASE_MAX_MS - 20 * MIN + 1;
    await expect(b.pushOnce(opsB)).resolves.toEqual({ acceptedSeq: 1 });
  });

  it('counts rekeys apart: a few a day, compactions still allowed', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    await a.push(await chain('dev-1', 1, 1));
    const kid = (await deriveSyncKeys(key, TENANT)).kid;
    const t = raw(rig, kid);
    for (let i = 0; i < REKEYS_PER_DAY; i++) {
      const other = (await deriveSyncKeys(newSyncKey(), TENANT)).kid;
      expect((await t.begin(other)).status).toBe(200);
    }
    const no = await t.begin((await deriveSyncKeys(newSyncKey(), TENANT)).kid);
    expect(no.status).toBe(429);
    expect(no.body.error?.code).toBe('daily_limit');
    expect((await t.begin()).status).toBe(200);
  });
});

describe('the erased record is never trimmed', () => {
  it('keeps more than 10,000 erased ops, the oldest included, in a few rows', async () => {
    const rig = syncRig({
      SYNC_RATE_PER_DEVICE_MINUTE: '100000',
      SYNC_RATE_PER_TENANT_MINUTE: '100000',
    });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const N = 12_000;
    const ops = await chain('dev-1', 1, N);
    await a.push(ops);
    // Nine ops in ten are erased (scattered: 1,200 ranges, 10,800 ops).
    const erased = (op: ChainedSyncOp) => op.seq % 10 !== 0;
    await a.compact({ scrub: (op) => (erased(op) ? { ...op, payload: { erased: true } } : op) });
    const map = rig.ns.states.get(NAME)!.map;
    const rows = [...map.entries()].filter(([k]) => k.startsWith('E:'));
    expect(rows).toHaveLength(Math.ceil((N + 1) / ERASED_BLOCK));
    const count = (v: unknown) =>
      (v as { r: [number, number][] }).r.reduce((n, [x, y]) => n + y - x + 1, 0);
    expect(rows.reduce((n, [, v]) => n + count(v), 0)).toBe(10_800);
    await wipeAfterWait(rig, a);
    // The oldest erased op (seq 1) is still refused from a till that has not ingested it.
    const lagging = await rig.client('dev-1', key);
    expect(await codeOf(lagging.pushOnce(ops.slice(0, 5)))).toBe('erased_op');
    // As is the newest.
    const last = map.get(
      `E:dev-1\u0000${String(Math.floor((N - 1) / ERASED_BLOCK)).padStart(10, '0')}`,
    ) as { r: [number, number][] };
    expect(last.r.some(([x, y]) => x <= N - 1 && N - 1 <= y)).toBe(true);
    // A till whose ledger holds them scrubbed gets them in (split to 32 listed per batch).
    const ok = await rig.client('dev-1', key);
    (ok as unknown as { ready: { isScrubbed: (o: ChainedSyncOp) => boolean } }).ready.isScrubbed =
      erased;
    const scrubbed = ops
      .slice(0, 500)
      .map((o) => (erased(o) ? { ...o, payload: { erased: true } } : o));
    await expect(ok.pushOnce(scrubbed)).resolves.toEqual({ acceptedSeq: 500 });
  }, 120_000);
});

describe('snapshots after an erasure', () => {
  it('need a cursor at or after the last compaction’s commit', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const b = await rig.client('dev-2', key);
    const opsA = await chain('dev-1', 1, 3);
    opsA[1]!.payload = { patientId: 'pat-1', name: 'Jane Testpatient' };
    await a.push(opsA);
    await b.push(await chain('dev-2', 1, 2));
    const done = await a.compact({
      scrub: (op) => (op.id === opsA[1]!.id ? { ...op, payload: { erased: true } } : op),
    });
    const [epoch, n] = done.cursor.split(':') as [string, string];
    expect(Number(n)).toBeGreaterThan(1);
    const snap = new TextEncoder().encode('made-up snapshot');
    // In the new epoch, but before the base's end: refused.
    expect(
      await codeOf(b.putBlob('snapshot/dev-2', snap, 1, { ingestedCursor: `${epoch}:1` })),
    ).toBe('erased_op');
    await expect(
      b.putBlob('snapshot/dev-2', snap, 1, { ingestedCursor: done.cursor }),
    ).resolves.toBeUndefined();
  });
});

describe('review of #95: ranges, and the history read before the begin', () => {
  it('records erased ranges as ranges: huge overlapping ranges cost nothing per seq', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const ops = await chain('dev-1', 1, 10);
    await a.push(ops);
    const keys = await deriveSyncKeys(key, TENANT);
    const t = raw(rig, keys.kid);
    const { id } = (await t.begin()).body;
    const part = await sealSegment(keys, 'dev-1', ops, []);
    expect((await t.part(id!, part)).status).toBe(200);
    // 20,000 ranges over the whole chain: merged first, stored as one range.
    const erased = Array.from({ length: 20_000 }, () => ['dev-1', 1, 10]);
    const started = Date.now();
    const res = await rig.send(
      await rig.req({
        method: 'POST',
        path: `/v1/sync/compact/commit?id=${id!}`,
        body: json({ erased }),
        kid: keys.kid,
      }),
    );
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(rig.ns.states.get(NAME)!.map.get(`E:dev-1\u0000${'0'.repeat(10)}`)).toEqual({
      r: [[1, 10]],
    });
  });

  it('reads a block row in the earlier form (a list of seqs)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    const ops = await chain('dev-1', 1, 3);
    await a.push(ops.slice(0, 1));
    const map = rig.ns.states.get(NAME)!.map;
    map.set(`E:dev-1\u0000${'0'.repeat(10)}`, [2]);
    (map.get('m') as { erased?: boolean }).erased = true;
    expect(await codeOf(a.pushOnce(ops.slice(1)))).toBe('erased_op');
  });

  it('pulls and seals the history before the compaction begins (the hold covers the upload)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const a = await rig.client('dev-1', key);
    await a.push(await chain('dev-1', 1, 600));
    const b = await rig.client('dev-2', key);
    await b.push(await chain('dev-2', 1, 600));
    rig.h.logs.length = 0;
    await a.rekey(newSyncKey());
    const ops = rig.h.logs.map((l) => l.sync);
    // First the cheap check (#131 review M2), before any pull; the real begin after the pulls.
    expect(ops.indexOf('compact-begin')).toBe(0);
    const begin = ops.lastIndexOf('compact-begin');
    expect(begin).toBeGreaterThan(0);
    // Every pull came before the begin (nothing was pushed in between); after it only parts.
    expect(ops.slice(0, begin).filter((o) => o === 'pull').length).toBeGreaterThan(0);
    expect(ops.slice(begin).filter((o) => o === 'pull')).toEqual([]);
  });
});

/** A spool that records what goes in and out, with hooks to slow or break the upload. */
function recordingSpool(
  hooks: { onGet?: (i: number) => Promise<void> | void; corrupt?: number } = {},
) {
  const parts = new Map<number, Uint8Array>();
  const log = { put: [] as number[], get: [] as number[], cleared: 0, spooled: parts };
  const kept = new Map<number, Uint8Array>();
  const spool: PartSpool = {
    put: (i, b) => {
      log.put.push(i);
      parts.set(i, b);
      kept.set(i, b);
      return Promise.resolve();
    },
    get: async (i) => {
      log.get.push(i);
      await hooks.onGet?.(i);
      if (hooks.corrupt === i) return new Uint8Array([1, 2, 3]);
      return parts.get(i)!;
    },
    clear: () => {
      log.cleared++;
      parts.clear();
      return Promise.resolve();
    },
  };
  return { spool, log, kept };
}

function beginsOf(rig: SyncRig): number {
  return (rig.ns.states.get(NAME)!.map.get('m') as { cday: { begins: number } }).cday.begins;
}

describe('review of #97 and #98: spooled parts, one run at a time, a line too slow to finish', () => {
  it('streams up exactly the parts it spooled, in order, and clears them', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const rec = recordingSpool();
    const key = newSyncKey();
    const a = await rig.client('dev-1', key, undefined, {
      spool: () => Promise.resolve(rec.spool),
    });
    const ops = await chain('dev-1', 1, 1200);
    await a.push(ops);
    await a.compact();
    expect(rec.log.put.length).toBeGreaterThan(1);
    expect(rec.log.put).toEqual([...rec.log.put.keys()]);
    expect(rec.log.get).toEqual(rec.log.put);
    expect(rec.log.cleared).toBe(1);
    // What went up is what was spooled: the new base holds every op, in order.
    const b = await rig.client('dev-2', key);
    const got: number[] = [];
    for await (const page of b.pull(null)) got.push(...page.ops.map((o) => o.seq));
    expect(got).toEqual(ops.map((o) => o.seq));
  });

  it('clears the spool when an upload fails, and keeps the upload error', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const rec = recordingSpool({ corrupt: 1 });
    const a = await rig.client('dev-1', newSyncKey(), undefined, {
      spool: () => Promise.resolve(rec.spool),
    });
    await a.push(await chain('dev-1', 1, 1200));
    const err = await a.compact().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncHttpError);
    expect((err as SyncHttpError).code).toBe('invalid_request');
    expect(rec.log.cleared).toBe(1);
    expect(rec.log.spooled.size).toBe(0);
  });

  it('runs one compaction at a time on a device', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const rec = recordingSpool({ onGet: () => gate });
    const a = await rig.client('dev-1', newSyncKey(), undefined, {
      spool: () => Promise.resolve(rec.spool),
    });
    await a.push(await chain('dev-1', 1, 1200));
    const first = a.compact();
    while (rec.log.get.length === 0) await new Promise((r) => setTimeout(r, 1));
    await expect(a.compact()).rejects.toBeInstanceOf(CompactionRunningError);
    release();
    await expect(first).resolves.toBeTruthy();
  });

  it('a compaction dropped for running out of time (an hour) says the line is too slow', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const rec = recordingSpool({
      onGet: () => {
        rig.clock.now += 61 * MIN;
      },
    });
    const a = await rig.client('dev-1', newSyncKey(), undefined, {
      spool: () => Promise.resolve(rec.spool),
    });
    await a.push(await chain('dev-1', 1, 1200));
    const err = await a.compact().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CompactionTooSlowError);
    expect(beginsOf(rig)).toBe(1);
    expect(rec.log.cleared).toBe(1);
  });

  it('a rekey that cannot finish within its hold says so (old-key writes got in after 20 minutes)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const oldKey = newSyncKey();
    const b = await rig.client('dev-2', oldKey);
    const opsB = await chain('dev-2', 1, 2);
    await b.push(opsB.slice(0, 1));
    let slowed = false;
    const rec = recordingSpool({
      // The upload crawls: past the 20-minute hold, another till's write gets in (this is the
      // commit's "old-key batches arrived" case, answered `compaction_expired`).
      onGet: async () => {
        if (slowed) return;
        slowed = true;
        rig.clock.now += 21 * MIN;
        await b.pushOnce(opsB);
      },
    });
    const a = await rig.client('dev-1', oldKey, undefined, {
      spool: () => Promise.resolve(rec.spool),
    });
    await a.push(await chain('dev-1', 1, 1200));
    const err = await a.rekey(newSyncKey()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CompactionTooSlowError);
    expect((err as CompactionTooSlowError).ownerMessage).toMatch(/too slow/);
    expect(beginsOf(rig)).toBe(1);
  });

  it('other stale causes are retried as before, not called slow (a wipe, under 20 minutes)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const other = await rig.client('dev-2', key);
    // The wipe was asked for a day before; it runs while this till's compaction is under way.
    const asked = await other.wipe();
    if (!('pending' in asked)) throw new Error('The wipe did not wait');
    rig.clock.now = asked.pending.due - 5 * MIN;
    await runDueAlarms(rig);
    let wiped = false;
    const rec = recordingSpool({
      onGet: async () => {
        if (wiped) return;
        wiped = true;
        rig.clock.now = asked.pending.due;
        await runDueAlarms(rig);
      },
    });
    const a = await rig.client('dev-1', key, undefined, {
      spool: () => Promise.resolve(rec.spool),
    });
    await a.push(await chain('dev-1', 1, 1200));
    await expect(a.compact()).resolves.toBeTruthy();
    expect(beginsOf(rig)).toBe(2);
  });

  it('another till taking over after 20 minutes is not called slow', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const other = await rig.client('dev-2', key);
    const kid = (await deriveSyncKeys(key, TENANT)).kid;
    let tookOver = false;
    const rec = recordingSpool({
      onGet: async () => {
        if (tookOver) return;
        tookOver = true;
        rig.clock.now += 21 * MIN;
        // dev-2 begins its own compaction: dev-1's staging is replaced.
        expect((await raw(rig, kid).beginAs('dev-2')).status).toBe(200);
      },
    });
    void other;
    const a = await rig.client('dev-1', key, undefined, {
      spool: () => Promise.resolve(rec.spool),
    });
    await a.push(await chain('dev-1', 1, 1200));
    const err = await a.compact().catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(CompactionTooSlowError);
    // The retry finds dev-2's compaction under way (retryable, for the engine's next round).
    expect((err as SyncHttpError).code).toBe('compaction_busy');
  });
});
