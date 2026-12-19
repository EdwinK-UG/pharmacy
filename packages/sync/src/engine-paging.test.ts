/**
 * R2-P3: a device catching up asks for big pages, and applies them about a batch at a time, each
 * step with its batch's cursor, so the till waits for one step and an interruption keeps what was
 * applied. Made-up data only.
 */
import { CommandBus, type CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import type { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { INGEST_STEP_OPS, SyncEngine, ingestSteps } from './engine.js';
import type { ChainedSyncOp, OpRelay } from './index.js';
import { MemoryRelay } from './memory-relay.js';

const T0 = Date.UTC(2026, 10, 3, 6, 0, 0);
const dbs: Kysely<LedgerDatabase>[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((d) => d.destroy()));
});

async function ledger(id: string) {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  dbs.push(db);
  await runLedgerMigrations(db);
  return { db, bus: await CommandBus.open(db, id, 'unenforced') };
}

/** A device's view of the memory relay that says where each batch of `every` ops ends. */
function batched(relay: MemoryRelay, id: string, every: number, asked: number[]): OpRelay {
  const view = relay.view(id);
  return {
    kind: view.kind,
    relayId: view.relayId,
    catchUpPageSize: 5_000,
    push: (d, ops) => view.push(d, ops),
    pull: async (cursor, limit, options) => {
      asked.push(limit);
      const page = await view.pull(cursor, limit, options);
      const [epoch, end] = page.cursor.split(':') as [string, string];
      const from = Number(end) - page.ops.length;
      const parts: Array<{ cursor: string; ops: number }> = [];
      for (let i = 0; i < page.ops.length; i += every) {
        const n = Math.min(every, page.ops.length - i);
        parts.push({ cursor: `${epoch}:${String(from + i + n)}`, ops: n });
      }
      return { ...page, parts };
    },
  };
}

/** `count` product edits on a till, pushed to the relay. */
async function fill(relay: MemoryRelay, count: number) {
  const pc = await ledger('page-pc');
  let now = T0;
  const ctx = (): CommandContext => ({
    tenantId: 'ten-sync',
    branchId: 'br-1',
    deviceId: 'page-pc',
    actorUserId: 'usr-1',
    nowMs: (now += 1_000),
  });
  for (let i = 0; i < count; i++) {
    await pc.bus.dispatch(
      {
        type: 'product.upserted',
        payload: { productId: `prd-${String(i)}`, fields: { brandName: `Item ${String(i)}` } },
      },
      ctx(),
    );
  }
  const pcEngine = new SyncEngine(pc.db, pc.bus, 'page-pc', relay.view('page-pc'), {
    pushBatch: 500,
    now: () => now,
  });
  expect(await pcEngine.syncOnce()).toMatchObject({ pushed: count, blocked: null });
  return { add: (n: number) => fill2(pc, pcEngine, ctx, n) };
}

async function fill2(
  pc: { bus: CommandBus },
  engine: SyncEngine,
  ctx: () => CommandContext,
  n: number,
) {
  for (let i = 0; i < n; i++) {
    await pc.bus.dispatch(
      {
        type: 'product.upserted',
        payload: { productId: `prd-late-${String(i)}`, fields: { brandName: 'Late' } },
      },
      ctx(),
    );
  }
  await engine.syncOnce();
}

// These tests build and sync a 1,100-op ledger: about 1 s alone, but over vitest's 5 s default on a
// loaded CI runner (every package's suite at once). A run-time limit only, as #158 sets for other
// packages; nothing here measures speed.
describe('catching up in big pages, applied in steps (R2-P3)', { timeout: 30_000 }, () => {
  it('cuts a page at batch ends, about INGEST_STEP_OPS a step; the last step takes the page cursor', async () => {
    const ops = Array.from(
      { length: 1_150 },
      (_, i) => ({ id: `op-${String(i)}` }) as ChainedSyncOp,
    );
    const parts = Array.from({ length: 23 }, (_, i) => ({
      cursor: `e:${String((i + 1) * 50)}`,
      ops: 50,
    }));
    const steps = ingestSteps({ ops, parts }, 'e:1200');
    expect(steps.map((s) => [s.ops.length, s.cursor])).toEqual([
      [500, 'e:500'],
      [500, 'e:1000'],
      [150, 'e:1200'],
    ]);
    expect(steps.flatMap((s) => s.ops)).toEqual(ops);
    // One batch bigger than a step is a step of its own; parts that do not add up: one step.
    expect(
      ingestSteps(
        {
          ops,
          parts: [
            { cursor: 'e:1', ops: 1_000 },
            { cursor: 'e:2', ops: 150 },
          ],
        },
        'e:3',
      ).map((s) => s.ops.length),
    ).toEqual([1_000, 150]);
    expect(ingestSteps({ ops, parts: [{ cursor: 'e:1', ops: 3 }] }, 'e:9')).toHaveLength(1);
    expect(ingestSteps({ ops: ops.slice(0, INGEST_STEP_OPS), parts }, 'e:9')).toHaveLength(1);
    expect(ingestSteps({ ops }, 'e:9')).toHaveLength(1);
  });

  it('a joining device asks for big pages, then normal ones once caught up', async () => {
    const relay = new MemoryRelay();
    const pc = await fill(relay, 1_100);
    const phone = await ledger('page-phone');
    const asked: number[] = [];
    const engine = new SyncEngine(
      phone.db,
      phone.bus,
      'page-phone',
      batched(relay, 'page-phone', 100, asked),
      {
        pageSize: 500,
        now: () => T0 + 10_000_000,
      },
    );
    expect(await engine.syncOnce()).toMatchObject({ inserted: 1_100, blocked: null });
    expect(asked).toEqual([5_000]);
    await pc.add(3);
    asked.length = 0;
    expect(await engine.syncOnce()).toMatchObject({ inserted: 3, blocked: null });
    expect(asked).toEqual([500]);
  });

  it('a big page with a refused op is still applied in steps of at most INGEST_STEP_OPS (review #160)', async () => {
    const relay = new MemoryRelay();
    await fill(relay, 1_100);
    const phone = await ledger('page-phone');
    const asked: number[] = [];
    const inner = batched(relay, 'page-phone', 100, asked);
    // The page's last op is of a type this app does not know: everything before it is admitted.
    const withRefused: OpRelay = {
      ...inner,
      pull: async (cursor, limit, options) => {
        const page = await inner.pull(cursor, limit, options);
        const last = page.ops[page.ops.length - 1];
        if (!last) return page;
        const future: ChainedSyncOp = {
          ...last,
          id: 'op-future',
          seq: last.seq + 1,
          type: 'future.op',
        };
        const parts = page.parts ?? [];
        const tail = parts[parts.length - 1];
        return {
          ...page,
          ops: [...page.ops, future],
          ...(tail ? { parts: [...parts.slice(0, -1), { ...tail, ops: tail.ops + 1 }] } : {}),
        };
      },
    };
    const engine = new SyncEngine(phone.db, phone.bus, 'page-phone', withRefused, {
      pageSize: 500,
      now: () => T0 + 10_000_000,
    });
    const sizes: number[] = [];
    const ingest = phone.bus.ingestRemoteOps.bind(phone.bus);
    phone.bus.ingestRemoteOps = ((ops: Parameters<typeof ingest>[0], ...rest: unknown[]) => {
      sizes.push(ops.length);
      return ingest(ops, ...(rest as [Parameters<typeof ingest>[1]]));
    }) as typeof phone.bus.ingestRemoteOps;
    const report = await engine.syncOnce();
    expect(report.blocked).toMatchObject({ reason: 'update_app', opId: 'op-future' });
    expect(asked).toEqual([5_000]);
    // All 1,100 known ops are kept, never more than one step in a transaction.
    expect(sizes.reduce((a, n) => a + n, 0)).toBe(1_100);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(INGEST_STEP_OPS);
    // The page comes again (the cursor does not pass the refused op).
    expect((await engine.position()).pullCursor).toBeNull();
  });

  it('an interruption keeps the steps already applied, with their cursor; the next round goes on from there', async () => {
    const relay = new MemoryRelay();
    await fill(relay, 1_100);
    const phone = await ledger('page-phone');
    const asked: number[] = [];
    const engine = new SyncEngine(
      phone.db,
      phone.bus,
      'page-phone',
      batched(relay, 'page-phone', 100, asked),
      {
        pageSize: 500,
        now: () => T0 + 10_000_000,
      },
    );
    const ingest = phone.bus.ingestRemoteOps.bind(phone.bus);
    let calls = 0;
    phone.bus.ingestRemoteOps = (async (...args: Parameters<typeof ingest>) => {
      calls += 1;
      if (calls === 2) throw new Error('power cut');
      return ingest(...args);
    }) as typeof phone.bus.ingestRemoteOps;
    // The failed step is reported (the round stops there); what came before it stays.
    expect((await engine.syncOnce()).blocked).not.toBeNull();
    const held = async () =>
      Number(
        (
          await phone.db
            .selectFrom('ops')
            .select((eb) => eb.fn.countAll<number>().as('n'))
            .where('device_id', '=', 'page-pc')
            .executeTakeFirstOrThrow()
        ).n,
      );
    expect(await held()).toBe(500);
    expect((await engine.position()).pullCursor).toMatch(/:500$/);
    phone.bus.ingestRemoteOps = ingest;
    expect(await engine.syncOnce()).toMatchObject({ inserted: 600, blocked: null });
    expect(await held()).toBe(1_100);
  });
});
