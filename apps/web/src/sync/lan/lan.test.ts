/**
 * The local network in the app (ADR-027): the hub's signed QR link on a device, the status line,
 * and the LAN sync service as a phone (client) and as the hub PC (behind a stand-in for the desktop
 * shell), with real ledgers and a real `LanHub`. What the LAN says is a line under its status,
 * never a sync block, a lock or a global removal (M5, M6, M9). Made-up TEST data only.
 */
import { CommandBus } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { createDeviceProof, signRemovalNotice, type RemovalNotice } from '@dawa/licensing';
import {
  ChannelClosedError,
  Inbox,
  LAN_NOTICES_PATH,
  LanDeviceRefusedError,
  LanRemovalNotTakenError,
  SyncBatchError,
  SyncCryptoError,
  SyncHttpError,
  channelFetch,
  channelPair,
  asOpRelay,
  createCloudTransport,
  deriveSyncKeys,
  lanFetch,
  lanProxyFetch,
  memoryStateStore,
  newSyncKey,
  presentNotices,
  lanLink,
  memoryKvBackend,
  parseLanLink,
  serveChannel,
  signLanLink,
  type LanHub,
  type LanHubRecord,
  type MessageChannelLike,
  type PeerEvent,
} from '@dawa/sync';
import { testHub, testPharmacy, type TestDevice, type TestPharmacy } from '@dawa/sync/lan-testkit';
import { FakeSyncServer } from '@dawa/sync/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRemovedMark, saveRemovalNotices, savedRemovalNotices } from '../remove-device.js';
import type { DesktopHub } from './desktop-hub.js';
import { SyncService, describeSyncStatus, getSyncStatus, type LiveRelay } from '../service.js';
import { hubRoute, type HubRoute } from './hub-route.js';
import { LAN_MOVED } from './hub-guard.js';
import {
  LAN_CODE_ROTATED,
  consumeLanLink,
  hubFor,
  hasPendingHubLink,
  discardPendingHubLink,
  acceptScannedLanLink,
  hubSwitchOn,
  setFirewallDeclined,
  setHubSwitch,
} from './lan-link.js';
import {
  LAN_MAYBE_REMOVED,
  LAN_OFF,
  LAN_REFUSED,
  LAN_REMOVAL_NOT_TAKEN,
  LanSyncService,
  getLanStatus,
  lanRoundFailure,
  lanStatusLine,
  startLanService,
  stopLanService,
  type LanContext,
  type LanStatus,
} from './lan-service.js';

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

beforeEach(() => {
  const storage = new MemStorage();
  (globalThis as { window?: unknown }).window = { localStorage: storage };
  (globalThis as { localStorage?: unknown }).localStorage = storage;
});
afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

const APP = 'https://app.dawatill.app';
const noHistory = { replaceState: () => undefined } as unknown as History;

async function kidOf(ph: TestPharmacy): Promise<string> {
  return (await deriveSyncKeys(ph.syncKey, ph.licence().licenceId)).kid;
}

/** The hub PC's signed code, as its screen would show it. */
async function hubCode(ph: TestPharmacy, hubKey: TestDevice, t = Date.now()): Promise<string> {
  const r = await signLanLink(
    {
      v: 1,
      licenceId: ph.licence().licenceId,
      kid: await kidOf(ph),
      hubDeviceId: hubKey.deviceId,
      addrs: ['192.168.1.20:47820'],
      ufrag: 'AbCd1234',
      pwd: 'abcdefghijklmnopqrstuv',
      fingerprint: 'A'.repeat(43),
      t,
    },
    hubKey.secretKeyHex,
  );
  return lanLink(APP, r);
}

function scan(link: string): void {
  consumeLanLink(new URL(link) as unknown as Location, noHistory);
}

describe('the hub’s signed code on a device (ADR-027 §2)', () => {
  it('takes the link out of the address bar, and keeps it only when the pharmacy’s PC signed it', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const input = {
      licence: ph.licence(),
      kid: await kidOf(ph),
      ownDeviceId: 'phone-01',
      notices: [],
    };
    const link = await hubCode(ph, pcKey);
    let replaced = '';
    consumeLanLink(
      new URL(link) as unknown as Location,
      {
        replaceState: (_s: unknown, _t: string, url: string) => (replaced = url),
      } as unknown as History,
    );
    expect(replaced).toBe('/');
    expect(hasPendingHubLink()).toBe(true);
    discardPendingHubLink();
    expect(hasPendingHubLink()).toBe(false);
    expect(await hubFor(input)).toBeNull();
    expect(acceptScannedLanLink(link)).toBe(true);
    const adopted = await hubFor(input);
    expect(adopted && 'record' in adopted && adopted.record.hubDeviceId).toBe('pc-hub01');
    // Discarding another candidate cannot remove an adopted hub.
    expect(acceptScannedLanLink(link)).toBe(true);
    discardPendingHubLink();
    // Kept for next time.
    expect(await hubFor(input)).toEqual(adopted);

    // Another sync key, and a code signed by a key that is not the hub's: refused.
    scan(link);
    expect(await hubFor({ ...input, kid: 'ffffffffffffffff' })).toMatchObject({
      refused: expect.stringContaining('another sync key') as unknown,
    });
    const forged = parseLanLink(await hubCode(ph, phoneKey)) as LanHubRecord;
    scan(lanLink(APP, { ...forged, hubDeviceId: 'pc-hub01' }));
    expect(await hubFor(input)).toMatchObject({
      refused: 'That code is not signed by a computer of this pharmacy.',
    });
    // An older code of the same hub does not replace the newer one.
    scan(await hubCode(ph, pcKey, Date.now() - 60_000));
    const still = await hubFor(input);
    expect(still && 'record' in still && still.record.t).toBe(
      adopted && 'record' in adopted && adopted.record.t,
    );
  });

  it('a removed hub PC’s code is refused and forgotten; a hand-edited record is not trusted', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey] = ph.devices as [TestDevice];
    const kid = await kidOf(ph);
    scan(await hubCode(ph, pcKey));
    const input = { licence: ph.licence(), kid, ownDeviceId: 'phone-01', notices: [] };
    expect(await hubFor(input)).toMatchObject({ record: expect.anything() as unknown });
    const removed = [{ deviceId: 'pc-hub01', pubKey: pcKey.publicKeyHex }];
    expect(await hubFor({ ...input, notices: removed })).toEqual({
      refused: 'That computer was removed from the pharmacy.',
    });
    expect(await hubFor(input)).toBeNull(); // forgotten
    scan(await hubCode(ph, pcKey));
    await hubFor(input);
    const key = `dawa.lan.hub.${ph.licence().licenceId}`;
    const stored = JSON.parse(localStorage.getItem(key) ?? '{}') as LanHubRecord;
    localStorage.setItem(key, JSON.stringify({ ...stored, ufrag: 'x\r\na=evil' }));
    expect(await hubFor(input)).toBeNull();
  });

  it('the status line is plain', () => {
    expect(lanStatusLine({ ...LAN_OFF, mode: 'hub', connected: true, devices: 2 })).toBe(
      'Local network: connected (2 devices)',
    );
    expect(lanStatusLine({ ...LAN_OFF, mode: 'hub', connected: true, devices: 1 })).toBe(
      'Local network: connected (1 device)',
    );
    // The hub's own last round failed: said in the line too (review N-2).
    expect(lanStatusLine({ ...LAN_OFF, mode: 'hub', devices: 2 })).toBe(
      'Local network: not in step (2 devices)',
    );
    expect(lanStatusLine({ ...LAN_OFF, mode: 'client', connected: true })).toBe(
      'Local network: connected',
    );
    expect(lanStatusLine({ ...LAN_OFF, mode: 'client' })).toBe('Local network: not connected');
    expect(lanStatusLine(LAN_OFF)).toBe('Local network: off');
  });

  it('what a failed LAN round means: never a block, a lock or a global removal', () => {
    expect(lanRoundFailure(new ChannelClosedError())).toEqual({ offline: true, problem: null });
    expect(lanRoundFailure(new LanRemovalNotTakenError(['tab-01']))).toEqual({
      offline: false,
      problem: LAN_REMOVAL_NOT_TAKEN,
    });
    const beyond = new SyncBatchError(
      new SyncCryptoError('beyond_removal', 'past the bound'),
      '0:9',
      '0:8',
    );
    expect(lanRoundFailure(beyond)).toEqual({ offline: false, problem: LAN_REMOVAL_NOT_TAKEN });
    expect(
      lanRoundFailure(new LanDeviceRefusedError(423, 'Refused on this local network')),
    ).toEqual({
      offline: false,
      problem: LAN_MAYBE_REMOVED,
    });
    // A hub's own words are never shown, nor taken for "offline" (review N-1).
    expect(
      lanRoundFailure(
        new SyncHttpError(409, 'invalid_request', 'Call 0700 000 000: connection lost'),
      ),
    ).toEqual({ offline: false, problem: LAN_REFUSED });
    expect(lanRoundFailure(new Error('Anything a hub might say'))).toEqual({
      offline: false,
      problem: LAN_REFUSED,
    });
    expect(lanRoundFailure(new SyncHttpError(423, 'device_removed', 'removed'))).toEqual({
      offline: false,
      problem: LAN_MAYBE_REMOVED,
    });
  });
});

interface Ledger {
  db: LanContext['db'];
  bus: CommandBus;
  device: TestDevice;
}

const opened: Ledger[] = [];
const services: LanSyncService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) s.stop();
  await Promise.all(opened.splice(0).map((l) => l.db.destroy()));
});

async function ledger(device: TestDevice): Promise<Ledger> {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, device.deviceId, 'unenforced');
  const l = { db, bus, device };
  opened.push(l);
  return l;
}

function service(ph: TestPharmacy, l: Ledger, over: Partial<LanContext>): LanSyncService {
  const s = new LanSyncService({
    db: l.db,
    bus: l.bus,
    deviceId: l.device.deviceId,
    licence: ph.licence(),
    licenceJson: JSON.stringify(ph.licence()),
    syncKey: ph.syncKey,
    formerDevices: [],
    trustedKeys: [ph.vendor.publicKeyHex],
    allowTestLicence: false,
    onRemoteChanges: () => undefined,
    appOrigin: APP,
    manual: true,
    secretKeyHex: () => l.device.secretKeyHex,
    ...over,
  });
  services.push(s);
  return s;
}

/** Waits until `cond` holds (checked every 10 ms), at most `ms`; the caller then asserts it. */
async function until(cond: () => boolean, ms = 3_000): Promise<void> {
  for (const end = Date.now() + ms; !cond() && Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function addProduct(l: Ledger, productId: string) {
  await l.bus.dispatch(
    {
      type: 'product.upserted',
      payload: { productId, fields: { brandName: `Test ${productId}`, regClass: 'OTC' } },
    },
    {
      tenantId: 'ten-local',
      branchId: 'br-1',
      deviceId: l.device.deviceId,
      actorUserId: 'usr-1',
      nowMs: Date.now(),
    },
  );
}

async function products(l: Ledger): Promise<string[]> {
  return (await l.db.selectFrom('products').select('id').orderBy('id').execute()).map(
    (r: { id: string }) => r.id,
  );
}

/** A till's end of a channel: what arrives before it listens (the challenge) waits. */
function tillEnd(send: (d: Uint8Array) => void, onClose: () => void) {
  const inbox = new Inbox();
  const ch: MessageChannelLike & { isOpen: boolean; inbox: Inbox } = {
    isOpen: true,
    inbox,
    get onmessage() {
      return inbox.onmessage;
    },
    set onmessage(h) {
      inbox.onmessage = h;
    },
    onclose: null,
    get open() {
      return ch.isOpen;
    },
    send,
    close: () => {
      ch.isOpen = false;
      onClose();
    },
  };
  return ch;
}

/**
 * A stand-in for the desktop shell: the hub's events come from the tills' channels, and what the
 * hub sends a peer goes to that till.
 */
function fakeShell(): DesktopHub & { dial(): MessageChannelLike; stops: number } {
  // As the desktop shell does: each start gets its own event queue (a wait parked on an earlier
  // hub's queue never sees this hub's events) and its own range of peer ids.
  type Queue = { events: PeerEvent[]; waiters: Array<() => void> };
  let q: Queue = { events: [], waiters: [] };
  let generation = 0;
  const tills = new Map<number, ReturnType<typeof tillEnd>>();
  let nextPeer = 1;
  const push = (e: PeerEvent) => {
    q.events.push(e);
    q.waiters.splice(0).forEach((w) => w());
  };
  const shell = {
    stops: 0,
    store: memoryKvBackend(),
    start: () => {
      generation += 1;
      q = { events: [], waiters: [] };
      nextPeer = generation * 1000 + 1;
      return Promise.resolve({
        port: 47820,
        addrs: ['192.168.1.20:47820'],
        ufrag: 'AbCd1234',
        pwd: 'abcdefghijklmnopqrstuv',
        fingerprint: 'A'.repeat(43),
        connected: 0,
      });
    },
    stop: () => {
      shell.stops += 1;
      q = { events: [], waiters: [] };
      return Promise.resolve();
    },
    info: () => Promise.resolve(null),
    next: async (waitMs: number) => {
      const mine = q;
      if (mine.events.length === 0) {
        await new Promise<void>((r) => {
          mine.waiters.push(r);
          setTimeout(r, Math.min(waitMs, 20));
        });
      }
      return mine.events.splice(0);
    },
    send: (peer: number, data: Uint8Array) => {
      const t = tills.get(peer);
      queueMicrotask(() => t?.inbox.deliver(data.slice()));
    },
    close: (peer: number) => {
      const t = tills.get(peer);
      if (t?.isOpen) {
        t.isOpen = false;
        t.onclose?.();
      }
    },
    dial() {
      const peer = nextPeer++;
      const ch = tillEnd(
        (data) => push({ kind: 'message', peer, data: data.slice() }),
        () => push({ kind: 'closed', peer }),
      );
      tills.set(peer, ch);
      push({ kind: 'connected', peer });
      return ch;
    },
  };
  return shell;
}

/** A connect that reaches `hub` over an in-memory channel, through `through` (a lying hub). */
function viaHub(
  hub: LanHub,
  through: (r: Request, send: (r: Request) => Promise<Response>) => Promise<Response> = (r, s) =>
    s(r),
): () => Promise<MessageChannelLike> {
  return () => {
    const [till, hubSide] = channelPair();
    serveChannel(hubSide, (r, c) => through(r, (rr) => hub.handle(rr, c)), hub.newChallenge());
    return Promise.resolve(till);
  };
}

function removal(
  ph: TestPharmacy,
  by: TestDevice,
  of: TestDevice,
  lastSeq: number,
  lastHash: string,
) {
  return signRemovalNotice(
    {
      v: 1,
      licenceId: ph.licence().licenceId,
      deviceId: of.deviceId,
      pubKey: of.publicKeyHex,
      lastSeq,
      lastHash,
      reason: 'lost',
      by: by.deviceId,
      at: '2026-12-05T10:00:00Z',
    },
    by.secretKeyHex,
  );
}

async function firstOp(l: Ledger) {
  return l.db
    .selectFrom('ops')
    .select(['seq', 'hash'])
    .where('device_id', '=', l.device.deviceId)
    .orderBy('seq', 'asc')
    .executeTakeFirstOrThrow();
}

describe('LAN sync service (ADR-027)', () => {
  it("the hub upkeep runs even when the hub PC's round is blocked: an erasure purges the hub file (review M-1)", async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const pc = await ledger(pcKey);
    const phone = await ledger(phoneKey);
    const shell = fakeShell();
    setHubSwitch(true);
    const hub = service(ph, pc, { shell });
    await hub.start();
    setHubSwitch(false);
    scan(hub.status.link ?? '');
    const phoneSide = service(ph, phone, {
      shell: null,
      connect: () => Promise.resolve(shell.dial()),
    });
    await phoneSide.start();
    await addProduct(phone, 'prod-phone');
    await phoneSide.run();
    await hub.run(); // the PC's ledger now holds the phone's op
    const lanHub = hub.hubForTests() as LanHub;
    expect((await lanHub.heads()).devices['phone-01']).toBeGreaterThan(0);
    // The hub PC's rounds are now blocked (an unfinished restore)…
    await pc.db
      .insertInto('ledger_restores')
      .values({
        restore_id: 'rst-test',
        restored_at: '2026-12-05T10:00:00Z',
        source_backup_id: 'bk-test',
        source_destination: 'local',
        source_created_at: '2026-12-05T09:00:00Z',
        source_device_id: 'pc-hub01',
        content_digest: 'x',
        key_check: 'x',
        keyring_json: '[]',
        op_count: 0,
      })
      .execute();
    // …and its ledger learns an erasure covering the phone's op (as from the cloud).
    const phoneOp = await pc.db
      .selectFrom('ops')
      .selectAll()
      .where('device_id', '=', 'phone-01')
      .executeTakeFirstOrThrow();
    const last = await pc.db
      .selectFrom('ops')
      .select('seq')
      .where('device_id', '=', 'pc-hub01')
      .orderBy('seq', 'desc')
      .executeTakeFirst();
    await pc.db
      .insertInto('ops')
      .values({
        ...phoneOp,
        id: 'op-erase-test',
        device_id: 'pc-hub01',
        seq: (last?.seq ?? 0) + 1,
        type: 'patient.erased',
        payload: JSON.stringify({ patientId: 'pat-test', scrubbedOps: { [phoneOp.id]: 'x' } }),
        hash: 'h'.repeat(64),
      })
      .execute();
    await hub.run(); // blocked: no round ran
    expect(hub.status.problem).toMatch(/restore/i);
    // The upkeep ran all the same: the phone's batch is gone from the hub file.
    expect((await lanHub.heads()).devices['phone-01']).toBeUndefined();
  });

  it('a restarted hub gets its own events, and a stopped service never writes the status (S-1, S-2)', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const pc = await ledger(pcKey);
    const phone = await ledger(phoneKey);
    const shell = fakeShell();
    const ctx = (over: Partial<LanContext>): LanContext => ({
      db: pc.db,
      bus: pc.bus,
      deviceId: 'pc-hub01',
      licence: ph.licence(),
      licenceJson: JSON.stringify(ph.licence()),
      syncKey: ph.syncKey,
      formerDevices: [],
      trustedKeys: [ph.vendor.publicKeyHex],
      allowTestLicence: false,
      onRemoteChanges: () => undefined,
      appOrigin: APP,
      // As in the app (not manual): the old rule let any service outside tests write the status.
      manual: false,
      secretKeyHex: () => pcKey.secretKeyHex,
      shell,
      ...over,
    });
    setHubSwitch(true);
    const first = startLanService(ctx({}));
    // Until it serves (a busy runner takes longer than a fixed wait).
    await until(() => getLanStatus().mode === 'hub');
    expect(getLanStatus().mode).toBe('hub');
    // A settings change restarts it: the first hub's stop is awaited before the second starts.
    const second = startLanService(ctx({}));
    // ... and until the second hub has its link (the phone below scans it). Until the second
    // service starts, the app still shows the first hub's "hub" status, so the stop and the mode
    // alone can be true while the second hub has no link yet ("Invalid URL" on a busy runner).
    await until(() => shell.stops === 1 && getLanStatus().mode === 'hub' && !!second.status.link);
    expect(shell.stops).toBe(1);
    expect(getLanStatus().mode).toBe('hub');
    // A late round of the stopped service does not touch what the app shows.
    const before = getLanStatus();
    await first.run();
    (first as unknown as { publish(s: object): void }).publish({ problem: 'late' });
    expect(getLanStatus()).toBe(before);
    // A phone that connects now is served by the second hub (the first one's loop never takes
    // its events), and the two stay in step.
    scan(second.status.link ?? '');
    const phoneSide = service(ph, phone, {
      shell: null,
      connect: () => Promise.resolve(shell.dial()),
    });
    await phoneSide.start();
    await addProduct(phone, 'prod-after-restart');
    await phoneSide.run();
    expect(phoneSide.status).toMatchObject({ connected: true, problem: null });
    await second.run();
    expect(await products(pc)).toEqual(['prod-after-restart']);
    stopLanService();
    setHubSwitch(false);
  });

  it('a stop during start, and quick restarts, leave no shell, timer or hub of an old service (review M-2)', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const pc = await ledger(ph.devices[0] as TestDevice);
    const shell = fakeShell();
    // The shell's start takes a while (as the real one does), and never runs twice at once.
    let live = 0;
    let most = 0;
    let starts = 0;
    const realStart = shell.start.bind(shell);
    const realStop = shell.stop.bind(shell);
    shell.start = async (opts) => {
      starts += 1;
      await new Promise((r) => setTimeout(r, 30));
      live += 1;
      most = Math.max(most, live);
      return realStart(opts);
    };
    shell.stop = async () => {
      live = Math.max(0, live - 1);
      return realStop();
    };
    // Intervals still set (held, never fired: only whether each is cleared matters here).
    const timers = new Set<unknown>();
    const setI = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => {
      const id = {};
      timers.add(id);
      return id;
    }) as unknown as typeof setInterval);
    const clearI = vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id: unknown) => {
      timers.delete(id);
    }) as unknown as typeof clearInterval);
    const ctx: LanContext = {
      db: pc.db,
      bus: pc.bus,
      deviceId: 'pc-hub01',
      licence: ph.licence(),
      licenceJson: JSON.stringify(ph.licence()),
      syncKey: ph.syncKey,
      formerDevices: [],
      trustedKeys: [ph.vendor.publicKeyHex],
      allowTestLicence: false,
      onRemoteChanges: () => undefined,
      appOrigin: APP,
      manual: false,
      secretKeyHex: () => (ph.devices[0] as TestDevice).secretKeyHex,
      shell,
    };
    try {
      setHubSwitch(true);
      // Stopped while its shell is still starting.
      const a = startLanService(ctx);
      await new Promise((r) => setTimeout(r, 10));
      // Two quick restarts on top.
      const b = startLanService(ctx);
      await new Promise((r) => setTimeout(r, 5));
      const c = startLanService(ctx);
      await new Promise((r) => setTimeout(r, 400));
      expect(most).toBe(1); // never two shell hubs at once
      expect(live).toBe(1); // only the last service's
      expect(a.hubForTests()).toBeNull();
      expect(b.hubForTests()).toBeNull();
      expect(c.hubForTests()).not.toBeNull();
      expect(timers.size).toBe(2); // the last service's round and upkeep timers only
      expect(getLanStatus().mode).toBe('hub');
      // A stop right after a start, with nothing after it.
      const d = startLanService(ctx);
      stopLanService();
      await new Promise((r) => setTimeout(r, 400));
      expect(live).toBe(0);
      expect(timers.size).toBe(0);
      expect(d.hubForTests()).toBeNull();
      expect(c.hubForTests()).toBeNull();
      // C's shell start at least (A's only if its start got that far before the stop: timing).
      expect(starts).toBeGreaterThanOrEqual(1);
      expect(getLanStatus().mode).toBe('off');
    } finally {
      setI.mockRestore();
      clearI.mockRestore();
      stopLanService();
      setHubSwitch(false);
    }
  });

  it('a restart in the middle of a round (a licence install) leaves no write of the old service after the new one starts (review S-3)', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const pcKey = ph.devices[0] as TestDevice;
    const pc = await ledger(pcKey);
    const base = fakeShell();
    // Every write to the hub file, by the service that made it; one write can be held.
    const log: string[] = [];
    let hold: Promise<void> | null = null;
    let held = false;
    const tagged = (tag: string): DesktopHub => ({
      ...base,
      start: (opts) => {
        log.push(`${tag}:start`);
        return base.start(opts);
      },
      store: {
        ...base.store,
        commit: async (puts, deletes) => {
          if (hold) {
            held = true;
            await hold;
          }
          log.push(`${tag}:write`);
          return base.store.commit(puts, deletes);
        },
      },
    });
    const ctx = (tag: string): LanContext => ({
      db: pc.db,
      bus: pc.bus,
      deviceId: 'pc-hub01',
      licence: ph.licence(),
      licenceJson: JSON.stringify(ph.licence()),
      syncKey: ph.syncKey,
      formerDevices: [],
      trustedKeys: [ph.vendor.publicKeyHex],
      allowTestLicence: false,
      onRemoteChanges: () => undefined,
      appOrigin: APP,
      manual: false,
      secretKeyHex: () => pcKey.secretKeyHex,
      shell: tagged(tag),
    });
    const startSpy = vi.spyOn(LanSyncService.prototype, 'start');
    try {
      setHubSwitch(true);
      // Each step waits for what it needs, not for a fixed time: on a busy runner the service's
      // first write took longer than the 100 ms this used to allow.
      const settled = { timeout: 10_000, interval: 5 };
      const a = startLanService(ctx('A'));
      await vi.waitFor(() => expect(log).toContain('A:write'), settled);
      // A change on the PC, and a round that is writing it to the hub file when the restart lands.
      await addProduct(pc, 'prod-mid-round');
      let release: () => void = () => undefined;
      hold = new Promise<void>((r) => (release = r));
      const round = a.run();
      await vi.waitFor(() => expect(held).toBe(true), settled);
      // As a licence installed by the round would. B starts only once A has stopped, and A stops
      // only once its round has ended: while A's write is held, B has not started. One turn of
      // the event loop gives a B that did not wait the chance to start (no time is waited).
      startSpy.mockClear();
      const b = startLanService(ctx('B'));
      await new Promise((r) => setImmediate(r));
      expect(startSpy).not.toHaveBeenCalled();
      release();
      hold = null;
      await round;
      await vi.waitFor(() => expect(log).toContain('B:start'), settled);
      expect(startSpy).toHaveBeenCalledTimes(1);
      const after = log.slice(log.indexOf('B:start'));
      expect(after.filter((e) => e.startsWith('A:'))).toEqual([]);
      // The old service is quiet for good: its upkeep and rounds write nothing.
      await a.upkeep();
      await a.run();
      expect(log.slice(log.indexOf('B:start')).filter((e) => e.startsWith('A:'))).toEqual([]);
      // The new one serves, and the PC's change gets to its hub.
      await b.run();
      const heads = await (b.hubForTests() as LanHub).heads();
      expect(heads.devices['pc-hub01']).toBeGreaterThan(0);
      // Two stops are one stop; neither resolves before the shell's hub has stopped.
      const s1 = b.stop();
      const s2 = b.stop();
      expect(s2).toBe(s1);
      await s2;
      expect(b.hubForTests()).toBeNull();
    } finally {
      startSpy.mockRestore();
      stopLanService();
      setHubSwitch(false);
    }
  });

  it('a start that fails is said under the LAN status, never an unhandled rejection (review NIT)', async () => {
    const ph = await testPharmacy(['pc-hub01']);
    const pc = await ledger(ph.devices[0] as TestDevice);
    const shell = fakeShell();
    shell.start = () => Promise.reject(new Error('The shell could not open the port'));
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      setHubSwitch(true);
      const svc = service(ph, pc, { shell });
      await svc.start();
      expect(svc.status.problem).toMatch(/port/);
      // A failure outside the shell (here a sync key that is not one): a fixed line.
      const bad = service(ph, pc, { shell: fakeShell(), syncKey: new Uint8Array(3) });
      await expect(bad.start()).resolves.toBeUndefined();
      expect(bad.status.problem).toMatch(/could not start/);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      setHubSwitch(false);
    }
  });

  it('a phone with no internet sends its own changes to the cloud through the hub PC, provisionally (ADR-027 §5)', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const pc = await ledger(pcKey);
    const phone = await ledger(phoneKey);
    const shell = fakeShell();
    // The cloud, in memory; only the hub PC reaches it (its fetch is the page's).
    const CLOUD = 'https://cloud.test';
    const server = new FakeSyncServer();
    const upstream: string[] = [];
    vi.stubGlobal('fetch', (r: Request) => {
      upstream.push(new URL(r.url).pathname);
      return server.fetch(r);
    });
    try {
      setHubSwitch(true);
      const hub = service(ph, pc, { shell, cloudBaseUrl: CLOUD });
      await hub.start();
      setHubSwitch(false);
      scan(hub.status.link ?? '');
      let pcOn = true;
      const phoneSide = service(ph, phone, {
        shell: null,
        connect: () =>
          pcOn ? Promise.resolve(shell.dial()) : Promise.reject(new Error('The PC did not answer')),
      });
      await phoneSide.start();
      expect(hubRoute()).toBeNull(); // not in step yet
      await addProduct(phone, 'prod-phone');
      await phoneSide.run();
      expect(phoneSide.status.connected).toBe(true);
      expect(hubRoute()?.hubDeviceId).toBe('pc-hub01');

      // The phone's own cloud sync: no internet here (every direct request fails).
      const licence = ph.licence();
      const transport = (fetch: (r: Request) => Promise<Response>) => {
        const t = createCloudTransport({
          baseUrl: CLOUD,
          state: memoryStateStore(),
          fetch,
          maxAttempts: 1,
          autoRetry: false,
          sleep: () => Promise.resolve(),
        });
        return t
          .init({
            syncKey: ph.syncKey,
            licenceJson: JSON.stringify(licence),
            licence,
            deviceId: 'phone-01',
            signer: (purpose, bind) =>
              Promise.resolve(
                createDeviceProof({
                  deviceId: 'phone-01',
                  secretKeyHex: phoneKey.secretKeyHex,
                  licenceId: licence.licenceId,
                  purpose,
                  nowMs: Date.now(),
                  bind,
                }),
              ),
          })
          .then(() => asOpRelay(t));
      };
      const direct = await transport(() => Promise.reject(new TypeError('Failed to fetch')));
      const relay: LiveRelay = {
        kind: direct.kind,
        relayId: direct.relayId,
        push: (d, ops) => direct.push(d, ops),
        pull: (c, l, o) => direct.pull(c, l, o),
        throughHub: async (route: HubRoute) => {
          const r = await transport(lanProxyFetch(route.hubDeviceId, route.connection));
          return { relayId: r.relayId, push: r.push };
        },
      };
      const phoneSync = new SyncService({
        db: phone.db,
        bus: phone.bus,
        deviceId: 'phone-01',
        relay,
        manual: true,
      });
      phoneSync.start();
      await phoneSync.run();
      const mine = await phone.db
        .selectFrom('ops')
        .select((eb) => eb.fn.max<number>('seq').as('seq'))
        .where('device_id', '=', 'phone-01')
        .executeTakeFirstOrThrow();
      // Through the PC: the cloud holds the phone's chain; only pushes went up.
      expect(server.heads.get('phone-01')).toBe(Number(mine.seq));
      expect(new Set(upstream)).toEqual(new Set(['/v1/sync/push']));
      // Provisional: still waiting, and said so.
      const st = getSyncStatus();
      expect(st).toMatchObject({ offline: true, pending: Number(mine.seq) });
      expect(st.sentThroughPc).toBe(Number(mine.seq));
      expect(describeSyncStatus(st, Date.now()).label).toMatch(/sent through the PC/);

      // The hub PC stops: its proxy passes nothing on any more, and the phone's route goes.
      await hub.stop();
      pcOn = false;
      const before = upstream.length;
      await addProduct(phone, 'prod-later');
      await phoneSync.run();
      expect(upstream.length).toBe(before);
      await phoneSide.stop();
      expect(hubRoute()).toBeNull();
      phoneSync.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('after a key change the LAN starts again under the new key with a new identity; phones scan the new code (#128 N14, #130 N4)', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const pc = await ledger(pcKey);
    const phone = await ledger(phoneKey);
    const shell = fakeShell();
    const scopes: Array<string | undefined> = [];
    const start = shell.start.bind(shell);
    shell.start = (opts) => {
      scopes.push(opts?.scope);
      return start(opts);
    };
    setHubSwitch(true);
    const hub = service(ph, pc, { shell });
    await hub.start();
    setHubSwitch(false);
    scan(hub.status.link ?? '');
    const phoneSide = service(ph, phone, {
      shell: null,
      connect: () => Promise.resolve(shell.dial()),
    });
    await phoneSide.start();
    await addProduct(phone, 'prod-before');
    await phoneSide.run();
    await hub.run();
    expect(await products(pc)).toEqual(['prod-before']);
    const oldEpoch = (await (hub.hubForTests() as LanHub).heads()).epoch;

    // The cloud handed both devices a new key (#128): the app saves it and starts sync again,
    // the LAN with it (SyncProvider's effect runs again on the new secret).
    const syncKey = newSyncKey();
    const oldKid = (await deriveSyncKeys(ph.syncKey, ph.licence().licenceId)).kid;
    const newKid = (await deriveSyncKeys(syncKey, ph.licence().licenceId)).kid;
    const rekeyed: TestPharmacy = { ...ph, syncKey };
    await hub.stop();
    await phoneSide.stop();
    setHubSwitch(true);
    const hub2 = service(rekeyed, pc, { shell, retiredKids: [oldKid] });
    await hub2.start();
    setHubSwitch(false);
    // The shell is asked for the hub of this pharmacy under the new key: a new identity (N4).
    expect(scopes).toEqual([
      `${ph.licence().licenceId}|${oldKid}`,
      `${ph.licence().licenceId}|${newKid}`,
    ]);
    expect((await (hub2.hubForTests() as LanHub).heads()).epoch).not.toBe(oldEpoch);
    // The phone's kept code is from before the key change: "scan again", not "pair again".
    const phone2 = service(rekeyed, phone, {
      shell: null,
      connect: () => Promise.resolve(shell.dial()),
      retiredKids: [oldKid],
    });
    await phone2.start();
    expect(phone2.status).toMatchObject({ mode: 'off', problem: LAN_CODE_ROTATED });
    await phone2.stop();
    // It scans the PC's new code, and the two keep in step under the new key.
    scan(hub2.status.link ?? '');
    const phone3 = service(rekeyed, phone, {
      shell: null,
      connect: () => Promise.resolve(shell.dial()),
      retiredKids: [oldKid],
    });
    await phone3.start();
    expect(phone3.status).toMatchObject({ mode: 'client', problem: null });
    await addProduct(phone, 'prod-after');
    await phone3.run();
    await hub2.run();
    expect(phone3.status).toMatchObject({ connected: true, problem: null });
    expect(await products(pc)).toEqual(['prod-after', 'prod-before']);
  });

  it('Windows Firewall: one short line, then Windows asks; declined, failed and blocked are said apart; one prompt at a time (ADR-027 §2a)', async () => {
    const ph = await testPharmacy(['pc-hub01']);
    const pc = await ledger(ph.devices[0] as TestDevice);
    const shell = fakeShell();
    let rule: 'allowed' | 'missing' | 'blocked' = 'missing';
    let answer: 'allowed' | 'declined' | 'fail' | 'other' = 'declined';
    const seenWhileAsking: Array<LanStatus['firewall']> = [];
    let asked = 0;
    let open = 0;
    let hub: LanSyncService | null = null;
    Object.assign(shell, {
      firewallStatus: () => Promise.resolve(rule),
      allowFirewall: async () => {
        asked += 1;
        open += 1;
        seenWhileAsking.push(hub?.status.firewall ?? null);
        await new Promise((r) => setTimeout(r, 20));
        open -= 1;
        if (answer === 'fail') throw new Error('netsh failed');
        if (answer === 'other') return 'asking';
        if (answer === 'allowed') rule = 'allowed';
        return answer;
      },
    });
    let now = Date.UTC(2026, 11, 5, 9);
    try {
      setHubSwitch(true);
      hub = service(ph, pc, { shell, now: () => now });
      await hub.start();
      await hub.firewallDone();
      // Asked once, with the line on screen first; declined: said, and the hub runs all the same.
      expect(asked).toBe(1);
      expect(seenWhileAsking).toEqual(['asking']);
      expect(hub.status).toMatchObject({ mode: 'hub', firewall: 'declined' });
      // "Try again" right after a "No": not asked again yet (no prompt loop), and said.
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      try {
        await hub.allowFirewall();
        expect(asked).toBe(1);
        expect(hub.status.firewall).toBe('wait');
        vi.advanceTimersByTime(5_000);
        expect(hub.status.firewall).toBe('declined');
      } finally {
        vi.useRealTimers();
      }
      await hub.stop();
      // The next start does not ask again by itself.
      const again = service(ph, pc, { shell, now: () => now });
      await again.start();
      await again.firewallDone();
      expect(asked).toBe(1);
      expect(again.status.firewall).toBe('declined');
      // Later, "Try again", and netsh fails: said apart from a "No".
      now += 60_000;
      answer = 'fail';
      await again.allowFirewall();
      expect(asked).toBe(2);
      expect(again.status.firewall).toBe('failed');
      // Another window's prompt is open: this one shows the asking line until that one ends.
      answer = 'other';
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      try {
        const pending = again.allowFirewall();
        await vi.advanceTimersByTimeAsync(100);
        expect(again.status.firewall).toBe('asking');
        await vi.advanceTimersByTimeAsync(2_000);
        expect(again.status.firewall).toBe('asking'); // still open
        rule = 'allowed'; // the owner said Yes there
        await vi.advanceTimersByTimeAsync(2_000);
        await pending;
        expect(again.status.firewall).toBeNull();
      } finally {
        vi.useRealTimers();
      }
      rule = 'missing';
      // Two presses at once: one prompt.
      answer = 'allowed';
      await Promise.all([again.allowFirewall(), again.allowFirewall()]);
      expect(asked).toBe(4);
      expect(again.status.firewall).toBeNull();
      await again.stop();
      // Allowed: never asked again.
      const third = service(ph, pc, { shell, now: () => now });
      await third.start();
      await third.firewallDone();
      expect(asked).toBe(4);
      expect(third.status.firewall).toBeNull();
      await third.stop();
      // A rule blocks the program: said as such, and no prompt (ours would not help).
      rule = 'blocked';
      const fourth = service(ph, pc, { shell, now: () => now });
      await fourth.start();
      await fourth.firewallDone();
      expect(asked).toBe(4);
      expect(fourth.status.firewall).toBe('blocked');
      expect(open).toBe(0);
    } finally {
      setHubSwitch(false);
    }
  });

  it('the hub opens its port only once the owner answered Windows; another window’s prompt holds it too; a hub that did not start asks nothing (#134 MUST)', async () => {
    const ph = await testPharmacy(['pc-hub01']);
    const pc = await ledger(ph.devices[0] as TestDevice);
    const shell = fakeShell();
    const realStart = shell.start.bind(shell);
    let starts = 0;
    let answer: (a: 'allowed' | 'declined' | 'asking') => void = () => undefined;
    let asked = 0;
    let failStart = false;
    let rule: 'missing' | 'allowed' = 'missing';
    Object.assign(shell, {
      start: (opts: Parameters<DesktopHub['start']>[0]) => {
        starts += 1;
        return failStart ? Promise.reject(new Error('port in use')) : realStart(opts);
      },
      firewallStatus: () => Promise.resolve(rule),
      allowFirewall: () => {
        asked += 1;
        return new Promise<'allowed' | 'declined' | 'asking'>((r) => (answer = r));
      },
    });
    try {
      setHubSwitch(true);
      const hub = service(ph, pc, { shell });
      const started = hub.start();
      await until(() => asked === 1);
      await new Promise((r) => setTimeout(r, 50));
      // Windows is asking: the port is not open yet.
      expect(starts).toBe(0);
      expect(hub.status.firewall).toBe('asking');
      answer('declined');
      await started;
      expect(starts).toBe(1);
      expect(hub.status).toMatchObject({ mode: 'hub', firewall: 'declined' });
      await hub.stop();
      // Another window's prompt is open: its answer is waited for too (the rule still missing).
      setFirewallDeclined(false);
      const second = service(ph, pc, { shell });
      vi.useFakeTimers({ toFake: ['setTimeout', 'requestAnimationFrame'] });
      try {
        const started2 = second.start();
        // Real work (keys, the ledger) runs before Windows is asked: wait for it in real time,
        // the fake clock stepping along (vi.waitFor advances it on each check).
        await vi.waitFor(
          () => {
            if (asked < 2) throw new Error('not asked yet');
          },
          { timeout: 10_000, interval: 20 },
        );
        answer('asking');
        // The watch looks every 2 s: well past that, the port is still not open.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(starts).toBe(1);
        expect(second.status.firewall).toBe('asking');
        rule = 'allowed'; // the owner said Yes in the other window
        await vi.advanceTimersByTimeAsync(2_000);
        await started2;
      } finally {
        vi.useRealTimers();
      }
      expect(starts).toBe(2);
      expect(second.status).toMatchObject({ mode: 'hub', firewall: null });
      await second.stop();
      rule = 'missing';
      // A hub that did not start: "Try again" asks nothing.
      failStart = true;
      setFirewallDeclined(true);
      // (Its clock long after the last "No": no cooldown hides a missing guard.)
      const third = service(ph, pc, { shell, now: () => Date.now() + 3_600_000 });
      await third.start();
      expect(third.status.mode).not.toBe('hub');
      const before = asked;
      await third.allowFirewall();
      expect(asked).toBe(before);
    } finally {
      setHubSwitch(false);
      setFirewallDeclined(false);
    }
  });

  it('the hub turns itself off when the PC joins another network, and says why; a new address on the same network does not (ADR-027 §2a)', async () => {
    const ph = await testPharmacy(['pc-hub01']);
    const pc = await ledger(ph.devices[0] as TestDevice);
    const shell = fakeShell();
    const start = shell.start.bind(shell);
    let gateway = 'gw 192.168.1.1 aa:bb:cc:dd:ee:01';
    Object.assign(shell, {
      start: async (opts: Parameters<DesktopHub['start']>[0]) => ({
        ...(await start(opts)),
        network: gateway,
      }),
      networkIdentity: () => Promise.resolve(gateway),
    });
    const locks: string[] = [];
    const nav = navigator as Navigator & { locks?: unknown };
    Object.defineProperty(nav, 'locks', {
      configurable: true,
      value: {
        request: (name: string, f: () => Promise<unknown>) => {
          locks.push(`held ${name}`);
          return f().then(() => locks.push(`released ${name}`));
        },
      },
    });
    try {
      setHubSwitch(true);
      const hub = service(ph, pc, { shell });
      await hub.start();
      // The page holds its Web Lock while the hub runs.
      expect(locks).toEqual(['held dawa-lan-hub']);
      await hub.upkeep();
      expect(hub.status.mode).toBe('hub');
      // The PC moved to another network (another gateway): off, said, and the switch is off.
      gateway = 'gw 192.168.43.1';
      await hub.upkeep();
      await new Promise((r) => setTimeout(r, 20));
      expect(hub.status).toMatchObject({ mode: 'off', problem: LAN_MOVED });
      expect(hubSwitchOn()).toBe(false);
      expect(locks).toEqual(['held dawa-lan-hub', 'released dawa-lan-hub']);
      // The app restarts the LAN service when the switch goes off: the reason stays said...
      const after = service(ph, pc, { shell });
      await after.start();
      expect(after.status.problem).toBe(LAN_MOVED);
      await after.stop();
      // ...until the owner turns it on again.
      setHubSwitch(true);
      setHubSwitch(false);
      const later = service(ph, pc, { shell });
      await later.start();
      expect(later.status.problem).toBeNull();
    } finally {
      delete (nav as { locks?: unknown }).locks;
      setHubSwitch(false);
    }
  });

  it('the hub PC and a phone that scanned its signed code keep each other in step', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const pc = await ledger(pcKey);
    const phone = await ledger(phoneKey);
    const shell = fakeShell();

    // The PC: the desktop app, switched on as the hub. Its code is signed by its own key.
    setHubSwitch(true);
    const hub = service(ph, pc, { shell });
    await hub.start();
    setHubSwitch(false);
    expect(hub.status.mode).toBe('hub');
    expect(hub.status.addrs).toEqual(['192.168.1.20:47820']);
    expect(hub.status.link).toMatch(/^https:\/\/app\.dawatill\.app\/\?lan#/);

    // The phone scanned it (not a desktop app).
    scan(hub.status.link ?? '');
    const phoneSide = service(ph, phone, {
      shell: null,
      connect: () => Promise.resolve(shell.dial()),
    });
    await phoneSide.start();
    expect(phoneSide.status.mode).toBe('client');

    await addProduct(pc, 'prod-pc');
    await hub.run();
    await addProduct(phone, 'prod-phone');
    await phoneSide.run();
    await hub.run();
    expect(await products(phone)).toEqual(['prod-pc', 'prod-phone']);
    expect(await products(pc)).toEqual(['prod-pc', 'prod-phone']);
    expect(phoneSide.status).toMatchObject({ connected: true, problem: null });
    expect(hub.status.devices).toBe(1);
    expect(lanStatusLine(hub.status)).toBe('Local network: connected (1 device)');
  });

  it('a phone whose hub is off shows "not connected" and keeps its changes', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const phone = await ledger(phoneKey);
    scan(await hubCode(ph, pcKey));
    const s = service(ph, phone, {
      shell: null,
      connect: () => Promise.reject(new Error('The PC did not answer')),
    });
    await s.start();
    await addProduct(phone, 'prod-offline');
    await s.run();
    expect(lanStatusLine(s.status)).toBe('Local network: not connected');
    expect(s.status.problem).toBeNull();
    expect(await products(phone)).toEqual(['prod-offline']);
  });

  it('a phone on an older licence revision installs the newer one the hub serves (§4)', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const phone = await ledger(phoneKey);
    const hub = testHub(ph);
    // The PC brought revision 3 (a phone added at the vendor) to its hub while the phone was away.
    const rev3 = ph.licence({ revision: 3 });
    const { lanClient } = await import('@dawa/sync/lan-testkit');
    await (await lanClient(hub, ph, pcKey, { licence: rev3 })).pullPage(null);
    scan(await hubCode(ph, pcKey));
    const installed: string[] = [];
    const s = service(ph, phone, {
      shell: null,
      connect: viaHub(hub),
      installLicence: (json) => {
        installed.push(json);
        return Promise.resolve();
      },
    });
    await s.start();
    await s.run(); // refused as an old copy, with the newest attached
    expect(installed).toEqual([JSON.stringify(rev3)]);
    await s.run(); // not installed twice
    expect(installed).toHaveLength(1);
  });

  it('a hub-signed device_removed on the LAN locks nothing and saves no global notice (M6)', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const phone = await ledger(phoneKey);
    const hub = testHub(ph);
    scan(await hubCode(ph, pcKey));
    const s = service(ph, phone, { shell: null, connect: viaHub(hub) });
    await s.start();
    await addProduct(phone, 'prod-1');
    await s.run();
    // The hub PC (the oldest device) signs a removal of the phone and gives it to its own hub.
    const n = removal(ph, pcKey, phoneKey, 1, (await firstOp(phone)).hash);
    const conn = lanFetch(viaHub(hub), (ch) => channelFetch(ch));
    await presentNotices(
      {
        hubDeviceId: 'pc-hub01',
        licenceId: ph.licence().licenceId,
        kid: await kidOf(ph),
        connection: conn,
        licenceJson: JSON.stringify(ph.licence()),
        deviceId: pcKey.deviceId,
        signer: (purpose, bind) =>
          Promise.resolve(
            createDeviceProof({
              deviceId: pcKey.deviceId,
              secretKeyHex: pcKey.secretKeyHex,
              licenceId: ph.licence().licenceId,
              purpose,
              nowMs: Date.now(),
              bind,
            }),
          ),
      },
      [n],
    );
    await addProduct(phone, 'prod-2');
    await s.run();
    expect(s.status.problem).toBe(LAN_MAYBE_REMOVED);
    // Nothing global: no saved notice, no removed mark, and the till keeps selling.
    expect(await savedRemovalNotices(phone.db)).toEqual([]);
    expect(
      readRemovedMark(ph.licence().licenceId, phoneKey.deviceId, phoneKey.publicKeyHex),
    ).toBeNull();
    await addProduct(phone, 'prod-3');
    expect(await products(phone)).toEqual(['prod-1', 'prod-2', 'prod-3']);
  });

  it('a global removal the hub will not take is a LAN status, never a sync block (M9)', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01', 'tab-01']);
    const [pcKey, phoneKey, tabKey] = ph.devices as [TestDevice, TestDevice, TestDevice];
    const phone = await ledger(phoneKey);
    const tab = await ledger(tabKey);
    const hub = testHub(ph);
    scan(await hubCode(ph, pcKey));
    // The tab sells twice; the hub holds both.
    const tabSide = service(ph, tab, { shell: null, connect: viaHub(hub) });
    await tabSide.start();
    await addProduct(tab, 'prod-t1');
    await addProduct(tab, 'prod-t2');
    await tabSide.run();
    expect((await hub.heads()).devices['tab-01']).toBeGreaterThan(1);
    // The phone learned from the cloud that the tab was removed after its first op (global).
    const n: RemovalNotice = removal(ph, pcKey, tabKey, 1, (await firstOp(tab)).hash);
    await saveRemovalNotices(phone.db, [n]);
    // A hub that ignores the notices tills present, and serves the tab's later op.
    const lying = viaHub(hub, (r, send) =>
      new URL(r.url).pathname === LAN_NOTICES_PATH
        ? Promise.resolve(Response.json({ accepted: 0 }))
        : send(r),
    );
    scan(await hubCode(ph, pcKey));
    const s = service(ph, phone, { shell: null, connect: lying });
    await s.start();
    await s.run(); // never throws
    expect(s.status.problem).toBe(LAN_REMOVAL_NOT_TAKEN);
    expect(s.status.connected).toBe(false);
    // Nothing of the tab past its bound got in, and nothing was locked or saved.
    expect(await products(phone)).not.toContain('prod-t2');
    expect(
      readRemovedMark(ph.licence().licenceId, phoneKey.deviceId, phoneKey.publicKeyHex),
    ).toBeNull();
    expect(await savedRemovalNotices(phone.db)).toHaveLength(1);

    // An honest hub takes the notice before the pull: the round goes through.
    scan(await hubCode(ph, pcKey));
    const honest = service(ph, phone, { shell: null, connect: viaHub(hub) });
    await honest.start();
    await honest.run();
    expect(honest.status).toMatchObject({ connected: true, problem: null });
    // It dropped what it held past the bound (whole batches: here, all of the tab's).
    expect((await hub.heads()).devices['tab-01'] ?? 0).toBeLessThanOrEqual(1);
  });
});
