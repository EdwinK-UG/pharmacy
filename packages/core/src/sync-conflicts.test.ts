/**
 * The conflict scenarios of ADR-025 (sync-scenarios.testkit.ts), plus document numbers and HLC
 * bounds under sync. Made-up data only.
 */
import { describe, expect, it } from 'vitest';
import { SCENARIOS } from './sync-scenarios.testkit.js';
import { allOps, newSimDevice, simDispatch, type SimDevice } from './sync-sim.testkit.js';

const T0 = Date.UTC(2026, 10, 2, 7, 0, 0);

async function product(d: SimDevice, id = 'prod-x'): Promise<void> {
  await simDispatch(d, {
    type: 'product.upserted',
    payload: { productId: id, fields: { brandName: 'Sim Paracetamol 500', regClass: 'OTC' } },
  });
}

async function missing(to: SimDevice, from: SimDevice) {
  const have = new Set((await allOps(to.db)).map((o) => o.id));
  return (await allOps(from.db)).filter((o) => !have.has(o.id));
}

async function setup(n: number): Promise<SimDevice[]> {
  const ds: SimDevice[] = [];
  for (let i = 0; i < n; i += 1) ds.push(await newSimDevice(`dev${String(i)}`, T0 + i * 7));
  return ds;
}

describe('sync conflicts converge (ADR-025)', () => {
  for (const [name, run] of SCENARIOS) it(name, run);
});

describe('document numbers across devices (ADR-025)', () => {
  it('two devices whose ids end alike get separate receipt series once they have synced', async () => {
    const { nextDocumentNumber } = await import('./pos-rules.js');
    const a = await newSimDevice('dev-web-aaaa1234', T0);
    const b = await newSimDevice('dev-web-bbbb1234', T0 + 3);
    try {
      await product(a);
      expect(await nextDocumentNumber(a.db, 'RCP', a.id)).toBe('RCP-1234-000001');
      await product(b, 'prod-y');
      await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);
      await b.bus.ingestRemoteOps(await missing(b, a), b.clockMs);
      expect(await nextDocumentNumber(a.db, 'RCP', a.id)).toBe('RCP-AAAA1234-000001');
      expect(await nextDocumentNumber(b.db, 'RCP', b.id)).toBe('RCP-BBBB1234-000001');
    } finally {
      await Promise.all([a.db.destroy(), b.db.destroy()]);
    }
  });
});

describe('HLC bounds (review #84)', () => {
  it('a clock beyond 13 digits is refused instead of sorting before every op', async () => {
    const { HlcClock, formatHlc } = await import('./hlc.js');
    expect(() => formatHlc(10_000_000_000_000, 0, 'dev-x')).toThrow(RangeError);
    const c = new HlcClock('dev-x');
    expect(() => c.receive('9999999999999-ffff-dev-y', Date.UTC(2026, 11, 4))).toThrow(RangeError);
  });

  it('a phone with a fast clock does not make the PC look wound back', async () => {
    const [pc, phone] = await setup(2);
    if (!pc || !phone) throw new Error('setup');
    try {
      phone.clockMs = T0 + 6 * 3600_000; // six hours fast
      await product(phone, 'prod-fast');
      await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
      await product(pc, 'prod-pc');
      expect(pc.bus.clockBehindMs(pc.clockMs)).toBe(0);
      expect(pc.bus.clockBehindMs(pc.clockMs - 60_000)).toBe(60_000);
    } finally {
      await Promise.all([pc, phone].map((d) => d.db.destroy()));
    }
  });
});
