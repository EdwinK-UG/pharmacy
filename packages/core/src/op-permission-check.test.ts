/**
 * Changes to users, roles, settings and patient erasure are checked again on the device that
 * receives them (ADR-033): one that its author could not make is kept in the ledger but not
 * applied, and is listed for the owner. Made-up data only.
 */
import { describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import { listSyncConflicts, rebuildProjections } from './projections.js';
import {
  allOps,
  newSimDevice,
  projectionSnapshot,
  simDispatch,
  type SimDevice,
} from './sync-sim.testkit.js';

const T0 = Date.UTC(2026, 11, 1, 7, 0, 0);
const fast = { N: 2 ** 10, r: 8, p: 1 };

const mk = (userId: string, role: 'owner' | 'cashier', pin: string) =>
  buildUserCreatedPayload(
    {
      userId,
      displayName: userId,
      role,
      pin,
      password: role === 'owner' ? 'password-123' : null,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    { pin: fast, password: fast },
  );

async function missing(to: SimDevice, from: SimDevice) {
  const have = new Set((await allOps(to.db)).map((o) => o.id));
  return (await allOps(from.db)).filter((o) => !have.has(o.id));
}

async function exchange(a: SimDevice, b: SimDevice): Promise<void> {
  await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);
  await b.bus.ingestRemoteOps(await missing(b, a), b.clockMs);
}

const roleOf = async (d: SimDevice, id: string) =>
  (await d.db.selectFrom('users').select('role').where('id', '=', id).executeTakeFirst())?.role;

/** Two devices that share an owner and a cashier. */
async function twoDevices(): Promise<[SimDevice, SimDevice]> {
  const a = await newSimDevice('dev-a', T0);
  const b = await newSimDevice('dev-b', T0 + 5);
  a.actorUserId = 'usr-owner';
  await simDispatch(a, { type: 'user.created', payload: await mk('usr-owner', 'owner', '1111') });
  await simDispatch(a, { type: 'user.created', payload: await mk('usr-cash', 'cashier', '2222') });
  await exchange(a, b);
  return [a, b];
}

describe('changes from another device are checked again (ADR-033)', () => {
  it('a change its author could not make is kept but not applied, and listed', async () => {
    const [a, b] = await twoDevices();
    try {
      // Device b's own copy says otherwise; its bus lets the change through.
      await b.db.updateTable('users').set({ role: 'owner' }).where('id', '=', 'usr-cash').execute();
      b.actorUserId = 'usr-cash';
      const op = await simDispatch(b, {
        type: 'user.updated',
        payload: { userId: 'usr-owner', fields: { active: false } },
      });
      expect(op).not.toBeNull();
      await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);

      expect(await roleOf(a, 'usr-cash')).toBe('cashier');
      const owner = await a.db
        .selectFrom('users')
        .select('active')
        .where('id', '=', 'usr-owner')
        .executeTakeFirst();
      expect(owner?.active).toBe(1);
      expect((await allOps(a.db)).some((o) => o.id === op?.id)).toBe(true);
      const open = await listSyncConflicts(a.db);
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({
        kind: 'not_permitted',
        code: 'user.updated',
        winner_id: 'usr-cash',
        device_id: 'dev-b',
      });

      // Rebuilding from the ledger gives the same answer.
      const before = await projectionSnapshot(a.db);
      await rebuildProjections(a.db);
      expect(await projectionSnapshot(a.db)).toEqual(before);
    } finally {
      await Promise.all([a.db.destroy(), b.db.destroy()]);
    }
  });

  it("the owner's change from another device is applied as before", async () => {
    const [a, b] = await twoDevices();
    try {
      b.actorUserId = 'usr-owner';
      await simDispatch(b, {
        type: 'user.updated',
        payload: { userId: 'usr-cash', fields: { displayName: 'Till person' } },
      });
      await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);
      const row = await a.db
        .selectFrom('users')
        .select('display_name')
        .where('id', '=', 'usr-cash')
        .executeTakeFirst();
      expect(row?.display_name).toBe('Till person');
      expect(await listSyncConflicts(a.db)).toHaveLength(0);
    } finally {
      await Promise.all([a.db.destroy(), b.db.destroy()]);
    }
  });

  it('a device removal or a wholesale price from someone without the right is not applied', async () => {
    const [a, b] = await twoDevices();
    try {
      await b.db.updateTable('users').set({ role: 'owner' }).where('id', '=', 'usr-cash').execute();
      b.actorUserId = 'usr-cash';
      await simDispatch(b, {
        type: 'price_list.upserted',
        payload: { priceListId: 'pl-1', fields: { name: 'Clinics', kind: 'wholesale' } },
      });
      await simDispatch(b, {
        type: 'sync.device_removed',
        payload: {
          deviceId: 'dev-a',
          pubKey: 'a'.repeat(64),
          reason: 'lost',
          lastSeq: 0,
          removedAt: '2026-12-01T08:00:00.000Z',
        },
      });
      await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);
      const codes = (await listSyncConflicts(a.db)).map((c) => c.code).sort();
      expect(codes).toEqual(['price_list.upserted', 'sync.device_removed']);
      const lists = await a.db.selectFrom('price_lists').select('id').execute();
      expect(lists).toHaveLength(0);
    } finally {
      await Promise.all([a.db.destroy(), b.db.destroy()]);
    }
  });

  it('the owner can still set wholesale prices from another device', async () => {
    const [a, b] = await twoDevices();
    try {
      b.actorUserId = 'usr-owner';
      await simDispatch(b, {
        type: 'price_list.upserted',
        payload: { priceListId: 'pl-1', fields: { name: 'Clinics', kind: 'wholesale' } },
      });
      await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);
      const lists = await a.db.selectFrom('price_lists').select('id').execute();
      expect(lists).toHaveLength(1);
      expect(await listSyncConflicts(a.db)).toHaveLength(0);
    } finally {
      await Promise.all([a.db.destroy(), b.db.destroy()]);
    }
  });

  it('both devices end with the same data', async () => {
    const [a, b] = await twoDevices();
    try {
      await b.db.updateTable('users').set({ role: 'owner' }).where('id', '=', 'usr-cash').execute();
      b.actorUserId = 'usr-cash';
      await simDispatch(b, {
        type: 'setting.changed',
        payload: { key: 'pos.defaultSaleUnit', value: 'pack' },
      });
      await exchange(a, b);
      await rebuildProjections(b.db);
      expect(await projectionSnapshot(b.db)).toEqual(await projectionSnapshot(a.db));
      expect((await listSyncConflicts(a.db))[0]).toMatchObject({ code: 'setting.changed' });
    } finally {
      await Promise.all([a.db.destroy(), b.db.destroy()]);
    }
  });
});
