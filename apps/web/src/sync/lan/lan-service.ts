import { countDrop } from './count-drop.js';
/**
 * Sync on the pharmacy's own network (ADR-027): a second engine next to the cloud one, on the same
 * ledger, with its own rounds (§3: the two never wait for each other; the database runs one
 * transaction at a time). On the hub PC (the desktop app, switched on) it runs the local relay
 * (`LanHub`) and syncs with it in-process; on any other device it reaches the hub its signed QR
 * code named, over WebRTC. The transport is the cloud's, so every check a till makes on the cloud's
 * batches it makes on the hub's.
 *
 * What the LAN says never locks this device or saves a global removal (M5, M6): the LAN transport
 * gets this device's global notices read-only and no `onNotices`, and every refusal or batch it
 * will not take is a line under the "Local network" status, never a sync block.
 */
import { isScrubPlaceholder, readPatientScrubWitnesses, type CommandBus } from '@dawa/core';
import {
  createDeviceProof,
  type Licence,
  type LicenceDevice,
  type RemovalNotice,
} from '@dawa/licensing';
import {
  ChannelClosedError,
  LAN_ENGINE_OPTIONS,
  LanDeviceRefusedError,
  LanHub,
  LanRemovalNotTakenError,
  SyncBatchError,
  SyncEngine,
  SyncHttpError,
  SyncRoundTimeoutError,
  bufferedHubStore,
  channelFetch,
  channelPair,
  connectHub,
  createLanTransport,
  deriveSyncKeys,
  headsAgainstLedger,
  lanFetch,
  lanLink,
  lanOpRelay,
  newerServedLicence,
  serveChannel,
  servePeers,
  signLanLink,
  type ChainedSyncOp,
  type CloudSyncTransport,
  type KvBackend,
  type LanConnection,
  type LanHubMarks,
  type LanHubRecord,
  type MessageChannelLike,
  type PeerServer,
  type RemoteOpsSummary,
} from '@dawa/sync';
import { useSyncExternalStore } from 'react';
import { getDeviceKeys } from '../../licence/device.js';
import { readTransportState, savedRemovalNotices, writeTransportState } from '../remove-device.js';
import { hasRemovedHistoryBound } from '../heads.js';
import { historyFindingMessage, isHistoryProgress } from '../history-status.js';
import type { LiveRelay } from '../service.js';
import { desktopHub, type DesktopHub, type HubInfo } from './desktop-hub.js';
import { LAN_MOVED, checkNetwork, holdPageAwake, nextPaint } from './hub-guard.js';
import { setHubRoute } from './hub-route.js';
import {
  firewallDeclined,
  forgetHub as forgetStoredHub,
  hubFor,
  hubSwitchOn,
  setFirewallDeclined,
  hubOffReason,
  setHubSwitch,
  tillsPerAddress,
  turnHubOffBecause,
} from './lan-link.js';

export interface LanStatus {
  /** `hub`: this PC is the pharmacy's hub; `client`: this device uses one; `off`: neither. */
  mode: 'off' | 'hub' | 'client';
  /** This device can be the hub (the desktop app). */
  canHost: boolean;
  /** In step with the hub on the last round (never "synced", §4). Hub: the relay is running. */
  connected: boolean;
  /** Hub: tills connected now. */
  devices: number;
  lastSyncedAt: number | null;
  /** The QR code's link (hub only). */
  link: string | null;
  /** The hub PC's addresses (shown under the status). */
  addrs: string[];
  /** A short line for the owner (a refused code, a refusal on the LAN). Never a sync block. */
  problem: string | null;
  /** A removed device's history still being checked on this relay. */
  historyProgress: string | null;
  /**
   * Hub: Windows Firewall and the hub (ADR-027 §2a). `asking`: Windows is asking the owner now;
   * `failed`: the rule could not be added; `blocked`: a rule blocks this program; `wait`: "Try
   * again" pressed too soon after a "No" (said for a few seconds);
   * `declined`: the owner said no (phones may not reach the PC on some networks: "Try again").
   */
  firewall: 'asking' | 'declined' | 'failed' | 'blocked' | 'wait' | null;
}

export const LAN_OFF: LanStatus = {
  mode: 'off',
  canHost: false,
  connected: false,
  devices: 0,
  lastSyncedAt: null,
  link: null,
  addrs: [],
  problem: null,
  historyProgress: null,
  firewall: null,
};

/** Shown when the LAN refused this device as removed (M6): it is not locked on the LAN's word. */
export const LAN_MAYBE_REMOVED =
  'This device may have been removed. Connect to the internet to check.';
/** A removal this device holds from the cloud that the hub would not take (M9). */
export const LAN_REMOVAL_NOT_TAKEN =
  'The local network did not take a removal. This device keeps syncing through the internet.';
export const LAN_FULL =
  'The local network is full. This device keeps syncing through the internet.';
export const LAN_BAD_BATCH =
  'A change from the local network did not check out, so it was not used. This device keeps syncing through the internet.';
export const LAN_START_FAILED =
  'The local network could not start. Close the app and open it again to try again.';
/** How long a stop waits for a round or upkeep still running (their writes are refused anyway). */
const STOP_WAIT_MS = 5_000;
/** After a "No" to Windows' prompt, "Try again" waits this long (no prompt loop, review S8). */
const FIREWALL_RETRY_WAIT_MS = 5_000;
let lastFirewallNo = -Infinity;
/** While another window's prompt is open: how often, and how many times, to look again. */
const FIREWALL_WATCH_MS = 2_000;
const FIREWALL_WATCH_FOR_MS = 60_000;

export const LAN_BUSY = 'The local network is busy. It tries again shortly.';
export const LAN_LICENCE =
  'The local network did not accept this device’s licence. Connect to the internet to update it.';
export const LAN_REFUSED =
  'The local network could not be used just now. This device keeps syncing through the internet.';
export const LAN_FORK =
  'The local network holds a different history than this device. Contact support.';

let shown: LanStatus = LAN_OFF;
const listeners = new Set<() => void>();
function show(next: LanStatus): void {
  shown = next;
  for (const l of listeners) l();
}

/** The one line the owner sees. */
export function lanStatusLine(s: LanStatus): string {
  if (s.mode === 'hub') {
    const n = `${String(s.devices)} ${s.devices === 1 ? 'device' : 'devices'}`;
    return s.connected ? `Local network: connected (${n})` : `Local network: not in step (${n})`;
  }
  if (s.mode === 'client') {
    return s.connected ? 'Local network: connected' : 'Local network: not connected';
  }
  return 'Local network: off';
}

export function getLanStatus(): LanStatus {
  return shown;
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

/**
 * What a failed LAN round means for the status line. `offline`: the hub did not answer (not an
 * error). Everything else is a line under the status; none of it is a sync block (M6, M9).
 */
export function lanRoundFailure(err: unknown): { offline: boolean; problem: string | null } {
  // Only fixed lines: a hub's own words (its error messages) are never shown (review N-1).
  if (err instanceof LanDeviceRefusedError) return { offline: false, problem: LAN_MAYBE_REMOVED };
  if (err instanceof LanRemovalNotTakenError) {
    return { offline: false, problem: LAN_REMOVAL_NOT_TAKEN };
  }
  if (err instanceof SyncBatchError) {
    return {
      offline: false,
      problem:
        err.reason.code === 'beyond_removal'
          ? LAN_REMOVAL_NOT_TAKEN
          : (historyFindingMessage(err.reason.code) ?? LAN_BAD_BATCH),
    };
  }
  if (err instanceof SyncHttpError) {
    if (err.code === 'network') return { offline: true, problem: null };
    if (err.code === 'device_removed') return { offline: false, problem: LAN_MAYBE_REMOVED };
    if (err.code === 'quota_exceeded') return { offline: false, problem: LAN_FULL };
    if (err.code === 'rate_limited' || err.code === 'busy') {
      return { offline: false, problem: LAN_BUSY };
    }
    if (err.code === 'licence_invalid') return { offline: false, problem: LAN_LICENCE };
    return { offline: false, problem: LAN_REFUSED };
  }
  // This device's own failures to reach the hub (the channel, the connect, the round's limit).
  if (
    err instanceof ChannelClosedError ||
    err instanceof SyncRoundTimeoutError ||
    (err instanceof Error && /did not answer|timed out|connection|unreachable/i.test(err.message))
  ) {
    return { offline: true, problem: null };
  }
  return { offline: false, problem: LAN_REFUSED };
}

/**
 * Writes that end with the service (review S-3): once closed, every write through it fails, and
 * `close` resolves when the writes already under way have finished. A stopped service's round or
 * upkeep still running can then never write to the hub file, or the hub's marks, after the next
 * service starts on them.
 */
export class WriteGate {
  private open = true;
  private readonly inFlight = new Set<Promise<unknown>>();
  run<T>(write: () => Promise<T>): Promise<T> {
    if (!this.open) return Promise.reject(new Error('The local network was stopped'));
    const p = write();
    this.inFlight.add(p);
    void p.then(
      () => this.inFlight.delete(p),
      () => this.inFlight.delete(p),
    );
    return p;
  }
  async close(): Promise<void> {
    this.open = false;
    await Promise.allSettled([...this.inFlight]);
  }
  backend(b: KvBackend): KvBackend {
    return { ...b, commit: (puts, deletes) => this.run(() => b.commit(puts, deletes)) };
  }
  marks(m: LanHubMarks): LanHubMarks {
    return { get: (k) => m.get(k), set: (k, v) => this.run(() => m.set(k, v)) };
  }
}

/** The ledger's `sync_local`, as the hub's marks (facts that outlive the hub's file, §1). */
export function syncLocalMarks(db: LanContext['db']): LanHubMarks {
  const k = (key: string) => `lan.hub.${key}`;
  return {
    get: async (key) =>
      (
        await db
          .selectFrom('sync_local')
          .select('value')
          .where('key', '=', k(key))
          .executeTakeFirst()
      )?.value ?? null,
    set: async (key, value) => {
      if (value === null) {
        await db.deleteFrom('sync_local').where('key', '=', k(key)).execute();
        return;
      }
      await db
        .insertInto('sync_local')
        .values({ key: k(key), value })
        .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
        .execute();
    },
  };
}

export interface LanContext {
  db: ConstructorParameters<typeof SyncEngine>[0];
  bus: CommandBus;
  deviceId: string;
  licence: Licence;
  licenceJson: string;
  syncKey: Uint8Array;
  /** Key ids this device moved away from by a key handoff: a hub's code under one still counts. */
  retiredKids?: readonly string[];
  historyReset?: import('@dawa/licensing').PharmacyHistoryReset | undefined;
  /**
   * The pharmacy's cloud origin: the hub PC passes its tills' own pushes on to it when only the
   * PC has internet (ADR-027 §5). Not set: the hub passes nothing on.
   */
  cloudBaseUrl?: string;
  formerDevices: readonly LicenceDevice[];
  trustedKeys: readonly string[];
  allowTestLicence: boolean;
  /** Other devices' changes arrived (screens refresh; `change` says what they touched). */
  onRemoteChanges: (change?: RemoteOpsSummary | null) => void;
  /** The origin the QR link opens (the web app's, never the desktop shell's own). */
  appOrigin: string;
  /**
   * The cloud relay, when cloud sync runs here: the hub PC asks it about the notices tills
   * presented (provisional until the cloud confirms them, M5).
   */
  cloud?: () => Pick<LiveRelay, 'removalStatus'> | null;
  /**
   * Installs a newer licence revision the hub served, once verified (the cloud's "fetch the newer
   * revision" path, offline: ADR-027 §4). Sync then starts again with it.
   */
  installLicence?: (json: string) => Promise<void>;
  /** Tests: the desktop shell and the WebRTC connect. */
  shell?: DesktopHub | null;
  connect?: (r: LanHubRecord) => Promise<MessageChannelLike>;
  /** Tests: no timers, no publishing to the app's status line. */
  manual?: boolean;
  /** Tests: this device's secret key (default: the device key in this browser). */
  secretKeyHex?: () => string;
  now?: () => number;
}

const ROUND_EVERY_MS = 20_000;
const UPKEEP_EVERY_MS = 15_000;
const NUDGE_MS = 1_500;
/** The marks the app keeps next to the hub's (`sync_local`), not the hub's own. */
const ERASES_SEEN = 'app.erasesSeen';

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
  private transport: CloudSyncTransport | null = null;
  private hub: LanHub | null = null;
  private peers: PeerServer | null = null;
  private stopFns: Array<() => void | Promise<void>> = [];
  private stopped = false;
  /** The hub file's and marks' writes of this service: closed by `stop` (S-3). */
  private readonly writes = new WriteGate();
  private halting: Promise<void> | null = null;
  private halted = false;
  /** The start in progress: `stop` waits for it, so a restart never overlaps it (M-2). */
  private starting: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  private shell: DesktopHub | null;
  private kid = '';
  status: LanStatus;

  constructor(private readonly ctx: LanContext) {
    this.shell = ctx.shell !== undefined ? ctx.shell : desktopHub();
    this.status = { ...LAN_OFF, canHost: this.shell !== null };
  }

  private publish(next: Partial<LanStatus>): void {
    if (typeof next.problem === 'string') next = { ...next, problem: next.problem.slice(0, 300) };
    this.status = { ...this.status, ...next };
    // Only the running, current service speaks for the app (a stopped one's late round never does).
    if (!this.stopped && active === this) show(this.status);
  }

  private now(): number {
    return (this.ctx.now ?? Date.now)();
  }

  private secretKeyHex(): string {
    return (this.ctx.secretKeyHex ?? (() => getDeviceKeys().secretKeyHex))();
  }

  /** This device's global removal notices (from the cloud or verified before), as kept. */
  private async globalNotices(): Promise<unknown[]> {
    return savedRemovalNotices(this.ctx.db).catch(() => []);
  }

  /**
   * Runs `f` when the service stops; at once if it already has (a stop that landed while `start`
   * was awaiting never leaves a shell, timer or channel behind, M-2).
   */
  private onStop(f: () => void | Promise<void>): void {
    // Registered while a stop waits for this start: that stop runs (and awaits) it. Only after a
    // stop has finished does it run here (nothing registers then: the start has settled).
    if (this.halted) void Promise.resolve(f()).catch(() => undefined);
    else this.stopFns.push(f);
  }

  /** Starts once; a stop during it ends it at its next step. */
  start(): Promise<void> {
    // Never rejects: a start that fails says so under the LAN status (review NIT).
    this.starting ??= this.begin().catch(() => {
      this.publish({ problem: LAN_START_FAILED });
    });
    return this.starting;
  }

  private async begin(): Promise<void> {
    const { ctx } = this;
    if (this.stopped) return;
    this.publish({});
    this.kid = (await deriveSyncKeys(ctx.syncKey, ctx.licence.licenceId)).kid;
    if (this.stopped) return;
    let connection: LanConnection;
    let hubDeviceId: string;
    // The hub turned itself off earlier: why, until the owner turns it on again.
    const offReason = this.shell && !hubSwitchOn() ? hubOffReason() : null;
    if (offReason) this.publish({ problem: offReason });
    if (this.shell && hubSwitchOn()) {
      const started = await this.startHub().catch((e: unknown) => {
        this.publish({ problem: e instanceof Error ? e.message : String(e) });
        return null;
      });
      if (!started || this.stopped) return;
      connection = started;
      hubDeviceId = ctx.deviceId;
    } else {
      const adoption = await hubFor({
        licence: ctx.licence,
        kid: this.kid,
        ownDeviceId: ctx.deviceId,
        notices: (await this.globalNotices()) as RemovalNotice[],
        retiredKids: ctx.retiredKids ?? [],
      });
      if (this.stopped) return;
      if (adoption && 'refused' in adoption) this.publish({ problem: adoption.refused });
      if (!adoption || !('record' in adoption)) return;
      const record = adoption.record;
      const connect = ctx.connect ?? ((r: LanHubRecord) => connectHub(r));
      connection = lanFetch(
        () => connect(record),
        (ch) => channelFetch(ch, { onHead: () => this.nudge() }),
      );
      this.onStop(() => connection.close());
      hubDeviceId = record.hubDeviceId;
      this.publish({ mode: 'client', addrs: record.addrs });
    }
    const transport = await createLanTransport({
      historyState: {
        get: (key) => readTransportState(ctx.db, key),
        set: (key, value) => writeTransportState(ctx.db, key, value),
      },
      hubDeviceId,
      licenceId: ctx.licence.licenceId,
      kid: this.kid,
      connection,
    });
    if (this.stopped) return;
    await transport.init({
      // Global notices bound the LAN too (fixed: no page lifts them); nothing the hub serves is
      // saved as global (no `onNotices`, M5).
      savedNotices: await this.globalNotices(),
      syncKey: ctx.syncKey,
      licenceJson: ctx.licenceJson,
      licence: ctx.licence,
      deviceId: ctx.deviceId,
      signer: (purpose, bind) =>
        Promise.resolve(
          createDeviceProof({
            deviceId: ctx.deviceId,
            secretKeyHex: this.secretKeyHex(),
            licenceId: ctx.licence.licenceId,
            purpose,
            nowMs: Date.now(),
            bind,
          }),
        ),
      formerDevices: ctx.formerDevices,
      removedBounds: ctx.licence.removed ?? [],
      historyReset: ctx.historyReset,
      hasHistoryBound: (device, seq, hash) => hasRemovedHistoryBound(ctx.db, device, seq, hash),
      readHistoryErases: (opId) => readPatientScrubWitnesses(ctx.db, opId),
      readOwnOps: (afterSeq, limit) => readOwnOps(ctx.db, ctx.deviceId, afterSeq, limit),
      isScrubbed: (op) => op.type === 'patient.upserted' && isScrubPlaceholder(op.payload),
    });
    if (this.stopped) return;
    this.transport = transport;
    if (this.status.mode === 'client') {
      // This device's cloud pushes may go through the hub while it is in step with it (§5).
      const hubId = hubDeviceId;
      this.onStop(
        setHubRoute(() =>
          !this.stopped && this.status.connected ? { hubDeviceId: hubId, connection } : null,
        ),
      );
    }
    this.engine = new SyncEngine(ctx.db, ctx.bus, ctx.deviceId, lanOpRelay(transport), {
      // Keep the projection checkpoint on a new hub epoch; stop a round at 60 s (§3).
      ...LAN_ENGINE_OPTIONS,
      onProjectionsCommitted: ctx.onRemoteChanges,
    });
    if (ctx.manual) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void this.run();
    }, ROUND_EVERY_MS);
    this.onStop(() => clearInterval(timer));
    if (this.hub) {
      // The hub's upkeep (erasures purged, final notices, a removed PC turning off) runs on its own,
      // visible window or not, whatever the rounds do: the hub serves tills all the while (M-1).
      const upkeep = setInterval(() => void this.upkeep(), UPKEEP_EVERY_MS);
      this.onStop(() => clearInterval(upkeep));
    }
    void this.run();
  }

  /**
   * The hub PC's fetch for its tills' cloud pushes (ADR-027 §5): none once the service stops, and
   * those under way are cut off at the stop (they never outlive it, review S-3).
   */
  private proxyFetch(): (r: Request) => Promise<Response> {
    const stop = new AbortController();
    this.onStop(() => stop.abort());
    return (r) =>
      this.writes.run(() => {
        const both = new AbortController();
        const cut = () => both.abort();
        if (r.signal.aborted || stop.signal.aborted) both.abort();
        r.signal.addEventListener('abort', cut);
        stop.signal.addEventListener('abort', cut);
        return fetch(new Request(r, { signal: both.signal })).finally(() => {
          r.signal.removeEventListener('abort', cut);
          stop.signal.removeEventListener('abort', cut);
        });
      });
  }

  /** Starts the shell's hub and the relay behind it; returns this PC's own connection to it. */
  private async startHub(): Promise<LanConnection> {
    const { ctx } = this;
    const shell = this.shell as DesktopHub;
    // A removed hub PC does not serve (§2).
    if (await this.ownRemoval()) {
      setHubSwitch(false);
      throw new Error('This computer was removed from the pharmacy, so it cannot be the hub.');
    }
    // Windows Firewall lets phones reach the hub on any network (§2a): checked, and when our rule
    // is missing asked, BEFORE the port opens: the port never opens while the owner has not
    // answered (#134 MUST). That holds for another window's prompt too: its answer is waited for,
    // up to a minute (#134 review). With the rule there (or blocked), nothing is waited for.
    await this.ensureFirewall(false).catch(() => undefined);
    if (this.stopped) throw new Error('Stopped');
    const info = await shell.start({
      maxSessionsPerIp: tillsPerAddress(),
      // A new pharmacy or sync key gets a new hub identity (review N4).
      scope: `${ctx.licence.licenceId}|${this.kid}`,
    });
    this.network = info.network ?? null;
    // While the hub runs the page is never frozen (the shell keeps the PC awake, §2a).
    this.onStop(holdPageAwake());
    let polling = true;
    // Registered as soon as the shell's hub runs: a stop from here on stops it (M-2).
    this.onStop(async () => {
      polling = false;
      this.peers?.closeAll();
      await shell.stop();
    });
    if (this.stopped) throw new Error('Stopped');
    let own: { notifyHead(c: string): void } | null = null;
    const hub = new LanHub({
      store: bufferedHubStore(this.writes.backend(shell.store)),
      marks: this.writes.marks(syncLocalMarks(ctx.db)),
      licenceId: ctx.licence.licenceId,
      kid: this.kid,
      hubDeviceId: ctx.deviceId,
      trustedKeys: ctx.trustedKeys,
      allowTestLicence: ctx.allowTestLicence,
      onHead: (head) => {
        this.peers?.notifyHead(head);
        own?.notifyHead(head);
      },
      ...(ctx.cloudBaseUrl
        ? { proxy: { cloudBaseUrl: ctx.cloudBaseUrl, fetch: this.proxyFetch() } }
        : {}),
    });
    this.hub = hub;
    const handle = (r: Request, c: { challenge: string }) => hub.handle(r, c);
    this.onStop(() => countDrop.cancel());
    this.peers = servePeers(
      handle,
      () => hub.newChallenge(),
      shell,
      (n) => this.publish({ devices: n }),
      // Channels that never make an authenticated request are closed (no slot for the code alone).
      { fileDrop: countDrop, channelState: (c) => hub.channelState(c) },
    );
    // This PC syncs with its own relay through an in-memory channel.
    const [mine, hubSide] = channelPair();
    own = serveChannel(hubSide, handle, hub.newChallenge());
    // Its requests in flight fail at once when the service stops (S-3).
    this.onStop(() => {
      mine.close();
      hubSide.close();
    });
    await this.publishHub(info);
    if (this.stopped) throw new Error('Stopped');
    void (async () => {
      while (polling && !this.stopped) {
        try {
          const events = await shell.next(5_000);
          // Stopped meanwhile: these are not ours to handle (the shell gives a new hub its own
          // queue, so a later hub's events never reach this loop anyway).
          if (!polling || this.stopped) break;
          for (const e of events) this.peers?.onEvent(e);
          this.peers?.sweep();
        } catch {
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
    })();
    return lanFetch(
      () => Promise.resolve(mine),
      (ch) => channelFetch(ch),
    );
  }

  /** Whether this device's own key is removed (the licence, or a global notice). */
  private async ownRemoval(): Promise<boolean> {
    const { ctx } = this;
    const key = ctx.licence.devices.find((d) => d.deviceId === ctx.deviceId)?.pubKey;
    if (!key) return true;
    if ((ctx.licence.removed ?? []).some((r) => r.deviceId === ctx.deviceId && r.pubKey === key)) {
      return true;
    }
    return (await this.globalNotices()).some((n) => {
      const x = n as { deviceId?: unknown; pubKey?: unknown };
      return x.deviceId === ctx.deviceId && x.pubKey === key;
    });
  }

  private async publishHub(info: HubInfo): Promise<void> {
    const { ctx } = this;
    const link =
      info.addrs.length === 0
        ? null
        : lanLink(
            ctx.appOrigin,
            await signLanLink(
              {
                v: 1,
                licenceId: ctx.licence.licenceId,
                kid: this.kid,
                hubDeviceId: ctx.deviceId,
                addrs: info.addrs,
                ufrag: info.ufrag,
                pwd: info.pwd,
                fingerprint: info.fingerprint,
                t: this.now(),
              },
              this.secretKeyHex(),
            ),
          );
    this.publish({
      mode: 'hub',
      connected: true,
      devices: info.connected,
      addrs: info.addrs,
      link,
      problem:
        info.addrs.length === 0
          ? 'This computer is not on a Wi-Fi or local network. Connect it, then turn this on again.'
          : null,
    });
  }

  /** A local change, or the hub's "something new": a round soon. */
  nudge(): void {
    if (this.stopped || this.ctx.manual) return;
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.nudgeTimer = setTimeout(() => void this.run(), NUDGE_MS);
  }

  /** One round with the hub (one at a time). Never throws. */
  run(): Promise<void> {
    this.running ??= this.round().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async round(): Promise<void> {
    if (this.stopped || !this.engine) return;
    try {
      const report = await this.engine.syncOnce();
      if (this.stopped) return;
      if (report.blocked) {
        // Said under the LAN status only: the cloud's status and its blocks are untouched.
        this.publish(
          isHistoryProgress(report.blocked)
            ? { problem: null, historyProgress: report.blocked.message }
            : { connected: false, problem: report.blocked.message, historyProgress: null },
        );
        return;
      }
      const fork = await this.headsDisagree();
      this.publish({
        connected: !fork,
        lastSyncedAt: this.now(),
        problem: fork ? LAN_FORK : this.hub && (await this.hub.isStopped()) ? LAN_FULL : null,
        historyProgress: null,
      });
    } catch (err) {
      const f = lanRoundFailure(err);
      this.publish({
        connected: this.status.mode === 'hub',
        problem: f.problem,
        historyProgress: null,
      });
    } finally {
      await this.installServedLicence();
      // Whatever the round did (failed, blocked, threw): the hub's upkeep runs (M-1).
      if (this.hub && !this.stopped) await this.upkeep();
    }
  }

  private upkeeping: Promise<void> | null = null;

  /** The hub PC's upkeep, one at a time; never throws. */
  upkeep(): Promise<void> {
    // A stopped service never writes to the hub file again (M-2).
    if (this.stopped) return Promise.resolve();
    this.upkeeping ??= this.hubUpkeep()
      .catch(() => undefined)
      .finally(() => {
        this.upkeeping = null;
      });
    return this.upkeeping;
  }

  /** This device stops using the hub it scanned (it can scan one again). */
  forgetHub(): void {
    forgetStoredHub(this.ctx.licence.licenceId);
  }

  private installedLicence: string | null = null;

  /** A newer revision the hub served (with a page, or with an old-revision refusal): installed. */
  private async installServedLicence(): Promise<void> {
    const { ctx } = this;
    if (!this.transport || !ctx.installLicence) return;
    const pubKey = ctx.licence.devices.find((d) => d.deviceId === ctx.deviceId)?.pubKey;
    if (!pubKey) return;
    const newer = newerServedLicence(this.transport, {
      current: ctx.licence,
      device: { deviceId: ctx.deviceId, pubKey },
      trustedKeys: ctx.trustedKeys,
      allowTestLicence: ctx.allowTestLicence,
    });
    if (!newer || newer.json === this.installedLicence) return;
    this.installedLicence = newer.json;
    await ctx.installLicence(newer.json).catch(() => undefined);
  }

  /** The relay's heads against this ledger (§4 "connected"): a mismatch is a fork. */
  private async headsDisagree(): Promise<boolean> {
    const heads = this.hub ? await this.hub.heads() : await this.transport?.heads();
    if (!heads) return false;
    const found = await headsAgainstLedger(heads, async (deviceId, seq) => {
      const row = await this.ctx.db
        .selectFrom('ops')
        .select('hash')
        .where('device_id', '=', deviceId)
        .where('seq', '=', seq)
        .executeTakeFirst();
      return row?.hash ?? null;
    });
    return found.length > 0;
  }

  /**
   * The hub PC's part after each round: its global notices go to the hub as final (S20); the
   * notices tills presented are checked with the cloud, when it answers (M5); erasures its ledger
   * learned purge the hub (M2, M8); a removal of this PC turns the hub off (§2).
   */
  private async hubUpkeep(): Promise<void> {
    const hub = this.hub;
    if (!hub) return;
    for (const n of await this.globalNotices()) await hub.addFinalNotice(n).catch(() => false);
    const cloud = this.ctx.cloud?.();
    if (cloud?.removalStatus) {
      for (const n of await hub.provisionalNotices()) {
        const st = await cloud.removalStatus(n.deviceId).catch(() => null);
        if (!st) continue; // no answer: it stays provisional
        if (st.state === 'removed') {
          if (st.notice.sig === n.sig) await hub.confirmNotice(n, 'final');
          else {
            // The cloud removed it with another notice: that one stands.
            await hub.confirmNotice(n, 'denied');
            await hub.addFinalNotice(st.notice);
          }
        } else if (st.state === 'none') {
          await hub.confirmNotice(n, 'denied');
        }
        // "waiting" (asked): stays provisional.
      }
    }
    await this.learnErasures(hub);
    // A purge a stop or a crash cut short is finished, every upkeep (review M-3).
    await hub.heal();
    if (await this.ownRemoval()) {
      this.turnOffHub('This computer was removed from the pharmacy, so the local network is off.');
      return;
    }
    // The PC joined another network than the hub was turned on for (§2a): off, and said why.
    if (this.shell) {
      const net = await checkNetwork(this.shell, this.network);
      // What was not known at the start (no network, the gateway's hardware address) is kept once
      // known, and compared from then on (review S5).
      this.network = net.keep;
      if (net.moved) this.turnOffHub(LAN_MOVED);
    }
  }

  /** New `patient.erased` ops in this ledger: the ops they scrubbed, as ranges for the hub. */
  private async learnErasures(hub: LanHub): Promise<void> {
    const { db } = this.ctx;
    const marks = this.writes.marks(syncLocalMarks(db));
    const seen = new Set<string>(JSON.parse((await marks.get(ERASES_SEEN)) ?? '[]') as string[]);
    const erases = await db
      .selectFrom('ops')
      .select(['id', 'payload'])
      .where('type', '=', 'patient.erased')
      .execute();
    const fresh = erases.filter((e) => !seen.has(e.id));
    if (fresh.length === 0) return;
    const ids = fresh.flatMap((e) =>
      Object.keys(
        (JSON.parse(e.payload) as { scrubbedOps?: Record<string, string> }).scrubbedOps ?? {},
      ),
    );
    const rows =
      ids.length === 0
        ? []
        : await db.selectFrom('ops').select(['device_id', 'seq']).where('id', 'in', ids).execute();
    if (rows.length > 0) {
      await hub.learnErasure(rows.map((r) => [r.device_id, r.seq, r.seq] as const));
    }
    for (const e of fresh) seen.add(e.id);
    await marks.set(ERASES_SEEN, JSON.stringify([...seen]));
  }

  private turnOffHub(why: string): void {
    this.publish({ ...LAN_OFF, canHost: true, problem: why });
    turnHubOffBecause(why);
    // The stop resets the status: the reason is said again after it, while this service is still
    // the app's (until a restart replaces it).
    void this.stop().then(() => {
      this.status = { ...LAN_OFF, canHost: true, problem: why };
      if (active === this) show(this.status);
    });
  }

  /** The network the hub was started on (its default gateway), when the shell knows it. */
  private network: string | null = null;

  /**
   * Windows Firewall lets phones reach the hub on any network, Public included (ADR-027 §2a): when
   * our rule is missing, a short line says why and is on screen, then Windows asks once (User
   * Account Control). Declined: said, with "Try again"; not asked again by itself. A rule that
   * blocks this program is said as such (allowing ours would not help). One at a time, and "Try
   * again" waits a little after a "No" (review S8). `retry`: the owner pressed "Try again".
   */
  private ensureFirewall(retry: boolean): Promise<void> {
    this.firewallAsking ??= this.askFirewall(retry).finally(() => {
      this.firewallAsking = null;
    });
    return this.firewallAsking;
  }

  private firewallAsking: Promise<void> | null = null;

  private async askFirewall(retry: boolean): Promise<void> {
    const shell = this.shell;
    if (!shell?.firewallStatus || !shell.allowFirewall) return;
    const state = await shell.firewallStatus().catch(() => 'unknown' as const);
    if (state === 'blocked') {
      this.publish({ firewall: 'blocked' });
      return;
    }
    if (state !== 'missing') {
      if (state === 'allowed') setFirewallDeclined(false);
      this.publish({ firewall: null });
      return;
    }
    if (!retry && firewallDeclined()) {
      this.publish({ firewall: 'declined' });
      return;
    }
    const wait = FIREWALL_RETRY_WAIT_MS - (this.now() - lastFirewallNo);
    if (retry && wait > 0) {
      // Too soon after a "No": said, then "Try again" again (no prompt loop, review S8).
      this.publish({ firewall: 'wait' });
      setTimeout(() => {
        if (this.status.firewall === 'wait') this.publish({ firewall: 'declined' });
      }, wait);
      return;
    }
    this.publish({ firewall: 'asking' });
    // The line is on screen before Windows dims it with its prompt.
    await nextPaint();
    if (this.stopped) return;
    let answer: 'allowed' | 'declined' | 'asking' | 'failed';
    try {
      answer = await shell.allowFirewall();
    } catch {
      answer = 'failed';
    }
    // Windows' prompt from an earlier request is still open (another window of the app): the
    // owner answers that one; the line goes once the rule is there (or blocked), or after a minute.
    if (answer === 'asking') {
      await this.watchOtherPrompt(shell);
      return;
    }
    if (answer === 'declined') lastFirewallNo = this.now();
    setFirewallDeclined(answer === 'declined');
    if (answer !== 'allowed') {
      this.publish({ firewall: answer });
      return;
    }
    // Added: a rule that blocks the program would still win.
    const after = await shell.firewallStatus().catch(() => 'unknown' as const);
    this.publish({ firewall: after === 'blocked' ? 'blocked' : null });
  }

  /**
   * Another window's prompt is open: looked at again until it ends. One check at a time: the next
   * starts 2 s after the last one ended (never two at once), until a minute has passed.
   */
  private async watchOtherPrompt(shell: DesktopHub): Promise<void> {
    if (!shell.firewallStatus) return;
    const until = this.now() + FIREWALL_WATCH_FOR_MS;
    while (!this.stopped && this.now() < until) {
      await new Promise((r) => setTimeout(r, FIREWALL_WATCH_MS));
      const now = await shell.firewallStatus().catch(() => 'unknown' as const);
      if (now === 'allowed' || now === 'blocked') {
        this.publish({ firewall: now === 'blocked' ? 'blocked' : null });
        return;
      }
    }
    if (!this.stopped) this.publish({ firewall: 'declined' });
  }

  /** Resolves once the firewall check, and any prompt or watch of another's, have ended (tests). */
  firewallDone(): Promise<void> {
    return this.firewallAsking ?? Promise.resolve();
  }

  /** The owner's "Try again" after declining Windows' prompt, or after it failed. */
  async allowFirewall(): Promise<void> {
    // Only for a hub that runs: one that failed to start asks nothing (#134 review).
    if (this.stopped || this.status.mode !== 'hub') return;
    await this.ensureFirewall(true);
  }

  /** The owner starts a full local network afresh (§1: after the loop guard stopped it). */
  async startAfresh(): Promise<void> {
    await this.hub?.startAfresh();
    this.publish({ problem: null });
    await this.run();
  }

  /** The hub's notices still waiting for the cloud (tests, and the hub's own screen). */
  hubForTests(): LanHub | null {
    return this.hub;
  }

  /**
   * Stops; resolves once the shell's hub is stopped and nothing of this service can write any
   * more (a restart waits for it). Every call returns the same stop.
   */
  stop(): Promise<void> {
    this.halting ??= this.halt();
    return this.halting;
  }

  private async halt(): Promise<void> {
    this.stopped = true;
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.status = { ...LAN_OFF, canHost: this.shell !== null };
    // From now on the hub file and its marks take no write of this service; those under way finish.
    const shut = this.writes.close();
    // A start in progress settles first (it returns at its next step), so whatever it registered
    // is stopped here, and the next service starts only after (M-2).
    await (this.starting ?? Promise.resolve()).catch(() => undefined);
    // Channels closed (their requests in flight fail now), the shell's hub stopped.
    await Promise.all(
      this.stopFns.splice(0).map((f) => Promise.resolve(f()).catch(() => undefined)),
    );
    // A round or upkeep still running ends at its next request or write (both fail now); waited
    // for, but never longer than this (S-3).
    await Promise.race([
      Promise.all([this.running?.catch(() => undefined), this.upkeeping?.catch(() => undefined)]),
      new Promise((r) => setTimeout(r, STOP_WAIT_MS)),
    ]);
    await shut;
    // Nothing of this service acts on the hub file any more.
    this.hub = null;
    this.peers = null;
    this.halted = true;
  }
}

let active: LanSyncService | null = null;

export function getLanService(): LanSyncService | null {
  return active;
}

/** The previous service's stop: a new one starts only once the shell's hub has stopped (S-1). */
let stopping: Promise<void> = Promise.resolve();

export function startLanService(ctx: LanContext): LanSyncService {
  // Chained: every earlier service's stop (and its start in progress) ends before this one starts.
  if (active) stopping = Promise.all([stopping, active.stop()]).then(() => undefined);
  const svc = new LanSyncService(ctx);
  active = svc;
  void stopping.then(() => {
    if (active === svc) void svc.start();
  });
  return svc;
}

export function stopLanService(): void {
  if (active) stopping = Promise.all([stopping, active.stop()]).then(() => undefined);
  active = null;
  show(LAN_OFF);
}
