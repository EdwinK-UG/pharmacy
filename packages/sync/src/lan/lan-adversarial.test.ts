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
import { SyncBatchError, SyncHttpError, asOpRelay } from '../cloud/transport.js';
import type { LanHub } from './hub.js';
import { lanClient, testPharmacy, type TestDevice, type TestPharmacy } from './testkit.js';
import {
  Switchable,
  T0,
  closeTills,
  count,
  newHub,
  openShift,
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
  hub.through = async (r: Request, real: LanHub) => {
    const res = await real.handle(r);
    if (new URL(r.url).pathname !== SYNC_PATHS.pull || res.status !== 200) return res;
    const page = (await res.json()) as PullResponse;
    return new Response(JSON.stringify(await lie(page)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

function honest(hub: Switchable): void {
  hub.through = (r, real) => real.handle(r);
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
    const hubNotices: unknown[] = [];
    const hub = new Switchable(newHub(ph, { removalNotices: () => hubNotices }));
    const cloud = new Switchable(newHub(ph));
    cloud.up = false;
    const pc = await till(ph, pcKey, hub, cloud);
    const phone = await till(ph, phoneKey, hub, cloud, T0 + 50, {
      onNotice: (n) => notices.push(n),
    });
    const tab = await till(ph, tabKey, hub, cloud, T0 + 90);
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
    hubNotices.push(notice);
    return { ph, phone, tab, notices, phoneKey };
  }

  it('the hub refuses the removed device, and every till learns the removal from the hub', async () => {
    const { phone, tab, notices } = await removedTab();
    await sell(tab, 'prod-b', 9); // the thief keeps selling
    const err = await tab.lan.syncOnce().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncHttpError);
    expect((err as SyncHttpError).code).toBe('device_removed');
    await phone.lan.syncOnce();
    expect(notices.map((n) => n.deviceId)).toEqual(['dev-tab']);
    expect(await stock(phone, 'b-prod-b')).toBe(98);
  });

  it('a lying hub that keeps serving the removed device’s later ops is refused by the tills', async () => {
    const { ph, phone, tab, notices, phoneKey } = await removedTab();
    await phone.lan.syncOnce(); // learns the removal (kept by the app)
    expect(notices).toHaveLength(1);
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
    // The phone, on the rogue hub, with the notice it kept: refuses ops past the bound.
    const phoneOnRogue = await till(ph, phoneKey, rogue, new Switchable(newHub(ph)), T0 + 60, {
      savedNotices: notices,
    });
    const err = await phoneOnRogue.lan.syncOnce().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBatchError);
    expect((err as SyncBatchError).reason.code).toBe('beyond_removal');
    expect(await count(phoneOnRogue, 'sales')).toBe(0);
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
