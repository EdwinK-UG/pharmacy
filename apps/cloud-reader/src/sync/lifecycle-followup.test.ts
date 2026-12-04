/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index maps they just filled */
import {
  CompactionTooSlowError,
  SyncHttpError,
  deriveSyncKeys,
  newSyncKey,
  sealSegment,
  type ChainedSyncOp,
} from '@dawa/sync';
import { chain } from '@dawa/sync/testkit';
import { describe, expect, it } from 'vitest';
import { ERASED_BLOCK, REKEYS_PER_DAY, STAGING_LEASE_MAX_MS } from './core.js';
import { TENANT, syncRig, type SyncRig } from './test-sync.js';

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
  const post = async (path: string, body: Uint8Array) =>
    rig.send(await rig.req({ method: 'POST', path, body, kid }));
  return {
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
    expect(no.body.error?.code).toBe('rate_limited');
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
    await a.wipe();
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
    const begin = ops.indexOf('compact-begin');
    expect(begin).toBeGreaterThan(0);
    // Every pull came before the begin (nothing was pushed in between); after it only parts.
    expect(ops.slice(0, begin).filter((o) => o === 'pull').length).toBeGreaterThan(0);
    expect(ops.slice(begin).filter((o) => o === 'pull')).toEqual([]);
  });
});

describe('review of #97: spooled parts, and a line too slow to finish', () => {
  it('spools the parts sealed before the begin (not held in memory) and clears them', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const parts = new Map<number, Uint8Array>();
    let cleared = 0;
    const a = await rig.client('dev-1', key, undefined, {
      spool: () =>
        Promise.resolve({
          put: (i, b) => {
            parts.set(i, b);
            return Promise.resolve();
          },
          get: (i) => Promise.resolve(parts.get(i)!),
          clear: () => {
            cleared++;
            parts.clear();
            return Promise.resolve();
          },
        }),
    });
    await a.push(await chain('dev-1', 1, 1200));
    let most = 0;
    const real = parts.set.bind(parts);
    parts.set = (i, b) => {
      most = Math.max(most, i + 1);
      return real(i, b);
    };
    await a.compact();
    expect(most).toBeGreaterThan(1);
    expect(cleared).toBe(1);
    expect(parts.size).toBe(0);
  });

  it('a rekey that cannot finish in time says so (no retries on the same line)', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const oldKey = newSyncKey();
    const b = await rig.client('dev-2', oldKey);
    const opsB = await chain('dev-2', 1, 2);
    await b.push(opsB.slice(0, 1));
    const parts = new Map<number, Uint8Array>();
    let slowed = false;
    const a = await rig.client('dev-1', oldKey, undefined, {
      spool: () =>
        Promise.resolve({
          put: (i, x) => {
            parts.set(i, x);
            return Promise.resolve();
          },
          // The upload crawls: past the 20-minute hold, another till's write gets in.
          get: async (i) => {
            if (!slowed) {
              slowed = true;
              rig.clock.now += 21 * MIN;
              await b.pushOnce(opsB);
            }
            return parts.get(i)!;
          },
          clear: () => {
            parts.clear();
            return Promise.resolve();
          },
        }),
    });
    // Enough history that parts are sealed (and spooled) before the begin.
    await a.push(await chain('dev-1', 1, 1200));
    const err = await a.rekey(newSyncKey()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CompactionTooSlowError);
    expect((err as CompactionTooSlowError).ownerMessage).toMatch(/too slow/);
    const m = rig.ns.states.get(NAME)!.map.get('m') as { cday: { begins: number } };
    expect(slowed).toBe(true);
    expect(m.cday.begins).toBe(1);
  });
});
