/**
 * Convergence under sync (ADR-025): devices that write concurrently while offline and then
 * exchange ops in ANY order (each device's own chain in order) end with identical projections,
 * equal to a rebuild from the ops in (hlc, id) order. Randomised with a fixed seed list, so a
 * failure names the seed that reproduces it. The simulation is in sync-random.testkit.ts.
 */
import { describe, expect, it } from 'vitest';
import { expectConverged, runScenario, typeCounts } from './sync-random.testkit.js';
import { allOps } from './sync-sim.testkit.js';

/** How often each ingest path ran, over the whole randomised suite (both must be exercised). */
const stats = { lateInPlace: 0, replays: 0, inOrder: 0 };

const SEEDS = process.env.SIM_SEED
  ? [Number(process.env.SIM_SEED)]
  : Array.from({ length: 20 }, (_, i) => 1000 + i * 7919);

describe('sync convergence (ADR-025)', () => {
  for (const [deviceCount, profile] of [
    [2, 'mixed'],
    [3, 'mixed'],
    [2, 'counter'],
    [3, 'counter'],
    [3, 'skewed'],
  ] as const) {
    for (const seed of SEEDS) {
      it(`${String(deviceCount)} devices, ${profile}, seed ${String(seed)}: all converge to the rebuild`, async () => {
        const { devices, snapshots } = await runScenario(
          seed,
          deviceCount,
          profile,
          async (d, ops) => {
            const res = await d.bus.ingestRemoteOps(ops, d.clockMs);
            if (res.replayed) stats.replays += 1;
            else if (res.late > 0) stats.lateInPlace += 1;
            else if (res.inserted > 0) stats.inOrder += 1;
          },
        );
        try {
          if (process.env.SIM_DEBUG) {
            for (const d of devices) {
              const ops = await allOps(d.db);
              const rel = ops.filter((o) =>
                JSON.stringify(o.payload).includes(process.env.SIM_DEBUG as string),
              );
              console.log(d.id, rel.map((o) => `${o.hlc} ${o.id} ${o.type}`).join('\n'));
              console.log(
                d.id,
                JSON.stringify(
                  await d.db
                    .selectFrom('sales')
                    .select(['id', 'status'])
                    .where('id', '=', process.env.SIM_DEBUG as string)
                    .execute(),
                ),
              );
            }
          }
          await expectConverged(seed, devices, snapshots);
        } finally {
          await Promise.all(devices.map((d) => d.db.destroy()));
        }
      }, 30_000);
    }
  }

  it('exercised every ingest path: in order, late ops in place, and replays', () => {
    if (process.env.SIM_SEED) return;
    console.log(`sync paths: ${JSON.stringify(stats)}`);
    if (process.env['SIM_TYPES']) console.log([...typeCounts].sort().join('\n'));
    expect(stats.inOrder).toBeGreaterThan(0);
    expect(stats.lateInPlace).toBeGreaterThan(0);
    expect(stats.replays).toBeGreaterThan(0);
  });

  it('a trading day on two devices: how often a replay is needed (review #84)', async () => {
    let deliveries = 0;
    let replaysNeeded = 0;
    for (const seed of [11, 22, 33, 44, 55]) {
      const { devices, snapshots } = await runScenario(seed, 2, 'day', async (d, ops) => {
        const res = await d.bus.ingestRemoteOps(ops, d.clockMs, { replay: 'defer' });
        if (res.inserted > 0) deliveries += 1;
        if (res.replayDue) replaysNeeded += 1;
        // Sync replays at most once per round, when the till is idle: here, right away.
        await d.bus.replayIfDue();
      });
      try {
        await expectConverged(seed, devices, snapshots);
      } finally {
        await Promise.all(devices.map((d) => d.db.destroy()));
      }
    }
    const rate = replaysNeeded / Math.max(1, deliveries);
    console.log(
      `trading day: ${String(replaysNeeded)} replays for ${String(deliveries)} deliveries (${(rate * 100).toFixed(1)}%)`,
    );
    // Recorded in ADR-025 §Consequences; this guards against a footprint change making replays
    // the norm again.
    expect(rate).toBeLessThan(0.25);
  }, 300_000);
});
