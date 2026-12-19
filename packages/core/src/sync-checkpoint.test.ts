/**
 * Checkpointed replay (ADR-025 §7, SY4): a replay that starts from a copy of the projections must
 * give exactly what a full rebuild gives, never bring erased data back, and never trust a copy it
 * cannot vouch for. Made-up data only.
 */
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import {
  checkpointPosition,
  checkpointStats,
  PROJECTION_TABLES,
  REPLAY_PROGRESS_EVERY,
  replayProjections,
  takeCheckpoint,
} from './projections.js';
import { expectConverged, runScenario } from './sync-random.testkit.js';
import { allOps, newSimDevice, projectionSnapshot, simDispatch } from './sync-sim.testkit.js';
import { firstDifference } from './sync-sim.testkit.js';
import { rebuildProjections } from './projections.js';

const T0 = Date.UTC(2026, 11, 4, 8, 0, 0);

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('checkpointed replay equals a full rebuild (random sim)', () => {
  const SEEDS = Array.from({ length: 10 }, (_, i) => 7001 + i * 104_729);
  for (const profile of ['patients', 'mixed', 'skewed'] as const) {
    for (const replay of ['now', 'defer'] as const) {
      it(`${profile}, replay ${replay}: every seed converges and equals a rebuild`, async () => {
        const before = checkpointStats.restores;
        for (const seed of SEEDS) {
          const r = rng(seed ^ 0x5eed);
          const { devices, snapshots } = await runScenario(seed, 3, profile, async (d, ops) => {
            // Checkpoints at random idle moments, then the delivery (which may replay from one).
            if (r() < 0.4) await takeCheckpoint(d.db);
            await d.bus.ingestRemoteOps(ops, d.clockMs, { replay, pendingScrubs: true });
            if (replay === 'defer' && r() < 0.7) await d.bus.replayIfDue();
          });
          try {
            for (const d of devices) await d.bus.replayIfDue();
            const now = [];
            for (const d of devices) now.push(await projectionSnapshot(d.db));
            await expectConverged(seed, devices, replay === 'defer' ? now : snapshots);
          } finally {
            await Promise.all(devices.map((d) => d.db.destroy()));
          }
        }
        // The path under test really ran.
        expect(checkpointStats.restores - before).toBeGreaterThan(0);
      }, 600_000);
    }
  }
});

async function patientWithData(id = 'dev0') {
  const d = await newSimDevice(id, T0);
  await simDispatch(d, {
    type: 'patient.upserted',
    payload: {
      patientId: 'pat-1',
      createdAt: new Date(T0).toISOString(),
      fields: { name: 'Sim Patient Nakato', phone: '+256700000004' },
    },
  });
  await simDispatch(d, {
    type: 'patient.consent_recorded',
    payload: {
      patientId: 'pat-1',
      kind: 'records',
      granted: true,
      how: 'verbal',
      recordedAt: new Date(d.clockMs).toISOString(),
    },
  });
  await simDispatch(d, {
    type: 'patient.upserted',
    payload: { patientId: 'pat-1', fields: { allergiesText: 'Sim penicillin' } },
  });
  return d;
}

/** Every row of every table (checkpoint copies included) that holds `text`. */
async function tablesHolding(d: { db: Parameters<typeof projectionSnapshot>[0] }, text: string) {
  const tables = await sql<{ name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'
  `.execute(d.db);
  const out: string[] = [];
  for (const { name } of tables.rows) {
    const rows = await sql<Record<string, unknown>>`SELECT * FROM ${sql.table(name)}`.execute(d.db);
    if (rows.rows.some((row) => JSON.stringify(row).includes(text))) out.push(name);
  }
  return out;
}

describe('a checkpoint never brings erased data back', () => {
  it('an erase drops an older checkpoint; a replay from a newer one keeps the patient erased', async () => {
    const d = await patientWithData();
    const other = await newSimDevice('dev1', T0 + 50);
    try {
      expect(await takeCheckpoint(d.db)).toBe(true);
      // An edit after the checkpoint: the journal keeps the row as it was, name and all.
      await simDispatch(d, {
        type: 'patient.upserted',
        payload: { patientId: 'pat-1', fields: { address: 'Sim Road 5' } },
      });
      expect(await tablesHolding(d, 'Nakato')).toContain('ckpt_old_patients');
      await simDispatch(d, {
        type: 'patient.erased',
        payload: {
          patientId: 'pat-1',
          erasedAt: new Date(d.clockMs).toISOString(),
          basis: 'patient_request',
          scrubbedOps: {},
        },
      });
      // The copy taken before the erase is gone, with its tables.
      expect(await checkpointPosition(d.db)).toBeNull();
      expect(await tablesHolding(d, 'Nakato')).toEqual([]);
      expect(await tablesHolding(d, 'penicillin')).toEqual([]);
      // A newer checkpoint, a local op after it, then a late op from another device that sorts
      // between the two: with a global footprint it forces a replay FROM the checkpoint.
      expect(await takeCheckpoint(d.db)).toBe(true);
      const atCheckpoint = d.clockMs;
      await simDispatch(
        d,
        {
          type: 'product.upserted',
          payload: { productId: 'prod-here', fields: { brandName: 'Sim Here' } },
        },
        2_000,
      );
      other.clockMs = atCheckpoint;
      const before = checkpointStats.restores;
      await simDispatch(other, {
        type: 'product.upserted',
        payload: { productId: 'prod-late', fields: { brandName: 'Sim Late' } },
      });
      await d.bus.ingestRemoteOps(await allOps(other.db), d.clockMs, {
        footprint: () => 'global',
      });
      expect(checkpointStats.restores - before).toBe(1);
      const row = await d.db
        .selectFrom('patients')
        .select(['name', 'allergies_text'])
        .where('id', '=', 'pat-1')
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ name: 'Erased patient', allergies_text: null });
      expect(await tablesHolding(d, 'Nakato')).toEqual([]);
    } finally {
      await Promise.all([d.db.destroy(), other.db.destroy()]);
    }
  });

  it('withdrawing the records consent drops an older checkpoint holding the health data', async () => {
    const d = await patientWithData();
    try {
      expect(await takeCheckpoint(d.db)).toBe(true);
      await simDispatch(d, {
        type: 'patient.consent_recorded',
        payload: {
          patientId: 'pat-1',
          kind: 'records',
          granted: false,
          how: 'verbal',
          recordedAt: new Date(d.clockMs).toISOString(),
        },
      });
      expect(await checkpointPosition(d.db)).toBeNull();
      // The ops keep the history (ADR-024 §3: only an erasure scrubs them); no projection or copy does.
      expect(await tablesHolding(d, 'penicillin')).toEqual(['ops']);
    } finally {
      await d.db.destroy();
    }
  });
});

describe('a checkpoint that cannot be vouched for is not used', () => {
  /**
   * Takes a checkpoint, tampers, then writes a local op and ingests another device's op that sorts
   * either before the checkpoint (`early`) or BETWEEN the checkpoint and that local op: the latter
   * replays from the checkpoint when it can be vouched for, so a check removed shows up here.
   */
  async function withLateReplay(
    tamper: (d: Awaited<ReturnType<typeof patientWithData>>) => Promise<void>,
    { early = false }: { early?: boolean } = {},
  ) {
    const d = await patientWithData();
    const other = await newSimDevice('dev1', early ? T0 - 60_000 : T0);
    try {
      expect(await takeCheckpoint(d.db)).toBe(true);
      await tamper(d);
      const atCheckpoint = d.clockMs;
      // A local op 2 s after the checkpoint; the other device's op lands 1 s after it.
      await simDispatch(
        d,
        {
          type: 'product.upserted',
          payload: { productId: 'prod-here', fields: { brandName: 'Sim Here' } },
        },
        2_000,
      );
      if (!early) other.clockMs = atCheckpoint;
      await simDispatch(other, {
        type: 'product.upserted',
        payload: { productId: 'prod-late', fields: { brandName: 'Sim Late' } },
      });
      const before = checkpointStats.restores;
      await d.bus.ingestRemoteOps(await allOps(other.db), d.clockMs, {
        footprint: () => 'global',
      });
      const used = checkpointStats.restores - before;
      const snap = await projectionSnapshot(d.db);
      await rebuildProjections(d.db);
      expect(firstDifference(snap, await projectionSnapshot(d.db))).toBeNull();
      return { used, position: await checkpointPosition(d.db) };
    } finally {
      await Promise.all([d.db.destroy(), other.db.destroy()]);
    }
  }

  it('a late op sorting before the checkpoint drops it (the copy lacks that op)', async () => {
    const res = await withLateReplay(async () => {}, { early: true });
    expect(res).toEqual({ used: 0, position: null });
  });

  it('a late op sorting after it replays from the checkpoint (control for the checks below)', async () => {
    const res = await withLateReplay(async () => {});
    expect(res.used).toBe(1);
  });

  it('a changed hash at its position, or another projection version: full rebuild instead', async () => {
    for (const tamper of [
      async (d: Awaited<ReturnType<typeof patientWithData>>) => {
        const at = await checkpointPosition(d.db);
        if (!at) throw new Error('no checkpoint');
        await d.db
          .updateTable('ops')
          .set({ hash: 'f'.repeat(64) })
          .where('id', '=', at.id)
          .execute();
      },
      async (d: Awaited<ReturnType<typeof patientWithData>>) => {
        const row = await d.db
          .selectFrom('sync_local')
          .select('value')
          .where('key', '=', 'projection_checkpoint')
          .executeTakeFirstOrThrow();
        const meta = { ...JSON.parse(row.value), projectionVersion: 0 };
        await d.db
          .updateTable('sync_local')
          .set({ value: JSON.stringify(meta) })
          .where('key', '=', 'projection_checkpoint')
          .execute();
      },
    ]) {
      const res = await withLateReplay(tamper);
      expect(res.used).toBe(0);
    }
  });

  it('journals every projection table, and only those', async () => {
    const d = await patientWithData();
    try {
      await takeCheckpoint(d.db);
      const objs = await sql<{ type: string; name: string }>`
        SELECT type, name FROM sqlite_master WHERE substr(name, 1, 5) = 'ckpt_'
      `.execute(d.db);
      const tables = objs.rows.filter((o) => o.type === 'table').map((o) => o.name);
      expect(tables.sort()).toEqual(
        ['ckpt_ctl', 'ckpt_new', ...PROJECTION_TABLES.map((t) => `ckpt_old_${t}`)].sort(),
      );
      expect(objs.rows.filter((o) => o.type === 'trigger')).toHaveLength(
        PROJECTION_TABLES.length * 3,
      );
    } finally {
      await d.db.destroy();
    }
  });

  it('stays usable for the next late op: two replays in a row both start from it', async () => {
    const d = await patientWithData();
    const other = await newSimDevice('dev1', T0 + 30_000);
    try {
      expect(await takeCheckpoint(d.db)).toBe(true);
      const before = checkpointStats.restores;
      d.clockMs += 200_000; // this device writes on, ahead of the other's ops: they arrive late
      for (const id of ['prod-a', 'prod-b']) {
        await simDispatch(d, {
          type: 'patient.upserted',
          payload: { patientId: 'pat-1', fields: { address: `Sim Road ${id}` } },
        });
        await simDispatch(other, {
          type: 'product.upserted',
          payload: { productId: id, fields: { brandName: `Sim ${id}` } },
        });
        const have = new Set((await allOps(d.db)).map((o) => o.id));
        await d.bus.ingestRemoteOps(
          (await allOps(other.db)).filter((o) => !have.has(o.id)),
          d.clockMs,
          { footprint: () => 'global' },
        );
      }
      expect(checkpointStats.restores - before).toBe(2);
      expect(await checkpointPosition(d.db)).not.toBeNull();
      const snap = await projectionSnapshot(d.db);
      await rebuildProjections(d.db);
      expect(firstDifference(snap, await projectionSnapshot(d.db))).toBeNull();
    } finally {
      await Promise.all([d.db.destroy(), other.db.destroy()]);
    }
  });
});

describe('the journal covers every projection table, and only those can change by replay', () => {
  it('every table is either a projection (journaled, replayed) or a known device-local one', async () => {
    const d = await newSimDevice('dev0', T0);
    try {
      // Device-local state that no op derives: never replayed, never journaled.
      // prescription_images: photos stay on this computer (ADR-024); not a projection.
      const DEVICE_LOCAL = [
        'ops',
        'parked_carts',
        'pending_erasures',
        'sync_state',
        'sync_local',
        'prescription_images',
        // Wrong sign-in tries on this device (every `local_` table stays on its device).
        'local_sign_in_attempts',
        // PINs set on this device.
        'local_pins',
        // Credential ops this device restored from a backup with a stand-in payload (ADR-035).
        'local_restored_ops',
      ];
      const tables = await sql<{ name: string; sql: string }>`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 5) <> 'ckpt_'
      `.execute(d.db);
      const names = tables.rows.map((r) => r.name).sort();
      // A new table must be added to PROJECTION_TABLES (or here, if it is truly device-local):
      // otherwise a replay would not rebuild it and the journal would not cover it.
      expect(names).toEqual([...PROJECTION_TABLES, ...DEVICE_LOCAL].sort());
      // The journal keys rows by rowid, and triggers cannot sit on virtual tables.
      for (const t of tables.rows) {
        expect(t.sql, t.name).not.toMatch(/WITHOUT\s+ROWID/i);
        expect(t.sql, t.name).not.toMatch(/^CREATE\s+VIRTUAL/i);
      }
      // Once a checkpoint is set, each projection table has its three triggers.
      await simDispatch(d, {
        type: 'product.upserted',
        payload: { productId: 'p-1', fields: { brandName: 'Sim One' } },
      });
      expect(await takeCheckpoint(d.db)).toBe(true);
      const triggers = await sql<{ tbl_name: string }>`
        SELECT tbl_name FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, 5) = 'ckpt_'
      `.execute(d.db);
      for (const t of PROJECTION_TABLES) {
        expect(
          triggers.rows.filter((r) => r.tbl_name === t),
          t,
        ).toHaveLength(3);
      }
    } finally {
      await d.db.destroy();
    }
  });

  it('a row deleted and its rowid reused by a new row comes back exactly', async () => {
    const d = await newSimDevice('dev0', T0);
    try {
      for (const [key, value] of [
        ['pos.receiptFooter', 'Sim footer'],
        ['security.autoLockMinutes', 5],
      ] as const) {
        await simDispatch(d, { type: 'setting.changed', payload: { key, value } });
      }
      expect(await takeCheckpoint(d.db)).toBe(true);
      const before = await projectionSnapshot(d.db);
      const last = await sql<{ rid: number; key: string }>`
        SELECT rowid AS rid, key FROM settings ORDER BY rowid DESC LIMIT 1
      `.execute(d.db);
      const rid = Number(last.rows[0]?.rid);
      // Delete the newest row; a new row then takes the same rowid.
      await sql`DELETE FROM settings WHERE rowid = ${rid}`.execute(d.db);
      await sql`INSERT INTO settings (key, value_json) VALUES ('sim.other', '"x"')`.execute(d.db);
      const reused = await sql<{ rid: number }>`
        SELECT rowid AS rid FROM settings WHERE key = 'sim.other'
      `.execute(d.db);
      expect(Number(reused.rows[0]?.rid)).toBe(rid);
      // A replay from the checkpoint (nothing to re-apply after it) puts the row back as it was.
      await d.db
        .insertInto('sync_local')
        .values({ key: 'replay_due', value: new Date(T0).toISOString() })
        .execute();
      const used = checkpointStats.restores;
      expect(await d.bus.replayIfDue()).toBe(true);
      expect(checkpointStats.restores - used).toBe(1);
      expect(firstDifference(before, await projectionSnapshot(d.db))).toBeNull();
    } finally {
      await d.db.destroy();
    }
  });

  it('past its cap the journal stops and the checkpoint is not used: a full replay, still correct', async () => {
    const d = await patientWithData();
    const other = await newSimDevice('dev1', T0 - 60_000);
    try {
      expect(await takeCheckpoint(d.db)).toBe(true);
      await sql`UPDATE ckpt_ctl SET cap = 3 WHERE id = 1`.execute(d.db);
      for (let i = 0; i < 4; i += 1) {
        await simDispatch(d, {
          type: 'product.upserted',
          payload: { productId: `p-cap-${String(i)}`, fields: { brandName: `Sim ${String(i)}` } },
        });
      }
      const ctl = await sql<{ active: number; overflow: number }>`
        SELECT active, overflow FROM ckpt_ctl WHERE id = 1
      `.execute(d.db);
      expect(ctl.rows[0]).toEqual({ active: 0, overflow: 1 });
      await d.db
        .insertInto('sync_local')
        .values({ key: 'replay_due', value: new Date(T0).toISOString() })
        .execute();
      const used = checkpointStats.restores;
      expect(await d.bus.replayIfDue()).toBe(true);
      expect(checkpointStats.restores - used).toBe(0);
      expect(await checkpointPosition(d.db)).toBeNull();
      const snap = await projectionSnapshot(d.db);
      await rebuildProjections(d.db);
      expect(firstDifference(snap, await projectionSnapshot(d.db))).toBeNull();
      void other;
    } finally {
      await Promise.all([d.db.destroy(), other.db.destroy()]);
    }
  });
});

describe('replay progress', () => {
  it('reports 0, every REPLAY_PROGRESS_EVERY ops, and the end', async () => {
    const d = await newSimDevice('dev0', T0);
    try {
      for (let i = 0; i < 3; i++) {
        await simDispatch(d, {
          type: 'patient.upserted',
          payload: {
            patientId: `pat-${i}`,
            createdAt: new Date(T0).toISOString(),
            fields: { name: `Sim Patient ${i}` },
          },
        });
      }
      const total = (await allOps(d.db)).length;
      const seen: Array<[number, number]> = [];
      await d.db
        .transaction()
        .execute((trx) =>
          replayProjections(trx, { onProgress: (done, all) => seen.push([done, all]) }),
        );
      expect(seen[0]).toEqual([0, total]);
      expect(seen.at(-1)).toEqual([total, total]);
      for (const [done] of seen.slice(1, -1)) expect(done % REPLAY_PROGRESS_EVERY).toBe(0);
    } finally {
      await d.db.destroy();
    }
  });
});
