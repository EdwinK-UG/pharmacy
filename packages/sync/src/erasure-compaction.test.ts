/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
/**
 * R2-M2: the ledger's scrub for compactions and rekeys, and when a compaction is owed after an
 * erasure. A real ledger; synthetic patients only.
 */
import { CommandBus, isScrubPlaceholder, rowToOp, type CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import type { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ERASE_COMPACT_ATTEMPTS_PER_DAY,
  ERASE_COMPACT_DEBOUNCE_MS,
  ERASE_COMPACT_FALLBACK_MS,
  ERASE_COMPACT_RETRY_MS,
  erasureCompacted,
  erasureCompactionDue,
  erasureCompactionFailed,
  erasureCompactionStarted,
  ledgerScrub,
  newestErasure,
} from './erasure-compaction.js';
import { SyncEngine } from './engine.js';
import type { ChainedSyncOp, OpRelay } from './index.js';
import { MemoryRelay } from './memory-relay.js';

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);
const dbs: Kysely<LedgerDatabase>[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((d) => d.destroy()));
});

async function till(deviceId = 'dev-1', start = T0) {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  dbs.push(db);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, deviceId, 'unenforced');
  let now = start;
  const ctx = (): CommandContext => ({
    tenantId: 'ten-local',
    branchId: 'br-1',
    deviceId,
    actorUserId: 'usr-1',
    nowMs: (now += 1_000),
  });
  return { db, bus, ctx };
}

/** Syncs every op of `from` into `to` (as the engine would). */
async function ingestAll(
  to: Awaited<ReturnType<typeof till>>,
  from: Awaited<ReturnType<typeof till>>,
): Promise<void> {
  const rows = await from.db.selectFrom('ops').selectAll().orderBy('seq').execute();
  await to.bus.ingestRemoteOps(rows.map(rowToOp), T0 + 10 * 24 * 3600_000);
}

async function addPatient(t: Awaited<ReturnType<typeof till>>, id: string) {
  await t.bus.dispatch(
    {
      type: 'patient.upserted',
      payload: {
        patientId: id,
        createdAt: new Date(T0).toISOString(),
        fields: { name: 'Sim Patient Test', phone: '+256700000009' },
      },
    },
    t.ctx(),
  );
}

async function erase(t: Awaited<ReturnType<typeof till>>, id: string) {
  await t.bus.dispatch(
    {
      type: 'patient.erased',
      payload: {
        patientId: id,
        erasedAt: new Date(T0).toISOString(),
        basis: 'patient_request',
        scrubbedOps: {},
      },
    },
    t.ctx(),
  );
}

/** The ops as the relay would hand them back: stored before the erasure (the originals). */
async function asSent(db: Kysely<LedgerDatabase>): Promise<ChainedSyncOp[]> {
  const rows = await db.selectFrom('ops').selectAll().orderBy('seq').execute();
  return rows.map((r) => ({
    id: r.id,
    tenantId: r.tenant_id,
    branchId: r.branch_id,
    deviceId: r.device_id,
    seq: r.seq,
    hlc: r.hlc,
    actorUserId: r.actor_user_id,
    approverUserId: r.approver_user_id,
    type: r.type,
    payload: JSON.parse(r.payload) as unknown,
    schemaVersion: r.schema_version,
    prevHash: r.prev_hash,
    hash: r.hash,
  }));
}

describe('ledgerScrub (R2-M2)', () => {
  it("gives an erased patient's original upsert back as the ledger's placeholder; anything else unchanged", async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    await addPatient(t, 'pat-2');
    const originals = await asSent(t.db);
    await erase(t, 'pat-1');
    const scrub = ledgerScrub(t.db);
    const [erased, kept] = originals;
    const back = await scrub(erased!);
    expect(back).not.toBe(erased);
    expect(isScrubPlaceholder(back.payload)).toBe(true);
    expect(JSON.stringify(back.payload)).not.toContain('Sim Patient Test');
    // Only the payload changes: the transport refuses anything else.
    expect({ ...back, payload: null }).toEqual({ ...erased!, payload: null });
    // Not erased: the very same op (the transport does not even compare it).
    expect(await scrub(kept!)).toBe(kept);
    // Another type, or an op this ledger does not hold: unchanged.
    const erase1 = (await asSent(t.db)).find((o) => o.type === 'patient.erased')!;
    expect(await scrub(erase1)).toBe(erase1);
    const unknown = { ...erased!, id: 'op-not-here' };
    expect(await scrub(unknown)).toBe(unknown);
    // Already a placeholder (a batch that carried it scrubbed): unchanged.
    expect(await scrub(back)).toBe(back);
  });
});

describe('a compaction is owed after an erasure (R2-M2)', () => {
  const own = { deviceId: 'dev-1', epoch: 'e1' };

  it('owed once nothing more is erased for the debounce, done once compacted, owed again for a new erasure', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    expect(await erasureCompactionDue(t.db, T0, own)).toBeNull();
    await erase(t, 'pat-1');
    const newest = await newestErasure(t.db);
    expect(newest).not.toBeNull();
    // First seen now: the debounce starts.
    expect(await erasureCompactionDue(t.db, T0, own)).toBeNull();
    expect(await erasureCompactionDue(t.db, T0 + ERASE_COMPACT_DEBOUNCE_MS - 1, own)).toBeNull();
    expect(await erasureCompactionDue(t.db, T0 + ERASE_COMPACT_DEBOUNCE_MS, own)).toBe(newest);
    // Compacted: nothing owed.
    await erasureCompacted(t.db, newest);
    expect(await erasureCompactionDue(t.db, T0 + 20 * ERASE_COMPACT_DEBOUNCE_MS, own)).toBeNull();
    // A later erasure: owed again, after its own debounce.
    await addPatient(t, 'pat-2');
    await erase(t, 'pat-2');
    const later = T0 + 30 * ERASE_COMPACT_DEBOUNCE_MS;
    expect(await erasureCompactionDue(t.db, later, own)).toBeNull();
    expect(await erasureCompactionDue(t.db, later + ERASE_COMPACT_DEBOUNCE_MS, own)).toBe(
      await newestErasure(t.db),
    );
    // A compaction that began before the newest erasure does not cover it.
    await erasureCompacted(t.db, newest);
    expect(await erasureCompactionDue(t.db, later + ERASE_COMPACT_DEBOUNCE_MS, own)).not.toBeNull();
  });

  it('a failure backs off (a quarter of an hour, doubling, at most a day); a budget refusal waits for tomorrow (review #183)', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    await erase(t, 'pat-1');
    const now = Date.UTC(2026, 11, 1, 8, 0, 0);
    await erasureCompactionDue(t.db, now, own);
    let at = now + ERASE_COMPACT_DEBOUNCE_MS;
    expect(await erasureCompactionDue(t.db, at, own)).not.toBeNull();
    // Offline: 15 minutes, then 30.
    await erasureCompactionFailed(t.db, at, false);
    expect(await erasureCompactionDue(t.db, at + ERASE_COMPACT_RETRY_MS - 1, own)).toBeNull();
    at += ERASE_COMPACT_RETRY_MS;
    expect(await erasureCompactionDue(t.db, at, own)).not.toBeNull();
    await erasureCompactionFailed(t.db, at, false);
    expect(await erasureCompactionDue(t.db, at + 2 * ERASE_COMPACT_RETRY_MS - 1, own)).toBeNull();
    at += 2 * ERASE_COMPACT_RETRY_MS;
    expect(await erasureCompactionDue(t.db, at, own)).not.toBeNull();
    // The day's allowance used (or a line too slow): not before the next UTC day.
    await erasureCompactionFailed(t.db, at, true);
    expect(await erasureCompactionDue(t.db, Date.UTC(2026, 11, 1, 23, 59), own)).toBeNull();
    expect(await erasureCompactionDue(t.db, Date.UTC(2026, 11, 2, 0, 0), own)).not.toBeNull();
  });

  it('begins at most ERASE_COMPACT_ATTEMPTS_PER_DAY a UTC day, so a key change keeps its room (review #183)', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    await erase(t, 'pat-1');
    const day = Date.UTC(2026, 11, 1, 8, 0, 0);
    await erasureCompactionDue(t.db, day, own);
    let at = day + ERASE_COMPACT_DEBOUNCE_MS;
    for (let i = 0; i < ERASE_COMPACT_ATTEMPTS_PER_DAY; i += 1) {
      expect(await erasureCompactionDue(t.db, at, own)).not.toBeNull();
      await erasureCompactionStarted(t.db, at);
      await erasureCompactionFailed(t.db, at, false);
      at += ERASE_COMPACT_RETRY_MS * 2 ** i;
    }
    at += 8 * 3600_000;
    expect(await erasureCompactionDue(t.db, at, own)).toBeNull();
    expect(await erasureCompactionDue(t.db, Date.UTC(2026, 11, 2, 9, 0), own)).not.toBeNull();
  });

  it("another till's erasure is that till's to compact: covered by a newer epoch, compacted here only after a day (review #183)", async () => {
    const a = await till();
    const b = await till('dev-2');
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await ingestAll(a, b);
    const newest = await newestErasure(a.db);
    expect(await erasureCompactionDue(a.db, T0, own)).toBeNull(); // first seen
    // Not this device's erasure: no prompt compaction.
    expect(await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_DEBOUNCE_MS, own)).toBeNull();
    expect(await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_FALLBACK_MS - 1, own)).toBeNull();
    // No newer epoch within a day: this device compacts as a fallback.
    expect(await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_FALLBACK_MS, own)).toBe(newest);
    // With a newer epoch (another till compacted or changed the key), it is covered.
    expect(
      await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_FALLBACK_MS, { ...own, epoch: 'e2' }),
    ).toBeNull();
    expect(
      await erasureCompactionDue(a.db, T0 + 3 * ERASE_COMPACT_FALLBACK_MS, { ...own, epoch: 'e2' }),
    ).toBeNull();
  });

  it('erasures ingested while joining are covered (review #183)', async () => {
    const a = await till();
    const b = await till('dev-2');
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await ingestAll(a, b);
    expect(await erasureCompactionDue(a.db, T0, { ...own, joining: true })).toBeNull();
    expect(await erasureCompactionDue(a.db, T0 + 3 * ERASE_COMPACT_FALLBACK_MS, own)).toBeNull();
  });

  it("another till's erasure seen before the position has an epoch is noted once it has one, so a newer epoch still covers it (review #183)", async () => {
    const a = await till();
    const b = await till('dev-2');
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await ingestAll(a, b);
    expect(await erasureCompactionDue(a.db, T0, { ...own, epoch: null })).toBeNull();
    expect(await erasureCompactionDue(a.db, T0 + 5_000, own)).toBeNull(); // first seen, on e1
    const e2 = { ...own, epoch: 'e2' };
    expect(await erasureCompactionDue(a.db, T0 + 10_000, e2)).toBeNull();
    expect(await erasureCompactionDue(a.db, T0 + 3 * ERASE_COMPACT_FALLBACK_MS, e2)).toBeNull();
  });

  it("another till's erasure first seen on the epoch this device already followed is still owed as a fallback (review #183)", async () => {
    const a = await till();
    const b = await till('dev-2');
    expect(await erasureCompactionDue(a.db, T0, own)).toBeNull();
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await ingestAll(a, b);
    const newest = await newestErasure(a.db);
    expect(await erasureCompactionDue(a.db, T0 + 5_000, own)).toBeNull(); // first seen, on e1
    expect(await erasureCompactionDue(a.db, T0 + 5_000 + ERASE_COMPACT_FALLBACK_MS, own)).toBe(
      newest,
    );
  });

  it('an erasure synced in late with an older HLC is still owed (review #183)', async () => {
    const a = await till();
    // Till B was offline: its erasure is older (by HLC) than the one A compacted for.
    const b = await till('dev-2', T0 - 3600_000);
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await addPatient(a, 'pat-a');
    await erase(a, 'pat-a');
    await erasureCompactionDue(a.db, T0, own);
    const first = await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_DEBOUNCE_MS, own);
    expect(first).not.toBeNull();
    await erasureCompacted(a.db, first);
    await ingestAll(a, b);
    const bOp = await a.db
      .selectFrom('ops')
      .select('hlc')
      .where('device_id', '=', 'dev-2')
      .where('type', '=', 'patient.erased')
      .executeTakeFirstOrThrow();
    const aOp = await a.db
      .selectFrom('ops')
      .select('hlc')
      .where('device_id', '=', 'dev-1')
      .where('type', '=', 'patient.erased')
      .executeTakeFirstOrThrow();
    expect(bOp.hlc < aOp.hlc).toBe(true);
    // Owed (here as the fallback, since it is B's): not lost behind A's newer HLC.
    expect(await erasureCompactionDue(a.db, T0 + 2 * ERASE_COMPACT_DEBOUNCE_MS, own)).toBeNull();
    expect(
      await erasureCompactionDue(
        a.db,
        T0 + 2 * ERASE_COMPACT_DEBOUNCE_MS + ERASE_COMPACT_FALLBACK_MS,
        own,
      ),
    ).toBe(await newestErasure(a.db));
  });

  it('keeps no patient field in what it stores', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    await erase(t, 'pat-1');
    await erasureCompactionDue(t.db, T0, own);
    const rows = await t.db.selectFrom('sync_local').select(['key', 'value']).execute();
    expect(JSON.stringify(rows)).not.toMatch(/Sim Patient Test|\+256700000009|pat-1/);
  });
});

describe("a till that downloads the relay's history from the start, through the sync engine (review #183)", () => {
  const LATER = T0 + 10 * 24 * 3600_000;
  const DAY = 24 * 3600_000;

  /**
   * A till syncing through `relay` with the real `SyncEngine`, served at most `pageSize` ops a
   * page; `between`, when set, runs before each pull, as the 5-second idle check would run
   * between the pages of a long download.
   */
  async function syncing(relay: MemoryRelay, id: string, pageSize = 1_000) {
    const t = await till(id);
    const hooks: { between: (() => Promise<void>) | null } = { between: null };
    const view = relay.view(id);
    const paged: OpRelay = {
      kind: view.kind,
      relayId: view.relayId,
      push: (d, ops) => view.push(d, ops),
      pull: async (cursor, limit, options) => {
        if (hooks.between) await hooks.between();
        return view.pull(cursor, Math.min(limit, pageSize), options);
      },
    };
    const engineFor = () => new SyncEngine(t.db, t.bus, id, paged, { now: () => LATER });
    const engine = engineFor();
    /** The check as the sync service runs it. */
    const check = async (at: number, e: SyncEngine = engine) => {
      const cursor = (await e.position()).pullCursor;
      return erasureCompactionDue(t.db, at, {
        deviceId: id,
        epoch: cursor?.includes(':') ? (cursor.split(':')[0] ?? null) : null,
        downloaded: await e.historyDownload(),
      });
    };
    return { ...t, engine, engineFor, hooks, check };
  }

  async function products(t: Awaited<ReturnType<typeof till>>, n: number, from = 0) {
    for (let i = from; i < from + n; i += 1) {
      await t.bus.dispatch(
        {
          type: 'product.upserted',
          payload: {
            productId: `prd-${String(i)}`,
            fields: { brandName: `Sim Item ${String(i)}` },
          },
        },
        t.ctx(),
      );
    }
  }

  /** B's shop with 6 products, which A downloads (its join), then A is shut. */
  async function shop(pageSize: number) {
    const relay = new MemoryRelay();
    const b = await syncing(relay, 'dev-b');
    const a = await syncing(relay, 'dev-a', pageSize);
    await products(b, 6);
    await b.engine.syncOnce();
    expect((await a.engine.syncOnce()).blocked).toBeNull();
    expect(await a.check(T0)).toBeNull();
    return { relay, a, b };
  }

  it('a till that was off while another till erased and compacted: its start-over spans pages with a check between each; nothing is owed a day later', async () => {
    const { relay, a, b } = await shop(3);
    // B erases a patient, adds a little more, and compacts: the relay moves to a newer epoch.
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await products(b, 4, 6);
    await b.engine.syncOnce();
    relay.rebuild();
    // A comes back and starts over, 3 ops a page, checked between the pages.
    let at = T0 + 8 * 3600_000;
    const seen: Array<{ epoch: string; erasure: boolean; due: number | null }> = [];
    a.hooks.between = async () => {
      at += 5_000;
      const epoch = ((await a.engine.position()).pullCursor ?? '').split(':')[0] ?? '';
      const due = await a.check(at);
      seen.push({ epoch, erasure: (await newestErasure(a.db)) !== null, due });
    };
    expect((await a.engine.syncOnce()).blocked).toBeNull();
    a.hooks.between = null;
    // Several checks ran during the download. The engine saved the newer epoch with the first
    // page, so the check that first saw the erasure was on the same epoch as the check before it.
    expect(seen.length).toBeGreaterThanOrEqual(4);
    const first = seen.findIndex((s) => s.erasure);
    expect(first).toBeGreaterThan(1);
    expect(seen[first]!.epoch).toBe(seen[first - 1]!.epoch);
    expect(seen[first]!.epoch).not.toBe(seen[0]!.epoch);
    expect(seen.every((s) => s.due === null)).toBe(true);
    expect(await a.check(at + 5_000)).toBeNull();
    // Nothing owed a day later: no fallback compaction for what the relay already purged.
    expect(await a.check(at + 2 * DAY)).toBeNull();
    expect(await a.check(at + 4 * DAY)).toBeNull();
  });

  it('a till that joins: the erasure in the last page of its join, first checked once it is no longer joining, is covered', async () => {
    const relay = new MemoryRelay();
    const b = await syncing(relay, 'dev-b');
    await products(b, 6);
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await b.engine.syncOnce();
    // A new till joins from no position, 3 ops a page: B's erasure comes in the last page.
    const a = await syncing(relay, 'dev-a', 3);
    expect(await a.engine.historyDownload()).toBeNull();
    expect((await a.engine.syncOnce()).blocked).toBeNull();
    expect((await a.engine.historyDownload())?.to).not.toBeNull();
    expect(await newestErasure(a.db)).not.toBeNull();
    // Checked without the app's joining flag: covered by the engine's record of the join.
    expect(await a.check(T0 + 8 * 3600_000)).toBeNull();
    expect(await a.check(T0 + 3 * DAY)).toBeNull();
  });

  it('the erasure in the last page of a start-over, with no check while it ran, is covered too', async () => {
    const { relay, a, b } = await shop(3);
    await products(b, 4, 6);
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await b.engine.syncOnce();
    relay.rebuild();
    expect((await a.engine.syncOnce()).blocked).toBeNull();
    const d = await a.engine.historyDownload();
    expect(d?.to).not.toBeNull(); // caught up: the download is closed
    expect(await a.check(T0 + 8 * 3600_000)).toBeNull();
    expect(await a.check(T0 + 3 * DAY)).toBeNull();
  });

  it('a start-over cut short by a restart is still one when it goes on', async () => {
    const { relay, a, b } = await shop(3);
    await addPatient(b, 'pat-b');
    await products(b, 4, 6);
    await erase(b, 'pat-b');
    await b.engine.syncOnce();
    relay.rebuild();
    // The line drops after the first page.
    let pulls = 0;
    a.hooks.between = () => {
      pulls += 1;
      if (pulls === 2) relay.offline = true;
      return Promise.resolve();
    };
    await expect(a.engine.syncOnce()).rejects.toThrow(/offline/);
    a.hooks.between = null;
    relay.offline = false;
    expect(await newestErasure(a.db)).toBeNull(); // the erasure has not come in yet
    // The app restarts: a new engine on the same ledger goes on from the saved position.
    const again = a.engineFor();
    expect((await again.syncOnce()).blocked).toBeNull();
    expect(await newestErasure(a.db)).not.toBeNull();
    expect(await a.check(T0 + 8 * 3600_000, again)).toBeNull();
    expect(await a.check(T0 + 3 * DAY, again)).toBeNull();
  });

  it("this till's own erasure written during a start-over is still compacted after the debounce", async () => {
    const { relay, a, b } = await shop(3);
    await products(b, 4, 6);
    await b.engine.syncOnce();
    relay.rebuild();
    let pulls = 0;
    a.hooks.between = async () => {
      pulls += 1;
      if (pulls === 2) {
        await addPatient(a, 'pat-a');
        await erase(a, 'pat-a');
      }
    };
    expect((await a.engine.syncOnce()).blocked).toBeNull();
    a.hooks.between = null;
    const at = T0 + 8 * 3600_000;
    expect(await a.check(at)).toBeNull(); // first seen
    expect(await a.check(at + ERASE_COMPACT_DEBOUNCE_MS)).toBe(await newestErasure(a.db));
  });

  it("after the download has caught up, another till's erasure from an ordinary pull is still owed as a fallback", async () => {
    const { a, b } = await shop(3);
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await b.engine.syncOnce();
    expect((await a.engine.syncOnce()).blocked).toBeNull(); // an ordinary pull: no reset
    const at = T0 + 8 * 3600_000;
    expect(await a.check(at)).toBeNull(); // first seen
    expect(await a.check(at + ERASE_COMPACT_FALLBACK_MS)).toBe(await newestErasure(a.db));
  });
});
