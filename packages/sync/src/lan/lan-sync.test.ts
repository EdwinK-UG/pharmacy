/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures read what they just wrote */
/**
 * Tills syncing through the hub on the pharmacy's network (ADR-027), with real ledgers, real
 * commands, the real cloud transport tunnelled over framed channels, and a real `LanHub`: the
 * cloud is offline, and later comes back. Made-up data only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYNC_PATHS, parseEnvelope } from '../cloud/protocol.js';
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
    // Each device sends only its own chain (ADR-027 §5): the LAN-only phone's sale reaches the
    // cloud when it gets internet, or through the hub's proxy (LAN5). Nothing diverges; nothing is
    // lost meanwhile.
  });
});

describe('a newer licence served by the hub (ADR-027 §4, review M-4)', () => {
  it('a till on an older revision gets it with its refusal, verifies it, and goes on with it', async () => {
    const { lanClient, testHub } = await import('./testkit.js');
    const { newerServedLicence } = await import('./transport.js');
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pc, phone] = ph.devices as [TestDevice, TestDevice];
    const hub = testHub(ph);
    const rev3 = ph.licence({ revision: 3 });
    await (await lanClient(hub, ph, pc, { licence: rev3 })).pullPage(null);
    const old = ph.licence();
    const t = await lanClient(hub, ph, phone, { licence: old });
    await expect(t.pullPage(null)).rejects.toThrow(/old copy of the licence/);
    const me = { deviceId: phone.deviceId, pubKey: phone.publicKeyHex };
    const newer = newerServedLicence(t, {
      current: old,
      device: me,
      trustedKeys: [ph.vendor.publicKeyHex],
    });
    expect(newer?.licence.revision).toBe(3);
    // Not from another vendor key, and not one that is not newer.
    expect(
      newerServedLicence(t, { current: old, device: me, trustedKeys: ['ab'.repeat(32)] }),
    ).toBeNull();
    expect(
      newerServedLicence(t, { current: rev3, device: me, trustedKeys: [ph.vendor.publicKeyHex] }),
    ).toBeNull();
    // One that no longer lists this device with its key is not installed from the LAN.
    expect(
      newerServedLicence(t, {
        current: old,
        device: { ...me, pubKey: 'cd'.repeat(32) },
        trustedKeys: [ph.vendor.publicKeyHex],
      }),
    ).toBeNull();
    // Installed, the till syncs on the LAN again.
    const again = await lanClient(hub, ph, phone, { licence: newer?.licence ?? old });
    expect((await again.pullPage(null)).ops).toEqual([]);
  });
});

describe('envelopes on the LAN (R2-P2)', () => {
  it('tills write version 1 batches to the hub, which keeps no readers', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const hub = new Switchable(newHub(ph));
    const cloud = new Switchable(newHub(ph));
    cloud.up = false;
    const versions: number[] = [];
    hub.through = async (r, send) => {
      if (r.method === 'POST' && new URL(r.url).pathname === SYNC_PATHS.push) {
        versions.push(parseEnvelope(new Uint8Array(await r.clone().arrayBuffer()))!.header.v);
      }
      return send(r);
    };
    const pc = await till(ph, pcKey, hub, cloud);
    const phone = await till(ph, phoneKey, hub, cloud, T0 + 111);
    await seed(pc);
    await roundAll([pc, phone], 'lan');
    await roundAll([pc, phone], 'lan');
    expect(versions.length).toBeGreaterThan(0);
    expect(new Set(versions)).toEqual(new Set([1]));
    expect((await hub.hub.heads()).readers).toBeUndefined();
  });
});
