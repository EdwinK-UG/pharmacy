/**
 * The local network in the app (ADR-027): the hub's QR link on a device, and the LAN sync service
 * as a phone (client) and as the hub PC (behind a stand-in for the desktop shell), with real
 * ledgers and a real `LanHub`. Made-up data only.
 */
import { CommandBus } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import {
  createRoundLock,
  lanLink,
  memoryKvBackend,
  parseLanLink,
  type LanHubRecord,
  type MessageChannelLike,
  type PeerEvent,
} from '@dawa/sync';
import { testPharmacy, type TestDevice, type TestPharmacy } from '@dawa/sync/lan-testkit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DesktopHub } from './desktop-hub.js';
import { consumeLanLink, hubFor, setHubSwitch } from './lan-link.js';
import { LanSyncService, getLanStatus, lanStatusLine, type LanContext } from './lan-service.js';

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
  (globalThis as { window?: unknown }).window = { localStorage: new MemStorage() };
});
afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

const record: LanHubRecord = {
  v: 1,
  licenceId: 'lic_LANTEST0001',
  kid: '0123456789abcdef',
  hubDeviceId: 'pc-hub01',
  addrs: ['192.168.1.20:47820'],
  ufrag: 'AbCd1234',
  pwd: 'abcdefghijklmnopqrstuv',
  fingerprint: 'A'.repeat(43),
};

describe('the hub’s code on a device (ADR-027 §2)', () => {
  it('takes the link out of the address bar and keeps it for this pharmacy and key only', () => {
    const link = lanLink('https://app.dawatill.app', record);
    let replaced = '';
    consumeLanLink(
      new URL(link) as unknown as Location,
      {
        replaceState: (_s: unknown, _t: string, url: string) => (replaced = url),
      } as unknown as History,
    );
    expect(replaced).toBe('/');
    expect(hubFor('lic_OTHER00001', record.kid, 'phone-01')).toEqual({
      refused: 'That code is for another pharmacy.',
    });
    // Refused codes are not kept; scanning again works.
    consumeLanLink(
      new URL(link) as unknown as Location,
      { replaceState: () => undefined } as never,
    );
    expect(hubFor(record.licenceId, 'ffffffffffffffff', 'phone-01')).toMatchObject({
      refused: expect.stringContaining('another sync key') as unknown,
    });
    consumeLanLink(
      new URL(link) as unknown as Location,
      { replaceState: () => undefined } as never,
    );
    expect(hubFor(record.licenceId, record.kid, 'phone-01')).toEqual({ record });
    // Kept for next time.
    expect(hubFor(record.licenceId, record.kid, 'phone-01')).toEqual({ record });
    // A stored record edited by hand is not trusted.
    const w = (globalThis as unknown as { window: { localStorage: MemStorage } }).window;
    w.localStorage.setItem(
      `dawa.lan.hub.${record.licenceId}`,
      JSON.stringify({ ...record, ufrag: 'x\r\na=evil' }),
    );
    expect(hubFor(record.licenceId, record.kid, 'phone-01')).toBeNull();
  });

  it('the status line is plain', () => {
    const base = { ...getLanStatus() };
    expect(lanStatusLine({ ...base, mode: 'hub', devices: 2 })).toBe(
      'Local network: connected (2 devices)',
    );
    expect(lanStatusLine({ ...base, mode: 'hub', devices: 1 })).toBe(
      'Local network: connected (1 device)',
    );
    expect(lanStatusLine({ ...base, mode: 'client', connected: true })).toBe(
      'Local network: connected',
    );
    expect(lanStatusLine({ ...base, mode: 'client', connected: false })).toBe(
      'Local network: not connected',
    );
    expect(lanStatusLine({ ...base, mode: 'off' })).toBe('Local network: off');
  });
});

interface Ledger {
  db: LanContext['db'];
  bus: CommandBus;
  device: TestDevice;
}

const opened: Ledger[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((l) => l.db.destroy()));
});

async function ledger(ph: TestPharmacy, device: TestDevice): Promise<Ledger> {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, device.deviceId, 'unenforced');
  const l = { db, bus, device };
  opened.push(l);
  void ph;
  return l;
}

function context(ph: TestPharmacy, l: Ledger, over: Partial<LanContext>): LanContext {
  return {
    db: l.db,
    bus: l.bus,
    deviceId: l.device.deviceId,
    licence: ph.licence(),
    licenceJson: JSON.stringify(ph.licence()),
    syncKey: ph.syncKey,
    formerDevices: [],
    trustedKeys: [ph.vendor.publicKeyHex],
    allowTestLicence: false,
    roundLock: createRoundLock(),
    onRemoteChanges: () => undefined,
    appOrigin: 'https://app.dawatill.app',
    manual: true,
    secretKeyHex: () => l.device.secretKeyHex,
    ...over,
  };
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

/**
 * A stand-in for the desktop shell: the hub's events come from the tills' channels, and what the
 * hub sends a peer goes to that till.
 */
function fakeShell(): DesktopHub & { dial(): MessageChannelLike } {
  const events: PeerEvent[] = [];
  const waiters: Array<() => void> = [];
  const tills = new Map<number, MessageChannelLike & { isOpen: boolean }>();
  let nextPeer = 1;
  const push = (e: PeerEvent) => {
    events.push(e);
    waiters.splice(0).forEach((w) => w());
  };
  return {
    store: memoryKvBackend(),
    start: () =>
      Promise.resolve({
        port: 47820,
        addrs: ['192.168.1.20:47820'],
        ufrag: 'AbCd1234',
        pwd: 'abcdefghijklmnopqrstuv',
        fingerprint: 'A'.repeat(43),
        connected: 0,
      }),
    stop: () => Promise.resolve(),
    info: () => Promise.resolve(null),
    next: async (waitMs) => {
      if (events.length === 0) {
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, Math.min(waitMs, 50));
        });
      }
      return events.splice(0);
    },
    send: (peer, data) => {
      const t = tills.get(peer);
      queueMicrotask(() => t?.onmessage?.(data.slice()));
    },
    close: (peer) => {
      const t = tills.get(peer);
      if (t?.isOpen) {
        t.isOpen = false;
        t.onclose?.();
      }
    },
    dial() {
      const peer = nextPeer++;
      const ch: MessageChannelLike & { isOpen: boolean } = {
        isOpen: true,
        onmessage: null,
        onclose: null,
        get open() {
          return ch.isOpen;
        },
        send: (data) => push({ kind: 'message', peer, data: data.slice() }),
        close: () => {
          ch.isOpen = false;
          push({ kind: 'closed', peer });
        },
      };
      tills.set(peer, ch);
      push({ kind: 'connected', peer });
      return ch;
    },
  };
}

describe('LAN sync service (ADR-027)', () => {
  it('the hub PC and a phone that scanned its code keep each other in step', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const pc = await ledger(ph, pcKey);
    const phone = await ledger(ph, phoneKey);
    const shell = fakeShell();

    // The PC: the desktop app, switched on as the hub.
    setHubSwitch(true);
    const hubService = new LanSyncService(context(ph, pc, { shell }));
    await hubService.start();
    expect(getLanStatus().mode).toBe('hub');
    const link = getLanStatus().link;
    expect(link).toMatch(/^https:\/\/app\.dawatill\.app\/\?lan#/);
    const parsed = parseLanLink(link ?? '');
    expect(parsed?.hubDeviceId).toBe('pc-hub01');
    hubService.stop(); // the status store is one per app: run the phone's side in turn
    setHubSwitch(false);

    // The phone: it scanned the code; it is not a desktop app.
    consumeLanLink(
      new URL(link ?? '') as unknown as Location,
      { replaceState: () => undefined } as never,
    );
    setHubSwitch(true);
    const hubAgain = new LanSyncService(context(ph, pc, { shell }));
    await hubAgain.start();
    setHubSwitch(false);
    const phoneService = new LanSyncService(
      context(ph, phone, { shell: null, connect: () => Promise.resolve(shell.dial()) }),
    );
    await addProduct(pc, 'prod-pc');
    await hubAgain.run();
    await phoneService.start();
    await addProduct(phone, 'prod-phone');
    await phoneService.run();
    await hubAgain.run();
    expect(await products(phone)).toEqual(['prod-pc', 'prod-phone']);
    expect(await products(pc)).toEqual(['prod-pc', 'prod-phone']);
    expect(getLanStatus().connected).toBe(true);
    phoneService.stop();
    hubAgain.stop();
  });

  it('a phone whose hub is off shows "not connected" and keeps its changes', async () => {
    const ph = await testPharmacy(['pc-hub01', 'phone-01']);
    const phone = await ledger(ph, (ph.devices as TestDevice[])[1] as TestDevice);
    const { kid } = await import('@dawa/sync').then((m) =>
      m.deriveSyncKeys(ph.syncKey, ph.licence().licenceId),
    );
    consumeLanLink(
      new URL(
        lanLink('https://app.dawatill.app', { ...record, licenceId: ph.licence().licenceId, kid }),
      ) as unknown as Location,
      { replaceState: () => undefined } as never,
    );
    const service = new LanSyncService(
      context(ph, phone, { shell: null, connect: () => Promise.reject(new Error('no answer')) }),
    );
    await service.start();
    await addProduct(phone, 'prod-offline');
    await service.run();
    expect(lanStatusLine(getLanStatus())).toBe('Local network: not connected');
    expect(await products(phone)).toEqual(['prod-offline']);
    service.stop();
  });
});
