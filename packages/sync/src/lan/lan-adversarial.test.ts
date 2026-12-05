/**
 * A hub that lies, ops replayed, a device removed (ADR-027 §4): the local relay is trusted for
 * availability only, exactly like the cloud relay. Every check that stops it is the tills' own.
 * Real ledgers and engines; the "lying hub" rewrites the real hub's answers on their way out.
 */
import { createDeviceProof, signRemovalNotice, type RemovalNotice } from '@dawa/licensing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveSyncKeys, sealBatch } from '../cloud/crypto.js';
import { SYNC_PATHS, fromB64u, toB64u, type PullResponse } from '../cloud/protocol.js';
import { chain } from '../cloud/testkit.js';
import {
  LanDeviceRefusedError,
  SyncBatchError,
  SyncHttpError,
  asOpRelay,
} from '../cloud/transport.js';
import { LAN_NOTICES_PATH, type LanHub } from './hub.js';
import { SyncEngine, SyncRoundTimeoutError } from '../engine.js';
import { LanRemovalNotTakenError, headsAgainstLedger, lanOpRelay } from './transport.js';
import { lanClient, testPharmacy, type TestDevice, type TestPharmacy } from './testkit.js';
import {
  Switchable,
  T0,
  closeTills,
  count,
  newHub,
  openShift,
  presentVia,
  seed,
  sell,
  stock,
  till,
  type Till,
} from './tills.testkit.js';

afterEach(closeTills);
// Real ledgers and several engines per test: well under a second locally, slower on a busy runner.
vi.setConfig({ testTimeout: 60_000 });

/** The hub's pull answers, rewritten by `lie` (everything else passes untouched). */
function lying(
  hub: Switchable,
  lie: (page: PullResponse) => PullResponse | Promise<PullResponse>,
): void {
  hub.through = async (r, send) => {
    const res = await send(r);
    if (new URL(r.url).pathname !== SYNC_PATHS.pull || res.status !== 200) return res;
    const page = (await res.json()) as PullResponse;
    return new Response(JSON.stringify(await lie(page)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

function honest(hub: Switchable): void {
  hub.through = (r, send) => send(r);
}

async function shop(ph: TestPharmacy) {
  const [pcKey, phoneKey, tabKey] = ph.devices as [TestDevice, TestDevice, TestDevice];
  const hub = new Switchable(newHub(ph));
  const cloud = new Switchable(newHub(ph));
  cloud.up = false;
  const pc = await till(ph, pcKey, hub, cloud);
  const phone = await till(ph, phoneKey, hub, cloud, T0 + 50);
  await seed(pc);
  await openShift(pc);
  await pc.lan.syncOnce();
  return { hub, cloud, pc, phone, pcKey, phoneKey, tabKey };
}

async function cursorOf(t: Till): Promise<string | null> {
  return (await t.lan.position()).pullCursor;
}

describe('a lying hub (ADR-027 §4)', () => {
  it('cannot hold a round past its limit (60 s in the app) with slow answers', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const { hub, pc, phone } = await shop(ph);
    let wall = 0;
    hub.through = async (r, send) => {
      wall += 40_000; // slow answers, one after another
      return send(r);
    };
    const engine = new SyncEngine(
      phone.db,
      phone.bus,
      'dev-phone',
      lanOpRelay(phone.lanTransport),
      {
        pageSize: 2,
        replay: 'now',
        discardCheckpointOnReset: false,
        roundTimeoutMs: 30_000,
        clock: () => wall,
      },
    );
    const err = await engine.syncOnce().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncRoundTimeoutError);
    // What was applied stays applied; the next rounds go on from there and finish.
    const after = await engine.position();
    expect(after.pullCursor).not.toBeNull();
    for (let i = 0; i < 20; i++) {
      const r = await engine.syncOnce().catch((e: unknown) => e);
      if (!(r instanceof SyncRoundTimeoutError)) break;
    }
    expect(await count(phone, 'ops')).toBe(await count(pc, 'ops'));
  });

  it('cannot change a byte of a batch: the till refuses it, applies nothing, and keeps its place', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const { hub, phone } = await shop(ph);
    lying(hub, (page) => ({
      ...page,
      batches: page.batches.map((b, i) => {
        if (i !== 0) return b;
        const bytes = fromB64u(b.data);
        bytes[bytes.length - 20] = (bytes[bytes.length - 20] ?? 0) ^ 1; // one bit of ciphertext
        return { ...b, data: toB64u(bytes) };
      }),
    }));
    await expect(phone.lan.syncOnce()).rejects.toBeInstanceOf(SyncBatchError);
    expect(await count(phone, 'ops')).toBe(0);
    expect(await cursorOf(phone)).toBeNull();
    honest(hub);
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    expect(await stock(phone, 'b-prod-a')).toBe(100);
  });

  it('cannot pass one till’s batch off as another’s', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const { hub, phone } = await shop(ph);
    lying(hub, (page) => ({
      ...page,
      batches: page.batches.map((b) => ({ ...b, device: 'dev-tab' })),
    }));
    const err = await phone.lan.syncOnce().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBatchError);
    expect((err as SyncBatchError).reason.code).toBe('bad_batch');
    expect(await count(phone, 'ops')).toBe(0);
  });

  it('cannot forge a till’s ops, even with the pharmacy’s sync key: the author’s signature is checked', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const { hub, phone, tabKey } = await shop(ph);
    // Someone with the sync key and the TAB's device key seals ops in the PC's name.
    const keys = await deriveSyncKeys(ph.syncKey, ph.licence().licenceId);
    const forged = await sealBatch(keys, 'dev-pc', await chain('dev-pc', 6, 1), (purpose, bind) =>
      Promise.resolve(
        createDeviceProof({
          deviceId: 'dev-pc',
          secretKeyHex: tabKey.secretKeyHex,
          licenceId: ph.licence().licenceId,
          purpose,
          nowMs: Date.now(),
          bind,
        }),
      ),
    );
    lying(hub, (page) => ({
      ...page,
      batches: [...page.batches, { cursor: page.next, device: 'dev-pc', data: toB64u(forged) }],
    }));
    const err = await phone.lan.syncOnce().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBatchError);
    expect((err as SyncBatchError).reason.code).toBe('bad_signature');
  });

  it('withholding a batch is a gap: nothing after it from that till is applied, and it catches up later', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const { hub, pc, phone } = await shop(ph);
    await phone.lan.syncOnce();
    await sell(pc, 'prod-a', 5);
    await pc.lan.syncOnce();
    await sell(pc, 'prod-a', 7);
    await pc.lan.syncOnce();
    // The hub hides the first of the PC's two new batches.
    let hid = false;
    lying(hub, (page) => ({
      ...page,
      batches: page.batches.filter((b) => {
        if (!hid && b.device === 'dev-pc') {
          hid = true;
          return false;
        }
        return true;
      }),
    }));
    const report = await phone.lan.syncOnce();
    expect(report.blocked?.reason).toBe('gap');
    expect(await stock(phone, 'b-prod-a')).toBe(100);
    honest(hub);
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    expect(await stock(phone, 'b-prod-a')).toBe(88);
  });

  it('replaying ops (a batch twice in a page, an old page again) adds nothing twice', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const { hub, pc, phone } = await shop(ph);
    await phone.lan.syncOnce();
    await sell(pc, 'prod-a', 3);
    await pc.lan.syncOnce();
    let first: PullResponse | null = null;
    lying(hub, (page) => {
      if (page.batches.length > 0) first ??= page;
      return { ...page, batches: [...page.batches, ...page.batches] };
    });
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    expect(await count(phone, 'sales')).toBe(1);
    // Later the hub serves that old page again, as if it were new.
    lying(hub, (page) => (first ? { ...first, next: page.next, head: page.head } : page));
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    expect(await count(phone, 'sales')).toBe(1);
    expect(await stock(phone, 'b-prod-a')).toBe(97);
    expect(await count(phone, 'ops')).toBe(await count(pc, 'ops'));
  });
});

describe('a removed device on the LAN (ADR-027 §4)', () => {
  async function removedTab() {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const [pcKey, phoneKey, tabKey] = ph.devices as [TestDevice, TestDevice, TestDevice];
    const notices: RemovalNotice[] = [];
    const hub = new Switchable(newHub(ph));
    const cloud = new Switchable(newHub(ph));
    cloud.up = false;
    const pc = await till(ph, pcKey, hub, cloud);
    // Global notices are kept from the cloud side only (M5).
    const phone = await till(
      ph,
      phoneKey,
      hub,
      cloud,
      T0 + 50,
      {},
      {
        onNotices: (ns) => Promise.resolve(void notices.push(...ns)),
      },
    );
    const tabNotices: RemovalNotice[] = [];
    const tab = await till(
      ph,
      tabKey,
      hub,
      cloud,
      T0 + 90,
      {},
      {
        onNotices: (ns) => Promise.resolve(void tabNotices.push(...ns)),
      },
    );
    await seed(pc);
    await openShift(pc);
    for (const t of [pc, phone, tab]) await t.lan.syncOnce();
    await openShift(tab);
    await sell(tab, 'prod-b', 2);
    await tab.lan.syncOnce();
    await phone.lan.syncOnce();
    // The tab is stolen: the owner removes it on the PC, at its last change the PC holds.
    const last = await tab.db
      .selectFrom('ops')
      .select(['seq', 'hash'])
      .where('device_id', '=', 'dev-tab')
      .orderBy('seq', 'desc')
      .executeTakeFirstOrThrow();
    const notice = signRemovalNotice(
      {
        v: 1,
        licenceId: ph.licence().licenceId,
        deviceId: 'dev-tab',
        pubKey: tabKey.publicKeyHex,
        lastSeq: last.seq,
        lastHash: last.hash,
        reason: 'lost',
        by: 'dev-pc',
        at: '2026-12-05T10:00:00Z',
      },
      pcKey.secretKeyHex,
    );
    // The PC presents it to the hub (provisional until the cloud confirms it).
    expect(await presentVia(hub, ph, pcKey, [notice])).toBe(1);
    return { ph, hub, pc, phone, tab, notices, tabNotices, notice, phoneKey, tabKey, pcKey };
  }

  it('the hub refuses the removed device, and every till learns the removal from the hub', async () => {
    const { phone, tab, notices } = await removedTab();
    await sell(tab, 'prod-b', 9); // the thief keeps selling
    const err = await tab.lan.syncOnce().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanDeviceRefusedError);
    expect((err as LanDeviceRefusedError).code).toBe('device_removed');
    await phone.lan.syncOnce();
    // Learned for the LAN only: bounds that relay, never kept as a global notice (M5).
    expect(phone.lanTransport.removalNotices().map((n) => n.deviceId)).toEqual(['dev-tab']);
    expect(notices).toEqual([]);
    expect(phone.cloudTransport.removalNotices()).toEqual([]);
    expect(await stock(phone, 'b-prod-b')).toBe(98);
  });

  it('a device_removed from the hub (signed by the hub PC) locks nothing and saves no global notice (M6)', async () => {
    const { tab, tabNotices } = await removedTab();
    const err = await tab.lan.syncOnce().catch((e: unknown) => e);
    expect((err as LanDeviceRefusedError).code).toBe('device_removed');
    // Its own type, not a SyncHttpError: what locks on the cloud's refusal never matches it.
    expect(err).toBeInstanceOf(LanDeviceRefusedError);
    expect(err).not.toBeInstanceOf(SyncHttpError);
    expect((err as Error).name).toBe('LanDeviceRefusedError');
    // Only "refused on this LAN": nothing global, and the tab still works.
    expect(tabNotices).toEqual([]);
    expect(tab.cloudTransport.removalNotices()).toEqual([]);
    await sell(tab, 'prod-b', 1);
    expect(await count(tab, 'sales')).toBe(2);
  });

  it('a lying hub that keeps serving the removed device’s later ops is refused by the tills', async () => {
    const { ph, phone, tab, notice, phoneKey } = await removedTab();
    await phone.lan.syncOnce();
    // The thief's later sale reaches a hub that ignores removals…
    await sell(tab, 'prod-b', 9);
    // …a hub that ignores removals takes the tab's whole chain.
    const rogue = new Switchable(newHub(ph));
    const ops = await tab.db
      .selectFrom('ops')
      .selectAll()
      .where('device_id', '=', 'dev-tab')
      .orderBy('seq')
      .execute();
    const tabTransport = await lanClient(rogue.hub, ph, ph.devices[2] as TestDevice);
    const relay = asOpRelay(tabTransport);
    await relay.push(
      'dev-tab',
      ops.map((r) => ({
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
      })),
    );
    // …and ignores the notices tills present.
    rogue.through = (r, send) =>
      new URL(r.url).pathname === LAN_NOTICES_PATH
        ? Promise.resolve(Response.json({ accepted: 0 }))
        : send(r);
    // The phone, on the rogue hub, with the notice as a global one (the cloud confirmed it): a
    // global notice bounds every relay, and a hub's page cannot lift it. A LAN status, not a block.
    const phoneOnRogue = await till(ph, phoneKey, rogue, new Switchable(newHub(ph)), T0 + 60, {
      savedNotices: [notice],
    });
    const err = await phoneOnRogue.lan.syncOnce().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanRemovalNotTakenError);
    expect((err as LanRemovalNotTakenError).deviceIds).toEqual(['dev-tab']);
    expect(await count(phoneOnRogue, 'sales')).toBe(0);
    // Its cloud sync is untouched.
    expect((await phoneOnRogue.cloud.syncOnce()).blocked).toBeNull();
  });

  it('a till presents a global notice the hub lacks before it pulls: the hub drops the batches, the pull goes on (M9)', async () => {
    const { ph, tab, notice, phoneKey } = await removedTab();
    await sell(tab, 'prod-b', 9); // the thief's later sale…
    // …reaches a fresh hub (the hub PC was offline when the cloud learned the removal).
    const fresh = new Switchable(newHub(ph));
    const tabRelay = asOpRelay(await lanClient(fresh.hub, ph, ph.devices[2] as TestDevice));
    const ops = await tab.db
      .selectFrom('ops')
      .selectAll()
      .where('device_id', '=', 'dev-tab')
      .orderBy('seq')
      .execute();
    for (const r of ops) {
      await tabRelay.push('dev-tab', [
        {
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
        },
      ]);
    }
    expect((await fresh.hub.heads()).devices['dev-tab']).toBe(ops.length);
    // The phone holds the removal as global (the cloud gave it).
    const phoneOnFresh = await till(ph, phoneKey, fresh, new Switchable(newHub(ph)), T0 + 60, {
      savedNotices: [notice],
    });
    expect((await phoneOnFresh.lan.syncOnce()).blocked).toBeNull();
    // The hub took it and dropped the batches past the bound; the phone has the sale before it.
    expect((await fresh.hub.heads()).devices['dev-tab']).toBe(notice.lastSeq);
    expect(phoneOnFresh.lanTransport.fixedNoticesMissingFromRelay()).toEqual([]);
    expect(await count(phoneOnFresh, 'sales')).toBe(1);
    // The next round presents nothing.
    expect((await phoneOnFresh.lan.syncOnce()).blocked).toBeNull();
  });

  it('a hostile high-bound notice the hub holds for the key: the real global one is presented; refused, it is the LAN status (review M-1)', async () => {
    const { ph, tab, notice, phoneKey, pcKey, tabKey } = await removedTab();
    await sell(tab, 'prod-b', 9); // the thief's later sale
    const ops = await tab.db
      .selectFrom('ops')
      .selectAll()
      .where('device_id', '=', 'dev-tab')
      .orderBy('seq')
      .execute();
    const pushAll = async (hub: LanHub) => {
      const relay = asOpRelay(await lanClient(hub, ph, tabKey));
      for (const r of ops) {
        await relay.push('dev-tab', [
          {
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
          },
        ]);
      }
    };
    // A hostile writable till got a harmless-looking notice with a huge bound in first.
    const hostile = signRemovalNotice(
      {
        v: 1,
        licenceId: ph.licence().licenceId,
        deviceId: 'dev-tab',
        pubKey: tabKey.publicKeyHex,
        lastSeq: 1_000_000,
        lastHash: '',
        reason: 'lost',
        by: 'dev-pc',
        at: '2026-12-05T09:00:00Z',
      },
      pcKey.secretKeyHex,
    );
    // An honest hub: the phone's real (global) notice still counts as missing, is presented, and
    // its lower bound is enforced: the round goes on.
    const honest = new Switchable(newHub(ph));
    await pushAll(honest.hub);
    expect(await presentVia(honest, ph, pcKey, [hostile])).toBe(1);
    const phone = await till(ph, phoneKey, honest, new Switchable(newHub(ph)), T0 + 60, {
      savedNotices: [notice],
    });
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    expect((await honest.hub.heads()).devices['dev-tab']).toBe(notice.lastSeq);
    expect(phone.lanTransport.fixedNoticesMissingFromRelay()).toEqual([]);
    // A hub that will not take it (and serves the hostile one): the LAN status, not a block.
    const rogue = new Switchable(newHub(ph));
    await pushAll(rogue.hub);
    expect(await presentVia(rogue, ph, pcKey, [hostile])).toBe(1);
    rogue.through = (r, send) =>
      new URL(r.url).pathname === LAN_NOTICES_PATH
        ? Promise.resolve(Response.json({ accepted: 0 }))
        : send(r);
    const phone2 = await till(ph, phoneKey, rogue, new Switchable(newHub(ph)), T0 + 60, {
      savedNotices: [notice],
    });
    const err = await phone2.lan.syncOnce().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanRemovalNotTakenError);
    expect(err).not.toBeInstanceOf(SyncBatchError);
    // The hub serves a notice for the key, but not one that covers the real bound: the real one
    // still counts as missing, so it is presented again on later rounds.
    expect(phone2.lanTransport.fixedNoticesMissingFromRelay().map((n) => n.sig)).toEqual([
      notice.sig,
    ]);
  });

  it('a forged or rule-breaking notice served by a hub changes nothing', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const { hub, pc, phone, tabKey } = await shop(ph);
    // The newest device "removes" the oldest (not allowed), and garbage.
    const backwards = signRemovalNotice(
      {
        v: 1,
        licenceId: ph.licence().licenceId,
        deviceId: 'dev-pc',
        pubKey: (ph.devices[0] as TestDevice).publicKeyHex,
        lastSeq: 0,
        lastHash: '',
        reason: 'lost',
        by: 'dev-tab',
        at: '2026-12-05T10:00:00Z',
      },
      tabKey.secretKeyHex,
    );
    lying(hub, (page) => ({ ...page, removals: [backwards, { v: 1, junk: true }] }));
    await sell(pc, 'prod-a', 2);
    await pc.lan.syncOnce();
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    expect(await stock(phone, 'b-prod-a')).toBe(98);
  });
});

describe('notices on the LAN are scoped to the LAN (M1, M5)', () => {
  async function threeTills() {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const [pcKey, phoneKey, tabKey] = ph.devices as [TestDevice, TestDevice, TestDevice];
    const hub = new Switchable(newHub(ph));
    const cloud = new Switchable(newHub(ph));
    const pc = await till(ph, pcKey, hub, cloud);
    const phone = await till(ph, phoneKey, hub, cloud, T0 + 50);
    const tab = await till(ph, tabKey, hub, cloud, T0 + 90);
    await seed(pc);
    await openShift(pc);
    for (const t of [pc, phone, tab]) {
      await t.cloud.syncOnce();
      await t.lan.syncOnce();
    }
    await openShift(tab);
    for (const t of [pc, phone, tab]) await t.cloud.syncOnce();
    return { ph, hub, cloud, pc, phone, tab, pcKey, tabKey };
  }

  async function headOf(t: Till, device: string) {
    return t.db
      .selectFrom('ops')
      .select(['seq', 'hash'])
      .where('device_id', '=', device)
      .orderBy('seq', 'desc')
      .executeTakeFirstOrThrow();
  }

  it('a bound below what the hub holds drops those batches; a till that never pulled them is not stuck', async () => {
    const { ph, hub, cloud, pc, phone, tab, pcKey, tabKey } = await threeTills();
    const bound = await headOf(tab, 'dev-tab'); // the cloud's head of the tab
    cloud.up = false; // the tab's later sales go to the LAN only
    await sell(tab, 'prod-b', 3);
    await sell(tab, 'prod-b', 4);
    await tab.lan.syncOnce();
    const notice = signRemovalNotice(
      {
        v: 1,
        licenceId: ph.licence().licenceId,
        deviceId: 'dev-tab',
        pubKey: tabKey.publicKeyHex,
        lastSeq: bound.seq,
        lastHash: bound.hash,
        reason: 'lost',
        by: 'dev-pc',
        at: '2026-12-05T10:00:00Z',
      },
      pcKey.secretKeyHex,
    );
    expect(await presentVia(hub, ph, pcKey, [notice])).toBe(1);
    // The phone never pulled the tab's LAN-only sales: its LAN round runs to the end.
    const r = await phone.lan.syncOnce();
    expect(r.blocked).toBeNull();
    expect(await stock(phone, 'b-prod-b')).toBe(100); // those sales are lost, as accepted
    void pc;
  });

  it('a forged low-bound notice never stops the cloud, and the hub drops it when the cloud denies it', async () => {
    const { ph, hub, cloud, phone, tab, pcKey, tabKey } = await threeTills();
    // The tab sells; the cloud and the LAN both get it.
    await sell(tab, 'prod-b', 5);
    await tab.cloud.syncOnce();
    await tab.lan.syncOnce();
    // A hostile till (older than the tab) signs a bound at the tab's first op and presents it.
    const first = await tab.db
      .selectFrom('ops')
      .select(['seq', 'hash'])
      .where('device_id', '=', 'dev-tab')
      .orderBy('seq', 'asc')
      .executeTakeFirstOrThrow();
    const forged = signRemovalNotice(
      {
        v: 1,
        licenceId: ph.licence().licenceId,
        deviceId: 'dev-tab',
        pubKey: tabKey.publicKeyHex,
        lastSeq: first.seq,
        lastHash: first.hash,
        reason: 'lost',
        by: 'dev-pc',
        at: '2026-12-05T10:00:00Z',
      },
      pcKey.secretKeyHex,
    );
    await presentVia(hub, ph, pcKey, [forged]);
    // On the LAN the tab is refused, and the phone does not see its sale there…
    expect(
      (await tab.lan.syncOnce().catch((e: unknown) => e)) as LanDeviceRefusedError,
    ).toMatchObject({
      code: 'device_removed',
    });
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    // …but its cloud sync is untouched: the notice was never the cloud's (no global bound).
    expect((await phone.cloud.syncOnce()).blocked).toBeNull();
    expect(await stock(phone, 'b-prod-b')).toBe(95);
    // The hub PC asks the cloud: not removed there. The notice goes; the tab is served again.
    for (const n of await hub.hub.provisionalNotices()) await hub.hub.confirmNotice(n, 'denied');
    expect((await tab.lan.syncOnce()).blocked).toBeNull();
    expect(await presentVia(hub, ph, pcKey, [forged])).toBe(0); // never taken again
    void cloud;
  });

  it('a denied notice is dropped by every till: LAN pulls go on and the device’s batches are ingested (M7)', async () => {
    const { ph, hub, cloud, phone, tab, pcKey, tabKey } = await threeTills();
    cloud.up = false; // offline: the LAN only
    await sell(tab, 'prod-b', 5);
    const first = await headOf(tab, 'dev-tab');
    await sell(tab, 'prod-b', 6);
    const forged = signRemovalNotice(
      {
        v: 1,
        licenceId: ph.licence().licenceId,
        deviceId: 'dev-tab',
        pubKey: tabKey.publicKeyHex,
        lastSeq: first.seq,
        lastHash: first.hash,
        reason: 'lost',
        by: 'dev-pc',
        at: '2026-12-05T10:00:00Z',
      },
      pcKey.secretKeyHex,
    );
    await presentVia(hub, ph, pcKey, [forged]);
    await tab.lan.syncOnce().catch(() => undefined); // refused on the LAN
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    expect(phone.lanTransport.removalNotices()).toHaveLength(1);
    expect(await stock(phone, 'b-prod-b')).toBe(100);
    // The cloud denies it (the hub PC asked): the hub drops it, and so does every till.
    for (const n of await hub.hub.provisionalNotices()) await hub.hub.confirmNotice(n, 'denied');
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    expect(phone.lanTransport.removalNotices()).toEqual([]);
    // The tab pushes everything again; the phone ingests both sales.
    expect((await tab.lan.syncOnce()).blocked).toBeNull();
    expect((await phone.lan.syncOnce()).blocked).toBeNull();
    expect(await stock(phone, 'b-prod-b')).toBe(89);
  });
});

describe('forks across relays and the LAN epoch (ADR-027 §2a, §3)', () => {
  it('a device whose chain on the hub differs from its ledger gets the fork block, not a skip', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const hub = new Switchable(newHub(ph));
    const cloud = new Switchable(newHub(ph));
    cloud.up = false;
    const pc = await till(ph, pcKey, hub, cloud);
    await seed(pc);
    await openShift(pc);
    await pc.lan.syncOnce();
    // The PC is restored from an older backup on another disk (same device, same key): it
    // writes a different history and meets the hub that holds the first.
    const restored = await till(ph, pcKey, hub, cloud, T0 + 5_000);
    void phoneKey;
    await openShift(restored);
    const r = await restored.lan.syncOnce();
    // Its pull brings its own later ops back first, which do not continue its ledger: a fork.
    expect(r.blocked?.reason).toBe('fork');
  });

  it('a new hub epoch keeps each till’s projection checkpoint (no full replay for nothing)', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const hub = new Switchable(newHub(ph));
    const cloud = new Switchable(newHub(ph));
    cloud.up = false;
    const pc = await till(ph, pcKey, hub, cloud);
    const phone = await till(ph, phoneKey, hub, cloud, T0 + 50);
    await seed(pc);
    await pc.lan.syncOnce();
    await phone.lan.syncOnce();
    const discard = vi.spyOn(phone.bus, 'discardCheckpoint');
    await hub.hub.startAfresh(); // a new, empty file
    await pc.lan.syncOnce();
    const r = await phone.lan.syncOnce();
    expect(r.blocked).toBeNull();
    expect(discard).not.toHaveBeenCalled();
    expect(await stock(phone, 'b-prod-a')).toBe(100);
  });

  it('a relay whose heads disagree with this till’s ledger is reported', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone', 'dev-tab']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const hub = new Switchable(newHub(ph));
    const cloud = new Switchable(newHub(ph));
    const pc = await till(ph, pcKey, hub, cloud);
    const phone = await till(ph, phoneKey, hub, cloud, T0 + 50);
    await seed(pc);
    await pc.lan.syncOnce();
    await phone.lan.syncOnce();
    const heads = await hub.hub.heads();
    const at = (d: string, seq: number) =>
      phone.db
        .selectFrom('ops')
        .select('hash')
        .where('device_id', '=', d)
        .where('seq', '=', seq)
        .executeTakeFirst()
        .then((r) => r?.hash ?? null);
    expect(await headsAgainstLedger(heads, at)).toEqual([]);
    const lying = { ...heads, hashes: { ...heads.hashes, 'dev-pc': 'f'.repeat(64) } };
    expect(await headsAgainstLedger(lying, at)).toMatchObject([{ deviceId: 'dev-pc' }]);
  });
});
