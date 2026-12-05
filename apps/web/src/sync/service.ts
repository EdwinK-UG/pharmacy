/**
 * Keeps this device in step with the pharmacy's other devices (ADR-025): runs `SyncEngine` rounds
 * when there is something to do, and publishes a status the header and the Devices screen show.
 *
 * When a round runs:
 *  - soon after start, and every 20 s while the page is visible and online;
 *  - when the browser comes back online, or the page becomes visible again;
 *  - shortly after this device writes (`nudge()`, debounced), so a sale reaches the phone quickly;
 *  - when the relay says another device sent something (`subscribe`, when the relay offers it).
 *
 * Nothing here decides what is applied: the engine and the core's verified ingest do. A failed round
 * (no internet, the relay down) only marks the status "offline" and is retried; selling never waits.
 */
import {
  checkpointJournalSize,
  checkpointPosition,
  takeCheckpoint,
  type CommandBus,
} from '@dawa/core';
import {
  SyncEngine,
  type HeadFinding,
  type OpRelay,
  type PairingStatus,
  type SyncBlock,
} from '@dawa/sync';
import { useSyncExternalStore } from 'react';
import { cartIsOpen, tillIsIdle, watchActivity } from './activity.js';
import type { RemovalNotice, RemovalReason } from '@dawa/licensing';
import { describeHeadFindings, heldBeyondRemoval } from './heads.js';
import { readRemovedMark, writeRemovedMark, type RemovedMark } from './remove-device.js';

export interface SyncStatus {
  /** `off`: sync is not set up on this device (`reason` says why, in plain words). */
  state: 'off' | 'idle' | 'syncing';
  reason?: string;
  /** Wall time (ms) of the last round that finished without a block. */
  lastSyncedAt: number | null;
  /** This device's changes the cloud does not have yet. */
  pending: number;
  /** The last round could not reach the cloud. */
  offline: boolean;
  /** Why sync stopped: an engine block, or the cloud refusing this device (`licence`). */
  block: SyncBlock | { reason: 'licence'; message: string } | null;
  /** Ops received in the round in progress (shown while a new device catches up). */
  received: number;
  /** The last error that made a round fail (for support; not shown as the main message). */
  detail?: string;
  /** Other devices' changes are stored and wait for the till to be free to be shown. */
  replayPending: boolean;
  /** Showing them now (the database is busy for a few seconds). */
  replaying: boolean;
  /** How far the replay in progress is: ops applied of ops to apply (null when none runs). */
  replayProgress: { done: number; total: number } | null;
  /** What the other tills' head beacons showed that is wrong (ADR-026); null when nothing. */
  headWarning: string | null;
  /** This ledger holds changes of a removed device beyond its signed bound (ADR-026). */
  removalWarning: string | null;
}

/** A relay plus the optional "something new" signal (WebSocket). */
export interface LiveRelay extends OpRelay {
  subscribe?(onNew: () => void): () => void;
  /** Registers a one-day pairing token for a device joining with the QR code (ADR-026). */
  createPairingToken?(): Promise<string>;
  /** Publishes this till's head beacon and compares the others' with the ledger (ADR-026). */
  checkHeads?(): Promise<HeadFinding[]>;
  /** What became of a pairing token this till registered (#88). */
  pairingStatus?(token: string): Promise<PairingStatus>;
  /** Sends the owner's signed removal of a device, or this device's retirement (ADR-026). */
  removeDevice?(
    target: { deviceId: string; pubKey: string },
    reason: RemovalReason,
  ): Promise<RemovalNotice>;
  /** The owners' removal notices this till has verified. */
  removalNotices?(): RemovalNotice[];
  /** Asks a broken or replaced device to send everything, then retire (ADR-026). */
  askToSend?(target: {
    deviceId: string;
    pubKey: string;
  }): Promise<{ state: 'waiting'; until: number } | { state: 'removed'; notice: RemovalNotice }>;
  /** Where the removal of a device stands at the cloud. */
  removalStatus?(
    deviceId: string,
  ): Promise<
    | { state: 'waiting'; until: number }
    | { state: 'removed'; notice: RemovalNotice }
    | { state: 'none' }
  >;
  /** The owner asked THIS device (on the last round) to send everything and retire. */
  removalRequested?(): boolean;
}

const OFF: SyncStatus = {
  state: 'off',
  reason: 'Not set up on this device',
  lastSyncedAt: null,
  pending: 0,
  offline: false,
  block: null,
  received: 0,
  replayPending: false,
  replaying: false,
  replayProgress: null,
  headWarning: null,
  removalWarning: null,
};

const INTERVAL_MS = 20_000;
/** A deferred replay older than this runs at the next moment with no open cart. */
export const STALE_REPLAY_MS = 15 * 60_000;
/** The checkpoint moves at an idle moment once its journal holds this many rows (bounds a rollback). */
export const CHECKPOINT_JOURNAL_MAX_ROWS = 20_000;
const NUDGE_MS = 1_500;

let status: SyncStatus = OFF;
const listeners = new Set<() => void>();
const changeListeners = new Set<() => void>();

function publish(next: Partial<SyncStatus>): void {
  status = { ...status, ...next };
  for (const l of listeners) l();
}

export function getSyncStatus(): SyncStatus {
  return status;
}

export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getSyncStatus,
    getSyncStatus,
  );
}

/** Called after a round brought other devices' changes in (screens refresh stock and catalogue). */
export function onRemoteChanges(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/** Device ids that must never sync: the fixed fallback used when the browser keeps no data. */
export function unsyncableDeviceId(deviceId: string): string | null {
  if (deviceId === 'dev-web-local') {
    return 'This browser does not let the app keep data, so this device cannot sync. Use a normal (not private) window, or the installed app.';
  }
  return null;
}

export interface SyncServiceDeps {
  db: ConstructorParameters<typeof SyncEngine>[0];
  bus: CommandBus;
  deviceId: string;
  relay: LiveRelay;
  now?: () => number;
  /** For tests: no timers or window listeners. */
  manual?: boolean;
  /** When a deferred replay may run (default: the till is idle, `activity.ts`). */
  isIdle?: () => boolean;
  /**
   * The cloud refused this device's licence as an older revision than one it has seen (the vendor
   * re-issued it, e.g. to add a phone). Fetch and install the newest; true when it did.
   */
  onOldLicence?: () => Promise<boolean>;
  /** The licence id, for the mark a removed device keeps (ADR-026). */
  licenceId?: string;
  /** The licence sync runs under: its removal bounds are checked against this ledger at start. */
  licence?: {
    devices: ReadonlyArray<{ deviceId: string; pubKey?: string }>;
    removed?: ReadonlyArray<{ deviceId: string; lastSeq: number; lastHash: string }>;
  };
}

/** A batch the cloud transport could not open or verify (`SyncBatchError`), by shape. */
function batchError(err: unknown): { code: string } | null {
  const e = err as { name?: string; reason?: { code?: unknown } };
  return e?.name === 'SyncBatchError' ? { code: String(e.reason?.code ?? 'unknown') } : null;
}

/** An HTTP refusal from the relay (`SyncHttpError` of the cloud transport), told apart by shape. */
function httpRefusal(err: unknown): { status: number; code: string; message: string } | null {
  const e = err as { name?: string; status?: unknown; code?: unknown; message?: unknown };
  return e?.name === 'SyncHttpError' && typeof e.status === 'number'
    ? { status: e.status, code: String(e.code), message: String(e.message) }
    : null;
}

/** How often a till publishes and compares head beacons (ADR-026). */
export const HEADS_EVERY_MS = 10 * 60_000;

/** Shown on a device the owner removed (or retired) in the app (ADR-026). */
export const OWNER_REMOVED_MESSAGE =
  'This device was removed from the pharmacy, so it can no longer sync. Any sales made here and never sent are lost.';

/** Shown on a device the vendor removed from the licence (ADR-025 §7, licence cut-off). */
export const REMOVED_DEVICE_MESSAGE =
  "This device is no longer on the pharmacy's licence, so it cannot sync. Changes made here and not yet sent stay on this device. To use it again, add it from another device with Add a phone or another computer, or ask DawaTill.";

export class SyncService {
  readonly engine: SyncEngine;
  private timer: ReturnType<typeof setInterval> | null = null;
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  private stopFns: Array<() => void> = [];
  private stopped = false;
  private headsCheckedAt: number | null = null;

  constructor(private readonly deps: SyncServiceDeps) {
    this.engine = new SyncEngine(deps.db, deps.bus, deps.deviceId, deps.relay, {
      ...(deps.now ? { now: deps.now } : {}),
      onProgress: ({ pulled }) => publish({ received: pulled }),
    });
  }

  start(): void {
    publish({ ...OFF, state: 'idle', reason: undefined });
    void this.refreshPending();
    void this.checkHeldBeyondRemoval();
    if (this.deps.manual) return;
    watchActivity();
    this.timer = setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine) void this.run();
    }, INTERVAL_MS);
    // A due replay is checked often: it waits for the till to be free, not for the next round.
    const replayTimer = setInterval(() => {
      // A failure here (a busy database, a closed tab) is retried 5 s later: never unhandled.
      void this.replayIfIdle()
        .then((ran) => (ran ? undefined : this.checkpointIfIdle()))
        .catch(() => undefined);
    }, 5_000);
    this.stopFns.push(() => clearInterval(replayTimer));
    const onOnline = () => void this.run();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void this.run();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    this.stopFns.push(() => window.removeEventListener('online', onOnline));
    this.stopFns.push(() => document.removeEventListener('visibilitychange', onVisible));
    if (this.deps.relay.subscribe) this.stopFns.push(this.deps.relay.subscribe(() => this.nudge()));
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    for (const f of this.stopFns.splice(0)) f();
    publish(OFF);
  }

  /** Something changed here or there: sync soon (several calls in a burst make one round). */
  nudge(): void {
    if (this.stopped || this.deps.manual) return;
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.nudgeTimer = setTimeout(() => void this.run(), NUDGE_MS);
  }

  /** One round now. Resolves when it is done; never throws. */
  async run(): Promise<void> {
    if (this.stopped) return;
    publish({ state: 'syncing', received: 0 });
    try {
      const report = await this.engine.syncOnce();
      // One update, so nobody sees "synced" before "changes still to show" (a joining device would
      // otherwise finish its join with nothing shown yet). The mark is durable: an earlier round or
      // a restart may have set it.
      const replayPending = await this.deps.bus.replayDue().catch(() => report.replayDue);
      publish({
        state: 'idle',
        offline: false,
        block: report.blocked,
        received: report.pulled,
        replayPending,
        ...(report.blocked ? {} : { lastSyncedAt: (this.deps.now ?? Date.now)() }),
      });
      if (report.inserted > 0 && !replayPending) for (const l of changeListeners) l();
      if (!report.blocked && this.deps.relay.removalRequested?.()) {
        await this.answerRemoval();
        return;
      }
      if (!report.blocked) await this.checkHeadsIfDue();
    } catch (err) {
      const batch = batchError(err);
      if (batch) {
        // A batch from a device this licence does not list yet: a newer revision lists it.
        if (batch.code === 'unknown_device' && (await this.tryNewerLicence())) return;
        publish({
          state: 'idle',
          offline: false,
          block: {
            reason: 'licence',
            message:
              batch.code === 'unknown_device'
                ? 'Changes came from a device this licence does not list yet. Install the newest licence (Licence page) or ask DawaTill.'
                : batch.code === 'beyond_removal'
                  ? "The cloud sent changes from a device after it was removed from the licence. They were refused. Change the pharmacy's sync key and contact support."
                  : `Changes from another device could not be opened (${batch.code}). Check that every device was added with this pharmacy's QR code.`,
          },
        });
        await this.refreshPending();
        return;
      }
      const refusal = httpRefusal(err);
      if (refusal?.code === 'device_removed') {
        // The owner removed this device in the app, or it retired itself (ADR-026): for good.
        // The app shows the "removed" screen in place of the till (no more sales to lose).
        this.markRemoved('removed');
        publish({
          state: 'idle',
          offline: false,
          block: { reason: 'licence', message: OWNER_REMOVED_MESSAGE },
        });
      } else if (refusal?.status === 423) {
        // The vendor is removing (or re-signing) this device's place on the licence (ADR-026):
        // its requests wait; the next rounds try again by themselves.
        publish({
          state: 'idle',
          offline: false,
          block: {
            reason: 'licence',
            message:
              'Sync is paused: DawaTill is updating the licence for this device. It starts again by itself; if it has not within an hour, contact DawaTill.',
          },
        });
      } else if (
        refusal &&
        (refusal.status === 401 || refusal.status === 402 || refusal.status === 403)
      ) {
        // The newer revision lists this device too: install it, and the provider restarts sync.
        const oldCopy = /old copy of the licence/i.test(refusal.message);
        if (oldCopy && (await this.tryNewerLicence())) return;
        publish({
          state: 'idle',
          offline: false,
          block: {
            reason: 'licence',
            // No newer revision lists this device: it was removed from the licence (a lost or
            // replaced till). Its changes not yet sent stay on it; nothing is deleted.
            message: oldCopy
              ? REMOVED_DEVICE_MESSAGE
              : `The cloud refused this device: ${refusal.message}`,
          },
        });
      } else {
        publish({
          state: 'idle',
          offline: true,
          detail: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        });
      }
    }
    await this.refreshPending();
  }

  /**
   * Changes of a removed device this ledger took before the revision that bounds it: flagged, never
   * changed (the ledger is append-only and hash-chained). Other tills refuse them, so totals can
   * differ: the owner is told to contact support (ADR-026).
   */
  async checkHeldBeyondRemoval(): Promise<void> {
    const licence = this.deps.licence;
    if (!licence?.removed?.length) return;
    try {
      const held = await heldBeyondRemoval(this.deps.db as never, licence);
      if (held.length === 0) return;
      const n = held.reduce((sum, h) => sum + h.count, 0);
      publish({
        removalWarning: `This device holds ${String(n)} change${n === 1 ? '' : 's'} from ${held.map((h) => h.deviceId).join(', ')} made after ${held.length === 1 ? 'it was' : 'they were'} removed from the licence. Other devices refuse them, so totals may differ. Contact support.`,
      });
    } catch {
      // Checked again at the next start.
    }
  }

  /**
   * After a clean round, at most every `HEADS_EVERY_MS`: publish this till's head beacon and compare
   * the other tills' with the ledger (ADR-026). What it finds is shown, never blocks selling; a
   * failure (offline, an old relay) is left for the next time.
   */
  private async checkHeadsIfDue(): Promise<void> {
    const check = this.deps.relay.checkHeads;
    if (!check) return;
    const now = (this.deps.now ?? Date.now)();
    if (this.headsCheckedAt !== null && now - this.headsCheckedAt < HEADS_EVERY_MS) return;
    this.headsCheckedAt = now;
    try {
      const findings = await check.call(this.deps.relay);
      publish({ headWarning: describeHeadFindings(findings) });
    } catch {
      // Not now: the next due check tries again.
    }
  }

  /**
   * Runs the deferred replay if one is due and the till is free (ADR-025 §Consequences): one per
   * round at most, never while a cart is open. Returns true when it replayed. `asked` is a person
   * pressing Sync now: they are waiting for it, so only an open cart holds the replay back.
   */
  async replayIfIdle(asked = false): Promise<boolean> {
    if (this.stopped) return false;
    const due = await this.deps.bus.replayDue().catch(() => false);
    publish({ replayPending: due });
    if (!due) return false;
    // A till that is never idle for 30 s still catches up: once a replay has waited a quarter of
    // an hour, the next moment with no open cart is enough (ADR-025 §6).
    const stale = !asked && (await this.replayWaitedMs()) >= STALE_REPLAY_MS;
    // Asked for (Sync now, a shift close) or stale: only an open cart on either desk holds it back,
    // whatever `isIdle` (the 30 s quiet test) says.
    const idle = asked || stale ? () => !cartIsOpen() : (this.deps.isIdle ?? tillIsIdle);
    if (!idle()) return false;
    publish({ replaying: true, replayProgress: null });
    let ran = false;
    try {
      ran = await this.deps.bus.replayIfDue((done, total) =>
        publish({ replayProgress: { done, total } }),
      );
      if (ran) for (const l of changeListeners) l();
      return ran;
    } finally {
      // Still pending if it did not run (another caller ran it meanwhile, or it failed).
      const pending = ran ? false : await this.deps.bus.replayDue().catch(() => due);
      publish({ replaying: false, replayPending: pending, replayProgress: null });
    }
  }

  /**
   * Sets the projection checkpoint (ADR-025 §7) at an idle moment when there is none, at a shift
   * close (`asked`), or when its journal has grown large. It is milliseconds to set, but a late op
   * sorting before it then needs a full replay, so it is not moved more often than that: a phone
   * offline earlier in the day replays only the day. Returns true when it set one.
   */
  async checkpointIfIdle(asked = false): Promise<boolean> {
    if (this.stopped) return false;
    const idle = this.deps.isIdle ?? (asked ? () => !cartIsOpen() : tillIsIdle);
    if (!idle()) return false;
    if (!asked && (await checkpointPosition(this.deps.db))) {
      if ((await checkpointJournalSize(this.deps.db)) < CHECKPOINT_JOURNAL_MAX_ROWS) return false;
    }
    return takeCheckpoint(this.deps.db);
  }

  /** How long the deferred replay has been due (0 when none is). */
  private async replayWaitedMs(): Promise<number> {
    const row = await this.deps.db
      .selectFrom('sync_local')
      .select('value')
      .where('key', '=', 'replay_due')
      .executeTakeFirst();
    const since = row ? Date.parse(row.value) : NaN;
    return Number.isFinite(since) ? Math.max(0, (this.deps.now ?? Date.now)() - since) : 0;
  }

  /** Keeps the "removed" mark on this device (a retirement stays a retirement). */
  private markRemoved(how: RemovedMark['how']): void {
    const licenceId = this.deps.licenceId;
    if (!licenceId || readRemovedMark(licenceId, this.deps.deviceId)) return;
    writeRemovedMark({
      licenceId,
      deviceId: this.deps.deviceId,
      how,
      at: new Date((this.deps.now ?? Date.now)()).toISOString(),
    });
  }

  /**
   * The owner removes another device (ADR-026): the signed notice goes to the cloud, which blocks
   * that device at once. Returns the notice the cloud holds. Throws when the cloud refuses it.
   */
  async removeDevice(
    target: { deviceId: string; pubKey: string },
    reason: Exclude<RemovalReason, 'retired'>,
  ): Promise<RemovalNotice> {
    if (this.stopped || !this.deps.relay.removeDevice) {
      throw new Error('Sync is not running on this device, so it cannot remove another one.');
    }
    if (target.deviceId === this.deps.deviceId) {
      throw new Error('Use Retire this device to remove the device you are on.');
    }
    const notice = await this.deps.relay.removeDevice(target, reason);
    this.nudge();
    return notice;
  }

  /**
   * Retire this device (ADR-026): everything it holds is sent first, then the notice bounds it at
   * its own last change, so nothing is lost. Refused while changes are still waiting (offline).
   * Afterwards this device can no longer sync; the app shows the "removed" screen.
   */
  async retire(pubKey: string): Promise<RemovalNotice> {
    if (this.stopped || !this.deps.relay.removeDevice) {
      throw new Error('Sync is not running on this device.');
    }
    await this.run();
    const waiting = await this.engine.pendingCount();
    if (waiting > 0 || status.offline) {
      throw new Error(
        `${String(waiting)} change${waiting === 1 ? ' is' : 's are'} not sent yet. Connect to the internet, press Sync now, then try again.`,
      );
    }
    const notice = await this.deps.relay.removeDevice(
      { deviceId: this.deps.deviceId, pubKey },
      'retired',
    );
    this.markRemoved('retired');
    return notice;
  }

  private answering = false;

  /**
   * The owner asked this device to send everything before it is removed (broken or replaced,
   * ADR-026). The round that saw it has just pushed; once nothing waits, this device retires
   * itself at its own last change, so every sale it made reaches the others. While changes still
   * wait (the push failed), the next round tries again; the owner's device blocks it at its head
   * if the time runs out.
   */
  private async answerRemoval(): Promise<void> {
    if (this.answering || this.stopped || !this.deps.relay.removeDevice) return;
    const pubKey = this.deps.licence?.devices.find(
      (d) => d.deviceId === this.deps.deviceId,
    )?.pubKey;
    if (!pubKey) return;
    this.answering = true;
    try {
      if ((await this.engine.pendingCount()) > 0) return;
      await this.deps.relay.removeDevice({ deviceId: this.deps.deviceId, pubKey }, 'retired');
      this.markRemoved('removed_synced');
      publish({
        state: 'idle',
        block: {
          reason: 'licence',
          message:
            'The pharmacy owner removed this device. It sent all its sales first, so nothing was lost.',
        },
      });
    } catch {
      // Not now (offline, or already removed): the next round, or the owner's device, settles it.
    } finally {
      this.answering = false;
    }
  }

  /** Asks a device added after this one to send everything, then retire (ADR-026). */
  async askToSend(target: {
    deviceId: string;
    pubKey: string;
  }): Promise<{ state: 'waiting'; until: number } | { state: 'removed'; notice: RemovalNotice }> {
    if (this.stopped || !this.deps.relay.askToSend) {
      throw new Error('Sync is not running on this device, so it cannot remove another one.');
    }
    return this.deps.relay.askToSend(target);
  }

  /** Where the removal of a device stands at the cloud. */
  async removalStatus(
    deviceId: string,
  ): Promise<
    | { state: 'waiting'; until: number }
    | { state: 'removed'; notice: RemovalNotice }
    | { state: 'none' }
  > {
    if (this.stopped || !this.deps.relay.removalStatus) return { state: 'none' };
    return this.deps.relay.removalStatus(deviceId);
  }

  /** The owners' removal notices this till holds (verified), for the Devices screen. */
  removalNotices(): RemovalNotice[] {
    return this.stopped ? [] : (this.deps.relay.removalNotices?.() ?? []);
  }

  /** What became of a pairing token this till showed (#88), or null without a relay. */
  async pairingStatus(token: string): Promise<PairingStatus | null> {
    if (this.stopped || !this.deps.relay.pairingStatus) return null;
    return this.deps.relay.pairingStatus(token);
  }

  /** A pairing token for the "Add a device" QR code, or null when the relay cannot make one. */
  async createPairingToken(): Promise<string | null> {
    if (this.stopped || !this.deps.relay.createPairingToken) return null;
    return this.deps.relay.createPairingToken();
  }

  /** Sync now: a round, then the deferred replay at once unless a cart is open. */
  async runNow(): Promise<void> {
    await this.run();
    await this.replayIfIdle(true);
  }

  private triedNewerLicence = false;

  /**
   * Installs the newest licence revision from the cloud, once per service (the provider starts a
   * new service when the licence changes). True when it installed one: this service is then about
   * to be replaced, so the status is left to the new one.
   */
  private async tryNewerLicence(): Promise<boolean> {
    if (this.triedNewerLicence || !this.deps.onOldLicence) return false;
    this.triedNewerLicence = true;
    const ok = await this.deps.onOldLicence().catch(() => false);
    if (ok) publish({ state: 'idle' });
    return ok;
  }

  private async refreshPending(): Promise<void> {
    try {
      publish({ pending: await this.engine.pendingCount() });
    } catch {
      // The database is busy or closing: the next round updates it.
    }
  }
}

let active: SyncService | null = null;

/** The running service, if sync is set up on this device. */
export function getSyncService(): SyncService | null {
  return active;
}

export function startSyncService(deps: SyncServiceDeps): SyncService {
  active?.stop();
  const refusal = unsyncableDeviceId(deps.deviceId);
  if (refusal) {
    publish({ ...OFF, reason: refusal });
    throw new Error(refusal);
  }
  active = new SyncService(deps);
  active.start();
  return active;
}

export function stopSyncService(): void {
  active?.stop();
  active = null;
}

/** Plain words for the header chip: "Synced 10 s ago", "Offline, 12 changes waiting", ... */
export function describeSyncStatus(
  s: SyncStatus,
  nowMs: number,
): { tone: 'ok' | 'low' | 'bad' | 'off'; label: string } {
  if (s.state === 'off') return { tone: 'off', label: `Sync off: ${s.reason ?? 'not set up'}` };
  if (s.block) return { tone: 'bad', label: `Sync stopped: ${s.block.message}` };
  if (s.headWarning) return { tone: 'bad', label: `Sync warning: ${s.headWarning}` };
  if (s.removalWarning) return { tone: 'bad', label: `Sync warning: ${s.removalWarning}` };
  const waiting =
    s.pending === 1
      ? '1 change waiting'
      : s.pending > 1
        ? `${String(s.pending)} changes waiting`
        : '';
  if (s.offline) return { tone: 'low', label: waiting ? `Offline, ${waiting}` : 'Offline' };
  if (s.replaying) return { tone: 'ok', label: 'Updating from other devices…' };
  if (s.state === 'syncing') return { tone: 'ok', label: 'Syncing…' };
  if (s.replayPending) {
    return { tone: 'low', label: 'Changes from other devices show when the till is free' };
  }
  if (s.lastSyncedAt === null) return { tone: 'low', label: waiting || 'Not synced yet' };
  return {
    tone: waiting ? 'low' : 'ok',
    label: `Synced ${ago(nowMs - s.lastSyncedAt)}${waiting ? `, ${waiting}` : ''}`,
  };
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${String(s)} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${String(m)} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${String(h)} h ago`;
  return `${String(Math.round(h / 24))} days ago`;
}
