/**
 * Tills syncing through the hub on the pharmacy's network (ADR-027), with real ledgers, real
 * commands, the real cloud transport tunnelled over framed channels, and a real `LanHub`: the
 * cloud is offline, and later comes back. Made-up data only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LanHub, memoryHubStore } from './hub.js';
import { testPharmacy, type TestDevice } from './testkit.js';
import {
  Switchable,
  T0,
  closeTills,
  count,
  newHub,
  openShift,
  roundAll,
  seed,
  sell,
  stock,
  till,
} from './tills.testkit.js';

afterEach(closeTills);
// Real ledgers and several engines per test: well under a second locally, slower on a busy runner.
vi.setConfig({ testTimeout: 60_000 });

/** Each device's batch ranges a hub holds: `device:from-to`. */
function ranges(hub: LanHub): string[] {
  const store = (hub as unknown as { opts: { store: ReturnType<typeof memoryHubStore> } }).opts
    .store;
  return [...store.data.entries()]
    .filter(([k]) => k.startsWith('r:'))
    .map(
      ([k, v]) =>
        `${k.split(':')[2]?.split('\u0000')[0] ?? ''}:${String(Number(k.split('\u0000')[1]))}-${String((v as { to: number }).to)}`,
    )
    .sort();
}

describe('LAN sync with the internet down (ADR-027)', () => {
  it('two phones and the PC stay in step through the hub, then everything reaches the cloud once', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const [pcKey, phoneKey, tabKey] = ph.devices as [TestDevice, TestDevice, TestDevice];
    const hub = new Switchable(newHub(ph));
    const cloud = new Switchable(newHub(ph)); // the cloud relay's contract, in memory
    cloud.up = false; // no internet all day
    const pc = await till(ph, pcKey, hub, cloud);
    const phone = await till(ph, phoneKey, hub, cloud, T0 + 111);
    const tab = await till(ph, tabKey, hub, cloud, T0 + 222);
    const all = [pc, phone, tab];

    await seed(pc);
    await openShift(pc);
    await roundAll(all, 'lan');
    await roundAll(all, 'lan');
    await openShift(phone);
    await openShift(tab);

    // A morning of sales on all three, syncing over the LAN only.
    for (let i = 0; i < 3; i++) {
      await sell(pc, 'prod-a', 2);
      await sell(phone, 'prod-a', 3);
      await sell(tab, 'prod-b', 1);
      await roundAll(all, 'cloud'); // fails: offline
      await roundAll(all, 'lan');
    }
    await roundAll(all, 'lan');

    for (const t of all) {
      expect(await stock(t, 'b-prod-a')).toBe(100 - 3 * 2 - 3 * 3);
      expect(await stock(t, 'b-prod-b')).toBe(100 - 3);
      expect(await count(t, 'sales')).toBe(9);
      expect(await t.lan.pendingCount()).toBe(0);
      expect(await t.cloud.pendingCount()).toBeGreaterThan(0); // the cloud has nothing yet
    }
    const opsEach = await count(pc, 'ops');
    expect(await count(phone, 'ops')).toBe(opsEach);
    expect(await count(tab, 'ops')).toBe(opsEach);

    // The hub PC is switched off: the phones keep selling; nothing is lost.
    hub.up = false;
    await sell(phone, 'prod-a', 1);
    await roundAll(all, 'lan');
    expect(await phone.lan.pendingCount()).toBe(1);
    hub.up = true;
    await roundAll(all, 'lan');
    await roundAll(all, 'lan');
    for (const t of all) expect(await stock(t, 'b-prod-a')).toBe(100 - 6 - 9 - 1);

    // The internet is back: every till's own ops reach the cloud, once.
    cloud.up = true;
    await roundAll(all, 'cloud');
    await roundAll(all, 'cloud');
    const heads = await cloud.hub.heads();
    for (const t of all) {
      const own = await t.db
        .selectFrom('ops')
        .select((eb) => eb.fn.max<number>('seq').as('seq'))
        .where('device_id', '=', t.id)
        .executeTakeFirst();
      expect(heads.devices[t.id]).toBe(Number(own?.seq));
      expect(await t.cloud.pendingCount()).toBe(0);
      // Nothing new from the cloud: everything already came over the LAN, and no op twice.
      expect(await count(t, 'ops')).toBe(opsEach + 1);
      expect(await count(t, 'sales')).toBe(10);
      // Two relays, two positions.
      const rows = await t.db
        .selectFrom('sync_state')
        .selectAll()
        .where('device_id', '=', t.id)
        .execute();
      expect(rows).toHaveLength(2);
    }
    // The same batch ranges on both relays: a bridge could copy any of them (ADR-027 §5).
    expect(ranges(cloud.hub)).toEqual(ranges(hub.hub));
  });

  it('a phone that only ever saw the LAN and one that only saw the cloud converge through a PC on both', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const [pcKey, phoneKey, tabKey] = ph.devices as [TestDevice, TestDevice, TestDevice];
    const hub = new Switchable(newHub(ph));
    const cloud = new Switchable(newHub(ph));
    const pc = await till(ph, pcKey, hub, cloud);
    const lanOnly = await till(ph, phoneKey, hub, new Switchable(newHub(ph)), T0 + 5);
    const cloudOnly = await till(ph, tabKey, new Switchable(newHub(ph)), cloud, T0 + 9);
    await seed(pc);
    await openShift(pc);
    for (const t of [pc, lanOnly, cloudOnly]) {
      await t.lan.syncOnce();
      await t.cloud.syncOnce();
    }
    await openShift(lanOnly);
    await openShift(cloudOnly);
    await sell(lanOnly, 'prod-a', 4);
    await sell(cloudOnly, 'prod-a', 6);
    for (let i = 0; i < 2; i++) {
      for (const t of [lanOnly, cloudOnly, pc]) {
        await t.lan.syncOnce();
        await t.cloud.syncOnce();
      }
    }
    // The PC sees both; each phone sees its own sale and, through its relay, the PC's ops only.
    expect(await stock(pc, 'b-prod-a')).toBe(90);
    expect(await stock(lanOnly, 'b-prod-a')).toBe(96);
    expect(await stock(cloudOnly, 'b-prod-a')).toBe(94);
    // Until LAN5's bridge copies the batches across, the phones wait for their own relay: an
    // honest limitation, stated in ADR-027 §5. Nothing diverges; nothing is lost.
  });
});
