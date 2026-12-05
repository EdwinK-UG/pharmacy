/**
 * Sync on the pharmacy's own network (ADR-027): a second engine next to the cloud one, on the same
 * ledger, one round at a time (the shared round lock). On the hub PC (the desktop app, switched on)
 * it runs the local relay (`LanHub`) and syncs with it in-process; on any other device it reaches
 * the hub the QR code named over WebRTC. The transport is the cloud's, unchanged, so every check a
 * till makes on the cloud's batches it makes on the hub's.
 *
 * Status, minimal: "Local network: connected (2 devices)" on the hub, "connected" or "not
 * connected" elsewhere.
 */
import { isScrubPlaceholder, type CommandBus } from '@dawa/core';
import { createDeviceProof, type Licence, type LicenceDevice } from '@dawa/licensing';
import {
  ChannelClosedError,
  LanHub,
  SyncHttpError,
  SyncEngine,
  asOpRelay,
  bufferedHubStore,
  channelFetch,
  channelPair,
  connectHub,
  createCloudTransport,
  deriveSyncKeys,
  lanBaseUrl,
  lanFetch,
  lanLink,
  memoryStateStore,
  serveChannel,
  servePeers,
  type ChainedSyncOp,
  type LanHubRecord,
  type MessageChannelLike,
  type PeerServer,
} from '@dawa/sync';
import { useSyncExternalStore } from 'react';
import { getDeviceKeys } from '../../licence/device.js';
import { saveRemovalNotice, savedRemovalNotices } from '../remove-device.js';
import { desktopHub, type DesktopHub, type HubInfo } from './desktop-hub.js';
import { hubFor, hubSwitchOn } from './lan-link.js';

export interface LanStatus {
  /** `hub`: this PC is the pharmacy's hub; `client`: this device uses one; `off`: neither. */
  mode: 'off' | 'hub' | 'client';
  /** This device can be the hub (the desktop app). */
  canHost: boolean;
  /** Client: the last round reached the hub. Hub: the relay is running. */
  connected: boolean;
  /** Hub: tills connected now. */
  devices: number;
  lastSyncedAt: number | null;
  /** The QR code's link (hub only). */
  link: string | null;
  /** Something to tell the owner, in plain words (a refused code, a port that would not open). */
  problem: string | null;
}

const OFF: LanStatus = {
  mode: 'off',
  canHost: false,
  connected: false,
  devices: 0,
  lastSyncedAt: null,
  link: null,
  problem: null,
};

let status: LanStatus = OFF;
const listeners = new Set<() => void>();
function publish(next: Partial<LanStatus>): void {
  status = { ...status, ...next };
  for (const l of listeners) l();
}

/** The one line the owner sees. */
export function lanStatusLine(s: LanStatus): string {
  if (s.mode === 'hub') {
    return `Local network: connected (${String(s.devices)} ${s.devices === 1 ? 'device' : 'devices'})`;
  }
  if (s.mode === 'client')
    return s.connected ? 'Local network: connected' : 'Local network: not connected';
  return 'Local network: off';
}

export function getLanStatus(): LanStatus {
  return status;
}

export function useLanStatus(): LanStatus {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getLanStatus,
    getLanStatus,
  );
}

export interface LanContext {
  db: ConstructorParameters<typeof SyncEngine>[0];
  bus: CommandBus;
  deviceId: string;
  licence: Licence;
  licenceJson: string;
  syncKey: Uint8Array;
  formerDevices: readonly LicenceDevice[];
  trustedKeys: readonly string[];
  allowTestLicence: boolean;
  roundLock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Other devices' changes arrived (screens refresh). */
  onRemoteChanges: () => void;
  /** The origin the QR link opens (the app's own). */
  appOrigin: string;
  /** Tests: the desktop shell and the WebRTC connect. */
  shell?: DesktopHub | null;
  connect?: (r: LanHubRecord) => Promise<MessageChannelLike>;
  /** Tests: no timers. */
  manual?: boolean;
  /** Tests: this device's secret key (default: the device key in this browser). */
  secretKeyHex?: () => string;
}

const ROUND_EVERY_MS = 20_000;
const NUDGE_MS = 1_500;

async function readOwnOps(
  db: LanContext['db'],
  deviceId: string,
  afterSeq: number,
  limit: number,
): Promise<ChainedSyncOp[]> {
  const rows = await db
    .selectFrom('ops')
    .selectAll()
    .where('device_id', '=', deviceId)
    .where('seq', '>', afterSeq)
    .orderBy('seq', 'asc')
    .limit(limit)
    .execute();
  return rows.map((r) => ({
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
  }));
}

export class LanSyncService {
  private engine: SyncEngine | null = null;
  private stopFns: Array<() => void> = [];
  private stopped = false;
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  private peers: PeerServer | null = null;
  private notices: unknown[] = [];
  private shell: DesktopHub | null;

  constructor(private readonly ctx: LanContext) {
    this.shell = ctx.shell !== undefined ? ctx.shell : desktopHub();
  }

  async start(): Promise<void> {
    const { ctx } = this;
    status = { ...OFF, canHost: this.shell !== null };
    publish({});
    const { kid } = await deriveSyncKeys(ctx.syncKey, ctx.licence.licenceId);
    this.notices = await savedRemovalNotices(ctx.db).catch(() => []);
    let fetchFn: (r: Request) => Promise<Response>;
    let hubDeviceId: string;
    if (this.shell && hubSwitchOn()) {
      const started = await this.startHub(kid).catch((e: unknown) => {
        publish({ problem: e instanceof Error ? e.message : String(e) });
        return null;
      });
      if (!started) return;
      fetchFn = started;
      hubDeviceId = ctx.deviceId;
    } else {
      const adoption = hubFor(ctx.licence.licenceId, kid, ctx.deviceId);
      if (adoption && 'refused' in adoption) publish({ problem: adoption.refused });
      if (!adoption || !('record' in adoption)) return;
      const record = adoption.record;
      const connect = ctx.connect ?? ((r: LanHubRecord) => connectHub(r));
      const lan = lanFetch(
        () => connect(record),
        (ch) => channelFetch(ch, { onHead: () => this.nudge() }),
      );
      this.stopFns.push(() => lan.close());
      fetchFn = lan.fetch;
      hubDeviceId = record.hubDeviceId;
      publish({ mode: 'client' });
    }
    const transport = createCloudTransport({
      baseUrl: lanBaseUrl(hubDeviceId),
      state: memoryStateStore(),
      fetch: fetchFn,
      maxAttempts: 1,
      autoRetry: false,
    });
    await transport.init({
      savedNotices: this.notices,
      onNotice: (n) => {
        this.notices.push(n);
        void saveRemovalNotice(ctx.db, n).catch(() => undefined);
      },
      syncKey: ctx.syncKey,
      licenceJson: ctx.licenceJson,
      licence: ctx.licence,
      deviceId: ctx.deviceId,
      signer: (purpose, bind) =>
        Promise.resolve(
          createDeviceProof({
            deviceId: ctx.deviceId,
            secretKeyHex: (ctx.secretKeyHex ?? (() => getDeviceKeys().secretKeyHex))(),
            licenceId: ctx.licence.licenceId,
            purpose,
            nowMs: Date.now(),
            bind,
          }),
        ),
      formerDevices: ctx.formerDevices,
      removedBounds: ctx.licence.removed ?? [],
      readOwnOps: (afterSeq, limit) => readOwnOps(ctx.db, ctx.deviceId, afterSeq, limit),
      isScrubbed: (op) => op.type === 'patient.upserted' && isScrubPlaceholder(op.payload),
    });
    this.engine = new SyncEngine(ctx.db, ctx.bus, ctx.deviceId, asOpRelay(transport), {
      roundLock: ctx.roundLock,
    });
    if (ctx.manual) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void this.run();
    }, ROUND_EVERY_MS);
    this.stopFns.push(() => clearInterval(timer));
    void this.run();
  }

  /** Starts the shell's hub and the relay behind it; returns this PC's own in-process `fetch`. */
  private async startHub(kid: string): Promise<(r: Request) => Promise<Response>> {
    const { ctx } = this;
    const shell = this.shell as DesktopHub;
    const info = await shell.start();
    const hub = new LanHub({
      store: bufferedHubStore(shell.store),
      licenceId: ctx.licence.licenceId,
      kid,
      trustedKeys: ctx.trustedKeys,
      allowTestLicence: ctx.allowTestLicence,
      removalNotices: () => this.notices,
      onHead: (head) => {
        this.peers?.notifyHead(head);
        own.notifyHead(head);
      },
    });
    const handle = (r: Request) => hub.handle(r);
    this.peers = servePeers(handle, shell, (n) => publish({ devices: n }));
    // This PC syncs with its own relay through an in-memory channel.
    const [mine, hubSide] = channelPair();
    const own = serveChannel(hubSide, handle);
    this.publishHub(info, kid);
    let polling = true;
    this.stopFns.push(() => {
      polling = false;
      this.peers?.closeAll();
      void shell.stop();
    });
    void (async () => {
      while (polling && !this.stopped) {
        try {
          for (const e of await shell.next(15_000)) this.peers?.onEvent(e);
        } catch {
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
    })();
    return channelFetch(mine);
  }

  private publishHub(info: HubInfo, kid: string): void {
    const { ctx } = this;
    publish({
      mode: 'hub',
      connected: true,
      devices: info.connected,
      problem:
        info.addrs.length === 0
          ? 'This computer is not on a Wi-Fi or local network. Connect it, then turn this on again.'
          : null,
      link:
        info.addrs.length === 0
          ? null
          : lanLink(ctx.appOrigin, {
              v: 1,
              licenceId: ctx.licence.licenceId,
              kid,
              hubDeviceId: ctx.deviceId,
              addrs: info.addrs,
              ufrag: info.ufrag,
              pwd: info.pwd,
              fingerprint: info.fingerprint,
            }),
    });
  }

  /** A local change, or the hub's "something new": a round soon. */
  nudge(): void {
    if (this.stopped || this.ctx.manual) return;
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.nudgeTimer = setTimeout(() => void this.run(), NUDGE_MS);
  }

  /** One round with the hub. Never throws. */
  async run(): Promise<void> {
    if (this.stopped || !this.engine) return;
    try {
      const report = await this.engine.syncOnce();
      this.notices = await savedRemovalNotices(this.ctx.db).catch(() => this.notices);
      publish({
        connected: true,
        ...(report.blocked ? { problem: report.blocked.message } : { lastSyncedAt: Date.now() }),
      });
      if (report.inserted > 0) this.ctx.onRemoteChanges();
    } catch (err) {
      // Not reachable (the hub PC is off, or another network): not an error, just "not connected".
      // Anything else (a refusal, a batch that does not verify) is said, in the hub's own words.
      const offline =
        err instanceof ChannelClosedError ||
        (err instanceof SyncHttpError && err.code === 'network') ||
        (err instanceof Error && /did not answer|connection/i.test(err.message));
      publish({
        connected: false,
        ...(offline ? {} : { problem: err instanceof Error ? err.message : String(err) }),
      });
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    for (const f of this.stopFns.splice(0)) f();
    status = OFF;
    publish({});
  }
}

let active: LanSyncService | null = null;

export function getLanService(): LanSyncService | null {
  return active;
}

export function startLanService(ctx: LanContext): LanSyncService {
  active?.stop();
  active = new LanSyncService(ctx);
  void active.start();
  return active;
}

export function stopLanService(): void {
  active?.stop();
  active = null;
}
