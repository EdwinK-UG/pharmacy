/**
 * A small multi-device simulator for sync tests (ADR-025). Each simulated device is a real
 * in-memory ledger with its own CommandBus; devices write ops with real commands (guards and all)
 * and exchange them the way a relay would, in any interleaving that keeps each device's own chain
 * in order. Test-only: it is not exported from the package.
 *
 * Made-up data only (the repository is public).
 */
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { CommandBus, type CommandContext, type LedgerCommand } from './command-bus.js';
import type { LedgerOpType, Op } from './ops.js';
import { rowToOp } from './projections.js';

/** Deterministic PRNG (mulberry32) so a failing seed can be replayed exactly. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = <T>(r: () => number, xs: readonly T[]): T => {
  const x = xs[Math.floor(r() * xs.length)];
  if (x === undefined) throw new Error('pick from empty list');
  return x;
};

export interface SimDevice {
  id: string;
  db: Kysely<LedgerDatabase>;
  bus: CommandBus;
  /** Simulated wall clock of this device (ms); each command advances it a little. */
  clockMs: number;
  shiftId: string;
  seqCounter: number;
  /** Who acts on this device (default `usr-sim`). */
  actorUserId?: string;
}

export const SIM_TENANT = 'ten-sim';
export const SIM_BRANCH = 'br-sim';

export async function newSimLedger(): Promise<Kysely<LedgerDatabase>> {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  return db;
}

export async function newSimDevice(id: string, clockMs: number): Promise<SimDevice> {
  const db = await newSimLedger();
  const bus = await CommandBus.open(db, id, 'unenforced');
  return { id, db, bus, clockMs, shiftId: `shift-${id}`, seqCounter: 0 };
}

export function simCtx(d: SimDevice): CommandContext {
  return {
    tenantId: SIM_TENANT,
    branchId: SIM_BRANCH,
    deviceId: d.id,
    actorUserId: d.actorUserId ?? 'usr-sim',
    nowMs: d.clockMs,
  };
}

/** Runs one command on the device; returns null when a guard refused it (that is a normal outcome). */
export async function simDispatch<T extends LedgerOpType>(
  d: SimDevice,
  cmd: LedgerCommand<T>,
  advanceMs = 1_000,
): Promise<Op<T> | null> {
  d.clockMs += advanceMs;
  try {
    return await d.bus.dispatch(cmd, simCtx(d));
  } catch (err) {
    if (process.env['SIM_DEBUG_ERR']) {
      console.log(`refused ${cmd.type}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}

/** Every op in the device's ledger, in the order it stored them (per device, seq order). */
export async function allOps(db: Kysely<LedgerDatabase>): Promise<Op[]> {
  const rows = await db
    .selectFrom('ops')
    .selectAll()
    .orderBy('device_id', 'asc')
    .orderBy('seq', 'asc')
    .execute();
  return rows.map((r) => rowToOp(r));
}

/** Tables that are device-local state, not projections of the ledger. */
// Device-local state, not derived from the ops: positions, marks, the upkeep queue of owed
// erasures, and the projection checkpoint (`ckpt_*`, a local copy).
const NOT_PROJECTIONS = new Set([
  'ops',
  'parked_carts',
  'sync_state',
  'sync_local',
  'pending_erasures',
]);

/**
 * Every projection table, every row, sorted: two devices that converged give equal snapshots.
 * Generic on purpose, so a projection added later is covered without touching the tests.
 */
export async function projectionSnapshot(
  db: Kysely<LedgerDatabase>,
): Promise<Record<string, string[]>> {
  const tables = await sql<{ name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'
    ORDER BY name
  `.execute(db);
  const out: Record<string, string[]> = {};
  for (const { name } of tables.rows) {
    if (NOT_PROJECTIONS.has(name) || name.startsWith('ckpt_')) continue;
    const rows = await sql<Record<string, unknown>>`SELECT * FROM ${sql.table(name)}`.execute(db);
    out[name] = rows.rows.map((r) => JSON.stringify(r)).sort();
  }
  return out;
}

/** The first table and row where two snapshots differ, for a readable failure message. */
export function firstDifference(
  a: Record<string, string[]>,
  b: Record<string, string[]>,
): string | null {
  for (const t of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[t] ?? [];
    const y = b[t] ?? [];
    if (x.length !== y.length) {
      const onlyA = x.filter((r) => !y.includes(r)).slice(0, 2);
      const onlyB = y.filter((r) => !x.includes(r)).slice(0, 2);
      return `${t}: ${String(x.length)} vs ${String(y.length)} rows; only in first ${JSON.stringify(onlyA)}; only in second ${JSON.stringify(onlyB)}`;
    }
    for (let i = 0; i < x.length; i += 1) {
      if (x[i] !== y[i]) return `${t}: ${x[i] ?? ''} vs ${y[i] ?? ''}`;
    }
  }
  return null;
}
