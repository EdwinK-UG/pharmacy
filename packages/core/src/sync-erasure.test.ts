/**
 * Erasure guarantees under sync (ADR-024 section 6, ADR-025 §2, review of #84): only a chained
 * erase op vouches for an emptied patient record; a device-local "waiting for the erase" row never
 * makes the ledger valid, and is never accepted for this device's own ops. Made-up data only.
 */
import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonical.js';
import { SCRUB_PENDING_PREFIX } from './sync-order.js';
import { scrubbedUpsertPayload } from './patients.js';
import { verifyLedgerIntegrity } from './projections.js';
import { allOps, newSimDevice, simDispatch } from './sync-sim.testkit.js';

const T0 = Date.UTC(2026, 11, 4, 8, 0, 0);

describe('a waiting scrub never vouches', () => {
  it('a record emptied in the database stays reported, whatever sync_local says', async () => {
    const d = await newSimDevice('dev0', T0);
    try {
      const op = await simDispatch(d, {
        type: 'patient.upserted',
        payload: {
          patientId: 'pat-1',
          createdAt: new Date(T0).toISOString(),
          fields: { name: 'Sim Patient Nankya', allergiesText: null },
        },
      });
      expect(op).not.toBeNull();
      if (!op) return;
      expect((await verifyLedgerIntegrity(d.db)).valid).toBe(true);
      // Someone with the database file empties the record...
      await d.db
        .updateTable('ops')
        .set({ payload: canonicalJson(scrubbedUpsertPayload('pat-1', op.payload.createdAt)) })
        .where('id', '=', op.id)
        .execute();
      expect((await verifyLedgerIntegrity(d.db)).valid).toBe(false);
      // ...and adds a "waiting" row, in the old form and in the current one (with the right hash).
      for (const value of ['dev0', JSON.stringify({ deviceId: 'dev0', hash: op.hash })]) {
        await d.db
          .insertInto('sync_local')
          .values({ key: `${SCRUB_PENDING_PREFIX}${op.id}`, value })
          .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
          .execute();
        const anyDevice = await verifyLedgerIntegrity(d.db);
        expect(anyDevice.valid).toBe(false);
        // Told which device it is, the check never accepts the row for its own op at all.
        const own = await verifyLedgerIntegrity(d.db, { localDeviceId: 'dev0' });
        expect(own.valid).toBe(false);
        expect(own.pendingScrubs).toEqual([]);
        expect(own.hashChainErrors.map((e) => e.opId)).toContain(op.id);
      }
    } finally {
      await d.db.destroy();
    }
  });

  it("an emptied record of this device's own chain is refused at ingest, never left waiting", async () => {
    const a = await newSimDevice('dev0', T0);
    const again = await newSimDevice('dev0', T0); // the same till, reinstalled
    try {
      await simDispatch(a, {
        type: 'patient.upserted',
        payload: {
          patientId: 'pat-1',
          createdAt: new Date(T0).toISOString(),
          fields: { name: 'Sim Patient Nankya' },
        },
      });
      const ops = (await allOps(a.db)).map((o) =>
        o.type === 'patient.upserted'
          ? {
              ...o,
              payload: scrubbedUpsertPayload(
                'pat-1',
                (o.payload as { createdAt?: string }).createdAt,
              ),
            }
          : o,
      );
      await expect(
        again.bus.ingestRemoteOps(ops, again.clockMs, { pendingScrubs: true }),
      ).rejects.toMatchObject({ name: 'UnvouchedScrubError' });
      expect(await again.db.selectFrom('ops').select('id').execute()).toEqual([]);
    } finally {
      await Promise.all([a.db.destroy(), again.db.destroy()]);
    }
  });
});
