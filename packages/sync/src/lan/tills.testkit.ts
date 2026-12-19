/**
 * Tills with real ledgers for the LAN tests (ADR-027): each with a LAN engine (the LAN transport:
 * framed requests over an in-memory channel to a hub, v2 proofs on the channel's challenge) and a
 * cloud engine. The two run independently (no shared lock). Made-up data only.
 */
import { CommandBus, type CommandContext, type LedgerCommand, type LedgerOpType } from '@dawa/core';
import { createDeviceProof } from '@dawa/licensing';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { expect } from 'vitest';
import { asOpRelay, type CloudInit, type CloudSyncTransport } from '../cloud/transport.js';
import { SyncEngine } from '../engine.js';
import { channelFetch, channelPair, serveChannel } from './channel.js';
import { LanHub, memoryHubStore, memoryMarks, type LanHubOptions } from './hub.js';
import { createLanTransport, lanOpRelay, presentNotices } from './transport.js';
import { lanFetch, type LanConnection } from './webrtc.js';
import { lanClient, type TestDevice, type TestPharmacy } from './testkit.js';

export const T0 = Date.UTC(2026, 11, 5, 6, 0, 0);
export const CLOUD_URL = 'https://reader.test';
export const HUB_ID = 'pc-hub01';

export interface Till {
  id: string;
  db: Kysely<LedgerDatabase>;
  bus: CommandBus;
  lan: SyncEngine;
  cloud: SyncEngine;
  lanTransport: CloudSyncTransport;
  cloudTransport: CloudSyncTransport;
  /** The till's connection to the hub (the LAN transport's; the cloud proxy shares it). */
  connection: LanConnection;
  clockMs: number;
  n: number;
}

/** Tills made so far (close them after each test with `closeTills`). */
const open: Till[] = [];
export async function closeTills(): Promise<void> {
  await Promise.all(open.splice(0).map((t) => t.db.destroy()));
}

/** A relay that can be cut off (the internet down, or the hub PC switched off). */
export class Switchable {
  private on = true;
  /** Open channels to this relay: switching it off closes them, as a PC switched off would. */
  readonly channels: { close(): void }[] = [];
  constructor(readonly hub: LanHub) {}
  get up(): boolean {
    return this.on;
  }
  set up(v: boolean) {
    this.on = v;
    if (!v) for (const c of this.channels.splice(0)) c.close();
  }
  /** Stands between the tills and the hub (a lying hub rewrites answers here). */
  through: (r: Request, send: (r: Request) => Promise<Response>) => Promise<Response> = (r, send) =>
    send(r);
  /** The hub's handler for a channel with this challenge, behind the switch and `through`. */
  handleWith =
    (ctx: { challenge: string }) =>
    (r: Request): Promise<Response> =>
      this.up
        ? this.through(r, (rr) => this.hub.handle(rr, ctx))
        : Promise.reject(new Error('unreachable'));
}

export function newHub(ph: TestPharmacy, over: Partial<LanHubOptions> = {}): LanHub {
  return new LanHub({
    store: memoryHubStore(),
    marks: memoryMarks(),
    licenceId: ph.licence().licenceId,
    kid: ph.kid,
    hubDeviceId: HUB_ID,
    trustedKeys: [ph.vendor.publicKeyHex],
    allowTestLicence: false,
    ...over,
  });
}

export async function till(
  ph: TestPharmacy,
  device: TestDevice,
  lanHub: Switchable,
  cloud: Switchable,
  clockMs = T0,
  lanInit: Partial<CloudInit> = {},
  /** The cloud side's init: where global notices are kept (`savedNotices`, `onNotices`). */
  cloudInit: Partial<CloudInit> = {},
  /** This till's ledger again (a restart, e.g. under a new sync key); a fresh one otherwise. */
  ledger?: Pick<Till, 'db' | 'bus'>,
): Promise<Till> {
  let db: Kysely<LedgerDatabase>;
  let bus: CommandBus;
  if (ledger) {
    ({ db, bus } = ledger);
  } else {
    db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
    await runLedgerMigrations(db);
    bus = await CommandBus.open(db, device.deviceId, 'unenforced');
  }
  const licence = ph.licence();
  // Over the LAN: framed requests on a channel (the hub sends its challenge first), reconnecting
  // when the hub comes back.
  const connection = lanFetch(
    () => {
      if (!lanHub.up) return Promise.reject(new Error('The PC did not answer'));
      const [tillSide, hubSide] = channelPair();
      serveChannel(hubSide, (r, ctx) => lanHub.handleWith(ctx)(r), lanHub.hub.newChallenge());
      lanHub.channels.push(hubSide);
      return Promise.resolve(tillSide);
    },
    (ch) => channelFetch(ch),
  );
  const lanTransport = await createLanTransport({
    hubDeviceId: HUB_ID,
    licenceId: licence.licenceId,
    kid: ph.kid,
    connection,
  });
  await lanTransport.init({
    syncKey: ph.syncKey,
    licenceJson: JSON.stringify(licence),
    licence,
    deviceId: device.deviceId,
    signer: (purpose, bind) =>
      Promise.resolve(
        createDeviceProof({
          deviceId: device.deviceId,
          secretKeyHex: device.secretKeyHex,
          licenceId: licence.licenceId,
          purpose,
          nowMs: Date.now(),
          bind,
        }),
      ),
    ...lanInit,
  });
  // The cloud: the relay contract in memory (a hub instance standing in for the Worker).
  const cloudTransport = await lanClient(cloud.hub, ph, device, {
    fetch: (r, send) =>
      cloud.up ? cloud.through(r, send) : Promise.reject(new Error('unreachable')),
    baseUrl: CLOUD_URL,
    init: cloudInit,
  });
  const t: Till = {
    id: device.deviceId,
    lanTransport,
    cloudTransport,
    connection,
    db,
    bus,
    clockMs,
    n: 0,
    lan: new SyncEngine(db, bus, device.deviceId, lanOpRelay(lanTransport), {
      pushBatch: 4,
      pageSize: 6,
      now: () => t.clockMs,
      replay: 'now',
      discardCheckpointOnReset: false,
    }),
    cloud: new SyncEngine(db, bus, device.deviceId, asOpRelay(cloudTransport), {
      pushBatch: 4,
      pageSize: 6,
      now: () => t.clockMs,
      replay: 'now',
    }),
  };
  if (!ledger) open.push(t);
  return t;
}

export function ctx(t: Till): CommandContext {
  return {
    tenantId: 'ten-local',
    branchId: 'br-1',
    deviceId: t.id,
    actorUserId: 'usr-1',
    nowMs: t.clockMs,
  };
}

export async function run<T extends LedgerOpType>(t: Till, cmd: LedgerCommand<T>) {
  t.clockMs += 1_000;
  return t.bus.dispatch(cmd, ctx(t));
}

export async function seed(t: Till): Promise<void> {
  for (const p of ['prod-a', 'prod-b']) {
    await run(t, {
      type: 'product.upserted',
      payload: { productId: p, fields: { brandName: `Test ${p}`, regClass: 'OTC' } },
    });
    // The unit `sell` uses (the bus checks qty x unit size = qtyBase since R1-S1).
    await run(t, {
      type: 'product_unit.upserted',
      payload: {
        productId: p,
        level: 'tab',
        name: 'Tablet',
        baseQty: 1,
        sellPriceUgx: 500,
        splittable: false,
      },
    });
    await run(t, {
      type: 'batch.received',
      payload: {
        batchId: `b-${p}`,
        productId: p,
        batchNo: `BN-${p}`,
        expiryDate: '2029-01-31',
        costPerBaseUnit: 100,
        receivedAt: new Date(t.clockMs).toISOString(),
        qtyBase: 100,
        movementId: `m-rcv-${p}`,
      },
    });
  }
}

export async function openShift(t: Till) {
  await run(t, {
    type: 'shift.opened',
    payload: {
      shiftId: `shift-${t.id}`,
      userId: 'usr-1',
      openingFloatUgx: 0,
      openedAt: new Date(t.clockMs).toISOString(),
    },
  });
}

export async function sell(t: Till, productId: string, qty: number) {
  t.n += 1;
  const id = `${t.id}-${String(t.n)}`;
  await run(t, {
    type: 'sale.completed',
    payload: {
      saleId: `s-${id}`,
      number: `RCP-${id}`,
      channel: 'retail',
      cashierId: 'usr-1',
      shiftId: `shift-${t.id}`,
      subtotalUgx: qty * 500,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: qty * 500,
      roundingUgx: 0,
      createdAt: new Date(t.clockMs).toISOString(),
      lines: [
        {
          lineId: `l-${id}`,
          productId,
          batchId: `b-${productId}`,
          movementId: `m-${id}`,
          unitLevel: 'tab',
          qty,
          qtyBase: qty,
          unitPriceUgx: 500,
          discountUgx: 0,
          costBaseUgx: 100,
        },
      ],
      payments: [{ paymentId: `p-${id}`, method: 'cash', amountUgx: qty * 500 }],
    },
  });
}

export async function stock(t: Till, batchId: string): Promise<number> {
  const r = await t.db
    .selectFrom('stock_levels')
    .select('qty_base')
    .where('batch_id', '=', batchId)
    .executeTakeFirst();
  return r?.qty_base ?? 0;
}

export async function count(t: Till, table: 'ops' | 'sales'): Promise<number> {
  const r = await sql<{ n: number }>`SELECT count(*) AS n FROM ${sql.table(table)}`.execute(t.db);
  return Number(r.rows[0]?.n ?? 0);
}

/** One round on every till that can reach the relay; an unreachable relay is "offline". */
export async function roundAll(tills: Till[], which: 'lan' | 'cloud') {
  for (const t of tills) {
    try {
      const r = await t[which].syncOnce();
      expect(r.blocked).toBeNull();
    } catch (e) {
      expect(String(e)).toMatch(/reached|unreachable|answer/i);
    }
  }
}

/** Presents removal notices to a hub over its own channel, as a till's LAN service does. */
export async function presentVia(
  hub: Switchable,
  ph: TestPharmacy,
  device: TestDevice,
  notices: readonly unknown[],
): Promise<number> {
  const connection = lanFetch(
    () => {
      const [tillSide, hubSide] = channelPair();
      serveChannel(hubSide, (r, ctx) => hub.handleWith(ctx)(r), hub.hub.newChallenge());
      return Promise.resolve(tillSide);
    },
    (ch) => channelFetch(ch),
  );
  const licence = ph.licence();
  return presentNotices(
    {
      hubDeviceId: HUB_ID,
      licenceId: licence.licenceId,
      kid: ph.kid,
      connection,
      licenceJson: JSON.stringify(licence),
      deviceId: device.deviceId,
      signer: (purpose, bind) =>
        Promise.resolve(
          createDeviceProof({
            deviceId: device.deviceId,
            secretKeyHex: device.secretKeyHex,
            licenceId: licence.licenceId,
            purpose,
            nowMs: Date.now(),
            bind,
          }),
        ),
    },
    notices,
  );
}
