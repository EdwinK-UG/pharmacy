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
import { isAndroidShell } from '../android-shell.js';
import { perfMark } from '../perf-marks.js';
import {
  checkpointJournalSize,
  checkpointPosition,
  takeCheckpoint,
  type CommandBus,
} from '@dawa/core';
import {
  POLL_QUIET_AFTER_MS,
  POLL_QUIET_MS,
  SyncEngine,
  erasureCompacted,
  erasureCompactionDue,
  erasureCompactionFailed,
  erasureCompactionStarted,
  type HeadFinding,
  type OpRelay,
  type PairingStatus,
  type RemoteOpsSummary,
  type PendingWipeInfo,
  type RemovalRequestInfo,
  type SyncBlock,
} from '@dawa/sync';
import { useSyncExternalStore } from 'react';
import { cartIsOpen, isJoining, quietForMs, tillIsIdle, watchActivity } from './activity.js';
import {
  REMOVAL_ASK_SKEW_MS,
  verifyRemovalAsk,
  verifyRemovalNotice,
  type Licence,
  type RemovalNotice,
  type DeviceRemovalReason,
  type RemovalReason,
} from '@dawa/licensing';
import { describeHeadFindings, heldBeyondRemoval } from './heads.js';
import { historyFindingMessage, isHistoryProgress } from './history-status.js';
import { pendingJoin } from './sync-key.js';
import { hubRoute, type HubRoute } from './lan/hub-route.js';
import {
  REMOVAL_GRACE_MS,
  dropRemovalAsk,
  keepRemovalAsk,
  ledgerHeadOf,
  pendingRemovalAsks,
  readRemovedMark,
  savedRemovalNotices,
  writeRemovedMark,
  type ChainHead,
  type PendingRemovalAsk,
  type RemovedMark,
  canChangeSyncKey,
  readKeyChange,
  writeKeyChange,
  type KeyChangeState,
} from './remove-device.js';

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
  /**
   * Of the changes waiting, how many went to the cloud through the pharmacy's hub PC (ADR-027
   * §5): provisional until this device reaches the cloud itself, so still counted as waiting.
   */
  sentThroughPc: number;
  /** An engine finding, or the cloud refusing this device (`licence`). */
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
  /**
   * This device's clock looks wrong: the cloud sent removals dated more than a day ahead of it,
   * which it does not take (#128 review N13). Set its date and time.
   */
  clockWarning: string | null;
  /** A key change owed after a removal failed too often: the owner changes it by hand (N17). */
  keyChangeWarning: string | null;
  /** Pending requests by a newer device to remove an older one (24-hour wait, ADR-026). */
  removalRequests: readonly RemovalRequestInfo[];
  /** A wipe of the cloud copy that waits (24 hours, any till may cancel), as of the last round. */
  pendingWipe: PendingWipeInfo | null;
  /** Why this device could not finish a removal it asked for, by device (shown on its row). */
  removalProblems: Record<string, string>;
}

/** A relay plus the optional "something new" signal (WebSocket). */
export interface LiveRelay extends OpRelay {
  subscribe?(onNew: () => void): () => void;
  /** Registers a one-day pairing token for a device joining with the QR code (ADR-026). */
  createPairingToken?(): Promise<string>;
  /** Publishes this till's head beacon and compares the others' with the ledger (ADR-026). */
  checkHeads?(): Promise<HeadFinding[]>;
  /**
   * The tills' signed head beacons as the relay holds them: which device holds which devices' ops.
   * A till publishes one only after a round that was not blocked (the Devices list, join state).
   */
  readBeacons?(): Promise<Array<{ deviceId: string; at: number; holds: string[] }>>;
  /** What became of a pairing token this till registered (#88). */
  pairingStatus?(token: string): Promise<PairingStatus>;
  /** Sends the owner's signed removal of a device, or this device's retirement (ADR-026). */
  removeDevice?(
    target: { deviceId: string; pubKey: string },
    reason: RemovalReason,
    /** `own`: retiring, this device's own head; `localView`: what this ledger holds of it. */
    heads?: { own?: ChainHead; localView?: ChainHead | null },
    /** A newer device after its 24-hour request: the relay's stamp, the end, the signed request. */
    wait?: { waitFrom: string; until: number; request?: unknown },
  ): Promise<RemovalNotice>;
  /** The owners' removal notices this till has verified. */
  removalNotices?(): RemovalNotice[];
  /** Asks a broken or replaced device to send everything, then retire (ADR-026). */
  askToSend?(
    target: { deviceId: string; pubKey: string },
    reason: 'broken' | 'replaced',
    until: number,
    /** A newer device after its 24-hour request: the relay's stamp of it. */
    waitFrom?: string,
    /** ...and its signed request (the ask carries it, removal-notice hardening). */
    request?: unknown,
  ): Promise<{ state: 'waiting'; until: number } | { state: 'removed'; notice: RemovalNotice }>;
  /** Where the removal of a device stands at the cloud. */
  removalStatus?(
    deviceId: string,
  ): Promise<
    | { state: 'waiting'; until: number }
    | { state: 'removed'; notice: RemovalNotice }
    | { state: 'none' }
  >;
  /**
   * The ask to THIS device (on the last round) to send everything and retire, as the relay served
   * it: unverified. Checked with `verifyRemovalAsk` before anything is done.
   */
  removalRequested?(): unknown;
  /** Follows the cloud's key handoffs to this device's new sync key (ADR-026, part c). */
  followRekey?(): Promise<number>;
  /**
   * The removals (`deviceId|pubKey`) the handoff of the current sync key carried, or null when the
   * key did not come by a handoff this device saw (#131 review M1).
   */
  keyRemovals?(): Promise<string[] | null>;
  /** The current sync key id. */
  keyId?(): string;
  /** How many removal notices the cloud sent dated more than a day ahead of this device. */
  noticesDatedAhead?(): number;
  /** Changes the pharmacy's sync key and hands it to the other remaining devices. */
  rekey?(): Promise<void>;
  /**
   * Compacts the relay with the ledger's scrub, purging the originals of erased patient data
   * (R2-M2, ADR-026). Run by `compactIfDue`.
   */
  compactErased?(): Promise<void>;
  /** A newer device asks to remove an older one: removed after 24 hours unless cancelled. */
  requestRemoval?(
    target: { deviceId: string; pubKey: string },
    reason: DeviceRemovalReason,
  ): Promise<
    ({ state: 'requested' } & RemovalRequestInfo) | { state: 'removed'; notice: RemovalNotice }
  >;
  cancelRemovalRequest?(deviceId: string): Promise<'cancelled' | 'removed' | 'none'>;
  /** Pending requests to remove an older device, as of the last round. */
  removalRequests?(): readonly RemovalRequestInfo[];
  /** A wipe of the cloud copy that waits, as of the last round. */
  pendingWipe?(): PendingWipeInfo | null;
  cancelWipe?(): Promise<'cancelled' | 'none'>;
  /**
   * This relay reached through the pharmacy's hub PC (ADR-027 §5): only this device's own pushes,
   * whose answers are provisional (`SyncEngine.pushThrough`).
   */
  throughHub?(route: HubRoute): Promise<Pick<OpRelay, 'relayId' | 'push'>>;
}

const OFF: SyncStatus = {
  state: 'off',
  reason: 'Not set up on this device',
  lastSyncedAt: null,
  pending: 0,
  offline: false,
  sentThroughPc: 0,
  block: null,
  received: 0,
  replayPending: false,
  replaying: false,
  replayProgress: null,
  headWarning: null,
  removalWarning: null,
  clockWarning: null,
  keyChangeWarning: null,
  removalRequests: [],
  pendingWipe: null,
  removalProblems: {},
};

const INTERVAL_MS = 20_000;
/** A deferred replay older than this runs at the next moment with no open cart. */
export const STALE_REPLAY_MS = 15 * 60_000;
/** The checkpoint moves at an idle moment once its journal holds this many rows (bounds a rollback). */
export const CHECKPOINT_JOURNAL_MAX_ROWS = 20_000;
const NUDGE_MS = 1_500;

let status: SyncStatus = OFF;
const listeners = new Set<() => void>();
const changeListeners = new Set<(change: RemoteOpsSummary | null) => void>();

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

/**
 * Called after other devices' changes commit to the local projections. `change` says what a pulled
 * page touched (op types, products, batches); null when unknown (a replay rebuilt everything).
 */
export function onRemoteChanges(listener: (change: RemoteOpsSummary | null) => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/** Refresh listeners once the cloud or LAN pull (or a deferred replay) applies changes locally. */
export function notifyRemoteChanges(change: RemoteOpsSummary | null = null): void {
  for (const l of changeListeners) l(change ?? null);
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
  /** How long nobody has used this device (default: `activity.ts`), R2-P7. */
  quietMs?: () => number;
  /**
   * The cloud refused this device's licence as an older revision than one it has seen (the vendor
   * re-issued it, e.g. to add a phone). Fetch and install the newest; true when it did.
   */
  onOldLicence?: () => Promise<boolean>;
  /** The licence id, for the mark a removed device keeps (ADR-026). */
  licenceId?: string;
  /**
   * The signed licence (its devices and keys): removal notices and asks are verified against it.
   * Without it this device never locks or retires on the relay's word.
   */
  signed?: Pick<Licence, 'licenceId' | 'devices'>;
  /** The licence sync runs under: its removal bounds are checked against this ledger at start. */
  licence?: {
    devices: ReadonlyArray<{ deviceId: string; pubKey?: string }>;
    removed?: ReadonlyArray<{ deviceId: string; lastSeq: number; lastHash: string }>;
  };
}

/**
 * A refusal that will not change by trying again (the device is not on the licence any more, the
 * relay holds less than this ledger, the last device would go): the owner is told. Null when it
 * may pass later (offline, the wait not over by the relay's clock, a busy relay).
 */
function finishRefusal(err: unknown): string | null {
  const e = err as { name?: string; status?: unknown; code?: unknown; message?: unknown };
  if (e?.name === 'RelayBehindError') return String(e.message);
  if (e?.code === 'removal_refused' && e.status === 403) return String(e.message);
  if (e?.code === 'removal_refused' && /only device/i.test(String(e.message))) {
    return String(e.message);
  }
  return null;
}

/** A batch the cloud transport could not open or verify (`SyncBatchError`), by shape. */
function batchError(err: unknown): { code: string } | null {
  const e = err as { name?: string; reason?: { code?: unknown } };
  return e?.name === 'SyncBatchError' ? { code: String(e.reason?.code ?? 'unknown') } : null;
}

/**
 * An erasure compaction's refusal that only another day can change: the relay's day's allowance
 * is used (`daily_limit`, or 429 `quota_exceeded` for the base bytes), or the line is too slow to
 * finish one (review #183). A key change counts its own refusals (`rekeyIfDue`).
 */
function compactionBudgetRefusal(err: unknown): boolean {
  const e = err as { name?: unknown; code?: unknown; status?: unknown };
  if (e?.name === 'CompactionTooSlowError') return true;
  return (
    e?.name === 'SyncHttpError' &&
    (e.code === 'daily_limit' || (e.status === 429 && e.code === 'quota_exceeded'))
  );
}

/** An HTTP refusal from the relay (`SyncHttpError` of the cloud transport), told apart by shape. */
function httpRefusal(
  err: unknown,
): { status: number; code: string; message: string; notice?: unknown } | null {
  const e = err as {
    name?: string;
    status?: unknown;
    code?: unknown;
    message?: unknown;
    notice?: unknown;
  };
  return e?.name === 'SyncHttpError' && typeof e.status === 'number'
    ? { status: e.status, code: String(e.code), message: String(e.message), notice: e.notice }
    : null;
}

/** How often a till publishes and compares head beacons (ADR-026). */
export const HEADS_EVERY_MS = 10 * 60_000;
/** How often the Devices list's beacons are read from the relay, at most. */
export const BEACONS_EVERY_MS = 60_000;

/** The sync key changed and this device could not take the new one (ADR-026, key handoff). */
export const KEY_CHANGED_MESSAGE =
  "The pharmacy's sync key changed and this device could not take the new one. Add it again with the QR code from a device that syncs.";

/**
 * The handoff this device must follow still gives the key to a device removed since (it retired
 * itself, or a removal request finished, with no key change after): it waits for the next key
 * change, and after `KEY_CHANGE_WAIT_MS` the owner is told (#128 review S8).
 */
export const KEY_CHANGE_UNFINISHED_MESSAGE =
  "The pharmacy's sync key changed but a removed device still has it, so this device waits. On a device that syncs, the owner opens Devices and presses Change the sync key. Or add this device again with the QR code.";

/** How long a device waits for an unfinished key change before telling the owner (S8). */
export const KEY_CHANGE_WAIT_MS = 30 * 60_000;

/**
 * A key change owed after a removal is given up after failing this long (#128 review N17, #131
 * review S3): tries back off to one an hour, so about twenty in a day.
 */
export const REKEY_GIVE_UP_MS = 24 * 60 * 60_000;

/**
 * After a device retired itself, the remaining device activated first waits this long before it
 * changes the key, the next one twice as long, and so on: a retirement that answered an ask is
 * followed by the asking device's own key change, and one key change is enough (#131 review).
 */
export const RETIRED_REKEY_DELAY_MS = 10 * 60_000;

/** Shown once that key change was given up (N17). */
export const KEY_CHANGE_FAILED_MESSAGE =
  'The sync key could not be changed after a device was removed. On this device, open Devices and press Change the sync key.';

/** Shown on a device the owner removed (or retired) in the app (ADR-026). */
export const OWNER_REMOVED_MESSAGE =
  'This device was removed from the pharmacy, so it can no longer sync. Any sales made here and never sent are lost.';

/** The relay refused this device as removed but showed no notice that verifies (ADR-026). */
export const UNPROVEN_REMOVAL_MESSAGE =
  'The cloud refused this device as removed, but showed no valid removal. Selling goes on here. Contact support.';

/** Shown on a device the vendor removed from the licence (ADR-025 §7, licence cut-off). */
export const REMOVED_DEVICE_MESSAGE =
  "This device is no longer on the pharmacy's licence, so it cannot sync. Changes made here and not yet sent stay on this device. To use it again, add it from another device with Add a phone or another computer, or ask DawaTill.";

/**
 * Whether the background timer starts a round now. On a device nobody has used for
 * `POLL_QUIET_AFTER_MS`, a round every `POLL_QUIET_MS` is enough: every request costs the relay
 * row writes (R2-P7). News from another device still comes at once (the relay's message or a
 * nudge), and a local change nudges a round of its own.
 */
export function timedRoundDue(now: number, quietMs: number, lastRoundAt: number | null): boolean {
  if (quietMs < POLL_QUIET_AFTER_MS || lastRoundAt === null) return true;
  return now - lastRoundAt >= POLL_QUIET_MS;
}

export class SyncService {
  readonly engine: SyncEngine;
  private timer: ReturnType<typeof setInterval> | null = null;
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  private stopFns: Array<() => void> = [];
  private stopped = false;
  /** Since when the key handoff has been waited for (`chain_incomplete`), or null (#128 S8). */
  private keyWaitSince: number | null = null;
  /** The owner is changing the key by hand (`changeSyncKey`): nothing owed is made meanwhile. */
  private changingByHand = false;
  /** The key change this device owes after a removal, as kept on disk (S8, N15–N17). */
  private keyChange: KeyChangeState | null = null;
  private headsCheckedAt: number | null = null;
  /** When the last round started (the timer skips rounds on an unattended device, R2-P7). */
  private roundStartedAt: number | null = null;
  /** An erasure's compaction is running (one at a time). */
  private compacting = false;

  constructor(private readonly deps: SyncServiceDeps) {
    this.engine = new SyncEngine(deps.db, deps.bus, deps.deviceId, deps.relay, {
      ...(deps.now ? { now: deps.now } : {}),
      onProgress: ({ pulled }) => publish({ received: pulled }),
      onProjectionsCommitted: notifyRemoteChanges,
    });
  }

  start(): void {
    publish({ ...OFF, state: 'idle', reason: undefined });
    void this.refreshPending();
    void this.checkHeldBeyondRemoval();
    if (this.deps.manual) return;
    watchActivity();
    this.timer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      const now = (this.deps.now ?? Date.now)();
      if (!timedRoundDue(now, (this.deps.quietMs ?? quietForMs)(), this.roundStartedAt)) return;
      void this.run();
    }, INTERVAL_MS);
    // A due replay is checked often: it waits for the till to be free, not for the next round.
    const replayTimer = setInterval(() => {
      // A failure here (a busy database, a closed tab) is retried 5 s later: never unhandled.
      void this.replayIfIdle()
        .then((ran) => (ran ? undefined : this.checkpointIfIdle()))
        .catch(() => undefined)
        // An erasure's compaction, when one is owed: it runs on its own (it takes a while).
        .then(() => void this.compactIfDue().catch(() => undefined));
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
  /**
   * The tills' head beacons (see `LiveRelay.readBeacons`), or null when they cannot be read. Read
   * from the relay at most once a minute (one request per beacon): the Devices list asks after
   * every round, and rounds can come every few seconds (the relay limits requests per minute).
   */
  async beacons(): Promise<Array<{ deviceId: string; at: number; holds: string[] }> | null> {
    if (this.stopped || !this.deps.relay.readBeacons) return null;
    const now = (this.deps.now ?? Date.now)();
    if (this.beaconCache && now - this.beaconCache.at < BEACONS_EVERY_MS) {
      return this.beaconCache.value;
    }
    this.beaconCache = { at: now, value: this.readingBeacons() };
    return this.beaconCache.value;
  }

  private beaconCache: {
    at: number;
    value: Promise<Array<{ deviceId: string; at: number; holds: string[] }> | null>;
  } | null = null;

  private async readingBeacons(): Promise<Array<{
    deviceId: string;
    at: number;
    holds: string[];
  }> | null> {
    try {
      return (await this.deps.relay.readBeacons?.()) ?? null;
    } catch {
      return null;
    }
  }

  async run(): Promise<void> {
    this.roundStartedAt = (this.deps.now ?? Date.now)();
    try {
      await this.round();
    } finally {
      // Every round, a blocked or failed one too (ADR-026): the banner and Cancel must show even
      // while a hostile device's batch stops this till's sync. The list comes with the pull.
      this.publishRemovalRequests();
    }
  }

  /** Pending requests to remove a device, for keys the licence lists (the banner, Devices). */
  private publishRemovalRequests(): void {
    if (this.stopped) return;
    const listed = this.deps.signed?.devices;
    const all = this.deps.relay.removalRequests?.() ?? [];
    publish({
      removalRequests: listed
        ? all.filter((r) => listed.some((d) => d.deviceId === r.deviceId && d.pubKey === r.pubKey))
        : all,
      pendingWipe: this.deps.relay.pendingWipe?.() ?? null,
    });
  }

  private async round(): Promise<void> {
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
        // A direct round: the cloud's own word replaced what went through the hub PC.
        sentThroughPc: await this.engine.provisionalCount().catch(() => 0),
        block: report.blocked,
        received: report.pulled,
        replayPending,
        ...(report.blocked ? {} : { lastSyncedAt: (this.deps.now ?? Date.now)() }),
      });
      if (!report.blocked && this.deps.relay.removalRequested?.()) {
        // Only once it verifies (signed by an older device, for this key, in time): see there.
        if (await this.answerRemoval()) return;
      }
      // Removals dated more than a day ahead of this device were not taken: its clock is behind.
      publish({
        clockWarning: this.deps.relay.noticesDatedAhead?.()
          ? "This device's clock is behind. Set its date and time."
          : null,
      });
      if (!report.blocked) {
        await this.recordRemovalOutcomes();
        await this.checkHeadsIfDue();
      }
      if (!report.blocked) {
        await this.finishDueRemovals();
        try {
          await this.noteRetirements();
          await this.rekeyIfDue();
        } catch {
          // Its state could not be read or kept: the next round tries again.
        }
        this.keyWaitSince = null;
      }
    } catch (err) {
      const batch = batchError(err);
      // The sync key changed (a device was removed): take the new key from the handoff.
      if (batch?.code === 'wrong_key' || httpRefusal(err)?.code === 'wrong_key') {
        const followed = await this.tryRekey();
        if (followed === 'switched') {
          // Sync starts again under the new key (the app restarts it); nothing waits any more.
          this.keyWaitSince = null;
          publish({ block: null });
          return;
        }
        const now = (this.deps.now ?? Date.now)();
        if (followed === 'waiting') this.keyWaitSince ??= now;
        else this.keyWaitSince = null;
        const waitedTooLong =
          this.keyWaitSince !== null && now - this.keyWaitSince >= KEY_CHANGE_WAIT_MS;
        publish(
          followed === 'refused'
            ? {
                state: 'idle',
                offline: false,
                block: { reason: 'licence', message: KEY_CHANGED_MESSAGE },
              }
            : waitedTooLong
              ? // Still followed every round: the owner's next key change ends it by itself.
                {
                  state: 'idle',
                  offline: false,
                  block: { reason: 'licence', message: KEY_CHANGE_UNFINISHED_MESSAGE },
                }
              : // Not refused: the next round follows it (no "add it again" for a dropped line).
                {
                  state: 'idle',
                  offline: true,
                  detail: 'The sync key changed; taking the new one.',
                },
        );
        await this.refreshPending();
        return;
      }
      if (batch) {
        // A batch from a device this licence does not list yet: a newer revision lists it.
        if (batch.code === 'unknown_device' && (await this.tryNewerLicence())) return;
        publish({
          state: 'idle',
          offline: false,
          block: {
            reason:
              batch.code === 'removed_history_unverifiable' ||
              batch.code === 'removed_history_limit' ||
              batch.code === 'pull_page_limit'
                ? batch.code
                : 'licence',
            message:
              batch.code === 'unknown_device'
                ? pendingJoin() !== null
                  ? // Joining: this device installed the pharmacy's newest licence a moment ago, so
                    // "install the newest licence" would mislead.
                    "Some of the pharmacy's changes could not be checked on this device. Keep it online with DawaTill open; it tries again. If this stays, contact DawaTill."
                  : 'Changes came from a device this licence does not list yet. Install the newest licence (Licence page) or ask DawaTill.'
                : batch.code === 'beyond_removal'
                  ? "The cloud sent changes from a device after it was removed from the licence. They were refused. Change the pharmacy's sync key and contact support."
                  : (historyFindingMessage(batch.code) ??
                    `Changes from another device could not be opened (${batch.code}). Check that every device was added with this pharmacy's QR code.`),
          },
        });
        await this.refreshPending();
        return;
      }
      const refusal = httpRefusal(err);
      if (refusal?.code === 'device_removed') {
        // The relay says this device was removed (ADR-026). It locks only on a signed notice for
        // its own key that verifies here: a relay cannot stop a till selling on its own word.
        const own = this.verifiedOwnNotice(refusal.notice);
        if (own) {
          if (own.reason === 'pharmacy_started_over') {
            const row = await this.deps.db
              .selectFrom('ops')
              .select((eb) => eb.fn.countAll<number>().as('n'))
              .where('device_id', '=', this.deps.deviceId)
              .where('seq', '>', own.lastSeq)
              .executeTakeFirst();
            this.markRemoved('pharmacy_started_over', own.at, Number(row?.n ?? 0));
          } else {
            this.markRemoved(own.by === this.deps.deviceId ? 'retired' : 'removed');
          }
          publish({
            state: 'idle',
            offline: false,
            block: { reason: 'licence', message: OWNER_REMOVED_MESSAGE },
          });
        } else {
          publish({
            state: 'idle',
            offline: false,
            block: { reason: 'licence', message: UNPROVEN_REMOVAL_MESSAGE },
          });
        }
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
        await this.pushThroughHub();
      }
    }
    await this.refreshPending();
  }

  /**
   * No internet here, but the pharmacy's hub PC is in step and may have it (ADR-027 §5): this
   * device's own changes go to the cloud through it. Provisional (P2): still counted as waiting,
   * and nothing it answers is acted on; the next direct round confirms them.
   */
  private async pushThroughHub(): Promise<void> {
    const route = hubRoute();
    if (!route || !this.deps.relay.throughHub || this.stopped) return;
    const via = await this.deps.relay.throughHub(route).catch(() => null);
    if (!via || this.stopped) return;
    await this.engine.pushThrough(via).catch(() => null);
    if (this.stopped) return;
    publish({ sentThroughPc: await this.engine.provisionalCount().catch(() => 0) });
  }

  /**
   * Changes of a removed device this ledger took before the revision that bounds it: flagged, never
   * changed (the ledger is append-only and hash-chained). Other tills refuse them, so totals can
   * differ: the owner is told to contact support (ADR-026).
   */
  async checkHeldBeyondRemoval(): Promise<void> {
    const licence = this.deps.licence;
    try {
      // The owners' notices kept from earlier rounds count too (they bound a key like the licence).
      const notices = await this.keptNotices();
      if (!licence?.removed?.length && notices.length === 0) return;
      const held = await heldBeyondRemoval(
        this.deps.db as never,
        licence ?? { devices: [] },
        notices,
      );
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
      if (isAndroidShell()) perfMark('phone-replay-start');
      ran = await this.deps.bus.replayIfDue((done, total) =>
        publish({ replayProgress: { done, total } }),
      );
      if (ran && isAndroidShell()) perfMark('phone-replay-end');
      if (ran) notifyRemoteChanges();
      return ran;
    } finally {
      // Still pending if it did not run (another caller ran it meanwhile, or it failed).
      const pending = ran ? false : await this.deps.bus.replayDue().catch(() => due);
      publish({ replaying: false, replayPending: pending, replayProgress: null });
    }
  }

  /**
   * Purges erased patient data from the relay (R2-M2, ADR-026): once a `patient.erased` written
   * here has been quiet for a couple of minutes (another till's erasure only as a fallback, see
   * `erasureCompactionDue`), compacts the relay with the ledger's scrub at an idle moment. One at
   * a time. It never crowds out a key change (review #183): not while one is owed, not offline,
   * a refusal for the day's allowance or a line too slow to finish waits for tomorrow (UTC), other
   * failures back off, and only a couple are begun a day. True when it compacted.
   */
  async compactIfDue(): Promise<boolean> {
    const relay = this.deps.relay;
    if (this.stopped || this.compacting || !relay.compactErased) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    if (!(this.deps.isIdle ?? tillIsIdle)()) return false;
    // A key change owed after a removal goes first: it scrubs too, and needs the day's allowance.
    if ((await this.keyChangeState()).due) return false;
    const now = (this.deps.now ?? Date.now)();
    const { pullCursor } = await this.engine.position();
    const due = await erasureCompactionDue(this.deps.db, now, {
      deviceId: this.deps.deviceId,
      epoch: pullCursor?.includes(':') ? (pullCursor.split(':')[0] ?? null) : null,
      joining: isJoining(),
      downloaded: await this.engine.historyDownload(),
    });
    if (due === null) return false;
    this.compacting = true;
    try {
      await erasureCompactionStarted(this.deps.db, now);
      await relay.compactErased();
      await erasureCompacted(this.deps.db, due);
      return true;
    } catch (err) {
      await erasureCompactionFailed(this.deps.db, now, compactionBudgetRefusal(err)).catch(
        () => undefined,
      );
      return false;
    } finally {
      this.compacting = false;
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

  private ownKey(): string | undefined {
    return this.deps.signed?.devices.find((d) => d.deviceId === this.deps.deviceId)?.pubKey;
  }

  /** A removal notice that verifies against the licence for THIS device's key; else null. */
  private verifiedOwnNotice(input: unknown): RemovalNotice | null {
    const signed = this.deps.signed;
    const key = this.ownKey();
    if (!signed || !key || input === undefined) return null;
    const v = verifyRemovalNotice(input, signed);
    if (!v.ok || v.notice.deviceId !== this.deps.deviceId || v.notice.pubKey !== key) return null;
    // Signed by a device this one knows was removed: no proof (removal-notice hardening). A
    // removed key can sign anything, and the relay that serves it is not trusted for order.
    if (v.notice.by !== v.notice.deviceId) {
      const signer = signed.devices.find((d) => d.deviceId === v.notice.by);
      const removed = (this.deps.relay.removalNotices?.() ?? []).some(
        (n) => n.deviceId === signer?.deviceId && n.pubKey === signer.pubKey,
      );
      if (removed) return null;
    }
    return v.notice;
  }

  /** Notices kept in the ledger, verified again against the licence (bounds for other keys). */
  private async keptNotices(): Promise<RemovalNotice[]> {
    const signed = this.deps.signed;
    if (!signed) return [];
    const out: RemovalNotice[] = [];
    for (const n of await savedRemovalNotices(this.deps.db)) {
      const v = verifyRemovalNotice(n, signed);
      if (v.ok) out.push(v.notice);
    }
    return out;
  }

  /** Devices of the licence other than this one that are not removed (by a verified notice). */
  private othersStaying(): number {
    const removed = new Set(
      (this.deps.relay.removalNotices?.() ?? []).map((n) => `${n.deviceId}|${n.pubKey}`),
    );
    return (this.deps.signed?.devices ?? []).filter(
      (d) => d.deviceId !== this.deps.deviceId && !removed.has(`${d.deviceId}|${d.pubKey}`),
    ).length;
  }

  /** Keeps the "removed" mark on this device's key (a retirement stays a retirement). */
  private markRemoved(how: RemovedMark['how'], at?: string, unsent?: number): void {
    const licenceId = this.deps.licenceId;
    const pubKey = this.ownKey();
    if (!licenceId || !pubKey || readRemovedMark(licenceId, this.deps.deviceId, pubKey)) return;
    writeRemovedMark({
      licenceId,
      deviceId: this.deps.deviceId,
      pubKey,
      how,
      at: at ?? new Date((this.deps.now ?? Date.now)()).toISOString(),
      ...(unsent === undefined ? {} : { unsent }),
    });
  }

  /**
   * Follows the key handoff (ADR-026, part c):
   *  - `switched`: this device took the new key (the app keeps it and sync starts again with it);
   *  - `transient`: offline, a server error or too many requests: the next round tries again
   *    (#128 review S4);
   *  - `waiting`: the chain is not complete yet (its newest key went to a device removed since):
   *    nothing was refused, the next round tries again; the owner is told if it lasts (M3, S8);
   *  - `refused`: the handoff was checked and cannot be followed. When it counts a device this
   *    licence does not list as expected (`coverage`, `bad_notice`, `not_recipient`), a newer
   *    licence revision is tried first: sync starts again with it (`switched`).
   */
  private async tryRekey(): Promise<'switched' | 'transient' | 'waiting' | 'refused'> {
    if (!this.deps.relay.followRekey) return 'refused';
    try {
      return (await this.deps.relay.followRekey()) > 0 ? 'switched' : 'refused';
    } catch (e) {
      const err = e as { name?: unknown; reason?: unknown; retryable?: unknown; status?: unknown };
      if (err.name === 'RekeyRefusedError') {
        // The chain ends handing the key to a device known to be removed: not followed, and not
        // a refusal either. The next link (the owner's next key change) is waited for.
        if (err.reason === 'chain_incomplete') return 'waiting';
        const licenceMatters =
          err.reason === 'coverage' ||
          err.reason === 'bad_notice' ||
          err.reason === 'not_recipient';
        return licenceMatters && (await this.tryNewerLicence()) ? 'switched' : 'refused';
      }
      if (err.name === 'SyncHttpError' && (err.retryable === true || err.status === 0)) {
        return 'transient';
      }
      return 'refused';
    }
  }

  /**
   * The removals the current sync key's handoff carried, as this device holds them (a pairing
   * code passes them on, #131 review S4); null when not known.
   */
  async keyRemovals(): Promise<string[] | null> {
    if (this.stopped) return null;
    return (await this.deps.relay.keyRemovals?.().catch(() => null)) ?? null;
  }

  /**
   * Changes the pharmacy's sync key (owner, after a removal): the other remaining devices receive
   * it end to end and switch by themselves; a removed device never gets it.
   */
  async changeSyncKey(): Promise<void> {
    if (this.stopped || !this.deps.relay.rekey) {
      throw new Error('Sync is not running on this device. Connect and try again.');
    }
    // The round before must not make a key change this device owes: this one is it.
    this.changingByHand = true;
    try {
      await this.run();
    } finally {
      this.changingByHand = false;
    }
    await this.deps.relay.rekey();
    // Done by hand: whatever this device owed, or gave up on, is settled (N17).
    const s = await this.keyChangeState().catch(() => null);
    if (s && (s.due || s.failed !== null)) {
      await this.saveKeyChange({ ...s, due: null, failed: null }).catch(() => undefined);
    }
  }

  /**
   * The owner removes another device (ADR-026): the signed notice goes to the cloud, which blocks
   * that device at once. Its bound is never below what this ledger already holds of that device.
   * Returns the notice the cloud holds. Throws when the cloud refuses it.
   */
  async removeDevice(
    target: { deviceId: string; pubKey: string },
    reason: DeviceRemovalReason,
  ): Promise<RemovalNotice> {
    if (this.stopped || !this.deps.relay.removeDevice) {
      throw new Error('Sync is not running on this device, so it cannot remove another one.');
    }
    if (target.deviceId === this.deps.deviceId) {
      throw new Error('Use Retire this device to remove the device you are on.');
    }
    const localView = await ledgerHeadOf(this.deps.db, target.deviceId);
    const notice = await this.deps.relay.removeDevice(target, reason, { localView });
    this.nudge();
    return notice;
  }

  /**
   * Retire this device (ADR-026): everything it holds is sent first, then the notice bounds it at
   * its own last change (its ledger, not the relay's word), so nothing is lost. Refused while
   * changes still wait (offline), and on the last device. Afterwards this device can no longer
   * sync; the app shows the "retired" screen.
   */
  async retire(): Promise<RemovalNotice> {
    const pubKey = this.ownKey();
    if (this.stopped || !this.deps.relay.removeDevice || !pubKey) {
      throw new Error('Sync is not running on this device.');
    }
    if (this.othersStaying() === 0) {
      throw new Error('This is the only device of the pharmacy, so it cannot be retired.');
    }
    await this.run();
    const notice = await this.retireAtOwnHead(pubKey);
    this.markRemoved('retired');
    return notice;
  }

  /** Signs and sends this device's retirement at its own last change, once nothing waits. */
  private async retireAtOwnHead(pubKey: string): Promise<RemovalNotice> {
    const remove = this.deps.relay.removeDevice;
    if (!remove) throw new Error('Sync is not running on this device.');
    const waiting = await this.engine.pendingCount();
    if (waiting > 0 || status.offline) {
      throw new Error(
        `${String(waiting)} change${waiting === 1 ? ' is' : 's are'} not sent yet. Connect to the internet, press Sync now, then try again.`,
      );
    }
    // Read last, right before signing: a change made after this is not in the bound.
    const own = (await ledgerHeadOf(this.deps.db, this.deps.deviceId)) ?? { seq: 0, hash: '' };
    return remove.call(this.deps.relay, { deviceId: this.deps.deviceId, pubKey }, 'retired', {
      own,
    });
  }

  private answering = false;

  /**
   * The owner asked this device to send everything before it is removed (broken or replaced,
   * ADR-026). Acted on only if the ask verifies: signed by a listed device that may remove this
   * one, for this key, not expired; never on the last device; never while a cart is open (the next
   * round, still within the ask's time). The round that saw it has just pushed; once nothing waits,
   * this device retires itself at its own last change, so every sale it made reaches the others.
   * Returns true when it retired.
   */
  private async answerRemoval(): Promise<boolean> {
    const ask = this.deps.relay.removalRequested?.();
    const signed = this.deps.signed;
    const pubKey = this.ownKey();
    if (this.answering || this.stopped || !ask || !signed || !pubKey) return false;
    // A till whose clock runs a little ahead still answers (the relay keeps the strict time).
    const v = verifyRemovalAsk(ask, signed, (this.deps.now ?? Date.now)(), REMOVAL_ASK_SKEW_MS);
    if (!v.ok || v.ask.deviceId !== this.deps.deviceId || v.ask.pubKey !== pubKey) return false;
    // An ask after a 24-hour request counts only while that very request (requester, key, stamp)
    // is in this round's list: a cancelled request's ask is never answered, whatever a relay says.
    if (v.ask.waitFrom !== undefined) {
      const ask = v.ask;
      const stands = (this.deps.relay.removalRequests?.() ?? []).some(
        (r) =>
          r.deviceId === ask.deviceId &&
          r.pubKey === ask.pubKey &&
          r.by === ask.by &&
          r.waitFrom === ask.waitFrom,
      );
      if (!stands) return false;
    }
    // Only at a quiet moment with no cart open (the next round, still within the ask's time).
    if (this.othersStaying() === 0 || cartIsOpen() || !(this.deps.isIdle ?? tillIsIdle)()) {
      return false;
    }
    this.answering = true;
    try {
      // A stamped ask: ask the cloud again right before signing, so a Cancel that landed after
      // this round's pull is honoured (the cloud drops the ask with the request it came from).
      if (v.ask.waitFrom !== undefined) {
        const now = await this.deps.relay.removalStatus?.(this.deps.deviceId);
        if (now?.state !== 'waiting') return false;
      }
      await this.retireAtOwnHead(pubKey);
      this.markRemoved('removed_synced');
      publish({
        state: 'idle',
        block: {
          reason: 'licence',
          message:
            'The pharmacy owner removed this device. It sent all its sales first, so nothing was lost.',
        },
      });
      return true;
    } catch {
      // Not now (a change still waits, offline): the next round, or the owner's device, settles it.
      return false;
    } finally {
      this.answering = false;
    }
  }

  /** Per request this device made: when to try again, the ask sent, and a final refusal. */
  private finishing = new Map<
    string,
    { next: number; tries: number; askedUntil?: number; refused?: string }
  >();

  /** The key change state, read from disk once (N15). */
  private async keyChangeState(): Promise<KeyChangeState> {
    this.keyChange ??= await readKeyChange(this.deps.db);
    return this.keyChange;
  }

  private async saveKeyChange(next: KeyChangeState): Promise<void> {
    this.keyChange = next;
    await writeKeyChange(this.deps.db, next);
    publish({ keyChangeWarning: next.failed !== null ? KEY_CHANGE_FAILED_MESSAGE : null });
  }

  /**
   * A removal (`deviceId|pubKey`) leaves that device holding the sync key: this device owes a key
   * change, after `delayMs` (S8, N16).
   */
  private async owesKeyChange(removed: readonly string[], delayMs = 0): Promise<void> {
    const s = await this.keyChangeState();
    const devices = [...new Set([...(s.due?.devices ?? []), ...removed])];
    const now = (this.deps.now ?? Date.now)();
    await this.saveKeyChange({
      ...s,
      due: s.due ? { ...s.due, devices } : { next: now + delayMs, tries: 0, devices },
    });
  }

  /**
   * Whether the current sync key already keeps every one of `devices` out, by order, not by
   * clock (#131 review M1): the verified handoff that introduced it carried each one's removal,
   * so it was built after the removal and leaves the device out; and a removed device cannot be
   * paired again with that key by QR unless the vendor adds it back. When the key came another
   * way (by QR), this is not known: false, and the key is changed.
   */
  private async keyKeepsOut(devices: readonly string[]): Promise<boolean> {
    const carried = await this.deps.relay.keyRemovals?.();
    return carried != null && devices.every((k) => carried.includes(k));
  }

  /**
   * A device that retired itself (Devices, "Retire this device") still holds the sync key, and it
   * changes no key itself (it is the one leaving). The remaining devices change it when they next
   * sync and see the retirement, staggered by activation (#128 review N16, #131 review S2): the
   * device activated first after `RETIRED_REKEY_DELAY_MS`, the next one after twice that, and so
   * on. Each skips it once the current key keeps the retired device out (`keyKeepsOut`): one key
   * change, by whichever device, the asking device's own (S8) or the owner's included, is enough.
   * Retirements found on a device's first round are owed the same way (#131 review S1): unless
   * the current key already keeps them out, it is changed.
   */
  private async noteRetirements(): Promise<void> {
    const notices = this.deps.relay.removalNotices?.();
    if (!notices) return;
    const s = await this.keyChangeState();
    const seen = new Set(s.seenRetired);
    const fresh = notices
      .filter((n) => n.reason === 'retired')
      .map((n) => `${n.deviceId}|${n.pubKey}`)
      .filter((k) => !seen.has(k));
    if (fresh.length === 0) return;
    const removed = new Set(notices.map((n) => `${n.deviceId}|${n.pubKey}`));
    const rank = (this.deps.signed?.devices ?? [])
      .filter((d) => !removed.has(`${d.deviceId}|${d.pubKey}`))
      .sort(
        (x, y) =>
          Date.parse(x.activatedAt) - Date.parse(y.activatedAt) ||
          (x.deviceId < y.deviceId ? -1 : 1),
      )
      .findIndex((d) => d.deviceId === this.deps.deviceId);
    await this.saveKeyChange({ ...s, seenRetired: [...s.seenRetired, ...fresh] });
    if (rank >= 0) await this.owesKeyChange(fresh, RETIRED_REKEY_DELAY_MS * (rank + 1));
  }

  /**
   * Changes the sync key this device owes after a removal (a removal request that ran its 24
   * hours, a device that retired itself): the removed device must not keep reading what is sent
   * from now on, and the tills still following an earlier handoff need the next one (#128 review
   * S8). Kept on disk until done (N15); dropped once the current key keeps the removed devices out,
   * whoever changed it (#131 review M1, S2). A failure is tried again in a later round, with a
   * backoff (a minute, doubling, at most an hour); a dropped line, a server error or another
   * till compacting (this one's background compaction included) is not counted. The day's key
   * changes used up: tried again tomorrow, counted (#131 review M2; the relay says so before the
   * history is read). A line too slow to finish: tried again tomorrow, counted (review #183). The
   * day's base bytes used up: tried again tomorrow, not counted (review #183).
   * Failing for `REKEY_GIVE_UP_MS` it is given up and the owner is told on this device to change
   * the key by hand (each try re-sends the whole history under a new key, N17); that warning
   * clears once the key changes, on any device (#131 review S3). A TEST licence's key is never
   * changed.
   */
  private async rekeyIfDue(): Promise<void> {
    const relay = this.deps.relay;
    if (!relay.rekey) return;
    let s = await this.keyChangeState();
    // The key changed since this device gave up (by hand here, or on another device).
    const kid = relay.keyId?.();
    if (s.failed !== null && kid !== undefined && kid !== s.failed) {
      await this.saveKeyChange({ ...s, failed: null });
      s = await this.keyChangeState();
    }
    publish({ keyChangeWarning: s.failed !== null ? KEY_CHANGE_FAILED_MESSAGE : null });
    const due = s.due;
    if (!due || this.changingByHand) return;
    if (
      this.deps.licenceId !== undefined &&
      !canChangeSyncKey({ licenceId: this.deps.licenceId })
    ) {
      await this.saveKeyChange({ ...s, due: null });
      return;
    }
    if (await this.keyKeepsOut(due.devices)) {
      await this.saveKeyChange({ ...s, due: null });
      return;
    }
    const now = (this.deps.now ?? Date.now)();
    if (now < due.next) return;
    try {
      await relay.rekey();
      await this.saveKeyChange({ ...s, due: null, failed: null });
    } catch (e) {
      const err = e as { name?: unknown; code?: unknown; status?: unknown };
      const http = err.name === 'SyncHttpError';
      const day = new Date(now);
      const tomorrow = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
      // The day's base bytes are used (by compactions too): tried again tomorrow (UTC, as the
      // relay counts), and not counted toward giving up, as tomorrow's allowance is fresh
      // (review #183).
      if (http && err.status === 429 && err.code === 'quota_exceeded') {
        await this.saveKeyChange({ ...s, due: { ...due, next: tomorrow } });
        return;
      }
      // The day's key changes (or compaction begins) are used up (#131 review M2), or the line is
      // too slow to finish one (review #183): tried again tomorrow, and counted, so a line that
      // stays slow ends in the owner being told.
      const daily = (http && err.code === 'daily_limit') || err.name === 'CompactionTooSlowError';
      // A dropped line, a server error, another till compacting, too many requests this minute:
      // tried again with a backoff (a minute, doubling, at most an hour), never counted toward
      // giving up.
      const transient =
        (http &&
          !daily &&
          (err.status === 0 ||
            err.code === 'network' ||
            (typeof err.status === 'number' && err.status >= 500) ||
            err.code === 'compaction_busy' ||
            err.code === 'rekey_in_progress' ||
            err.status === 429)) ||
        // This device's own background compaction holds the lock (review #183).
        err.name === 'CompactionRunningError';
      if (transient) {
        const drops = (due.drops ?? 0) + 1;
        await this.saveKeyChange({
          ...s,
          due: { ...due, drops, next: now + Math.min(60 * 60_000, 60_000 * 2 ** (drops - 1)) },
        });
        return;
      }
      const since = due.since ?? now;
      const tries = due.tries + 1;
      await this.saveKeyChange(
        now - since >= REKEY_GIVE_UP_MS
          ? { ...s, due: null, failed: kid ?? '' }
          : {
              ...s,
              due: {
                ...due,
                tries,
                since,
                drops: 0,
                next: daily ? tomorrow : now + Math.min(60 * 60_000, 60_000 * 2 ** (tries - 1)),
              },
            },
      );
    }
  }

  /**
   * This device asked to remove an older one and the wait is over (ADR-026). Lost or stolen: it
   * removes it at the relay's head (never below what this ledger holds of it). Broken or replaced
   * (the owner's "sync first"): it first sends the older device a signed ask carrying the
   * request's stamp; that device sends everything and retires itself when quiet. Only if it has
   * not within the grace window is it removed at the relay's head. Failures back off (a minute,
   * doubling, at most an hour); a refusal that cannot change is kept and shown on the Devices row.
   */
  private async finishDueRemovals(): Promise<void> {
    const relay = this.deps.relay;
    if (!relay.removeDevice) return;
    const now = (this.deps.now ?? Date.now)();
    const problems: Record<string, string> = {};
    for (const r of relay.removalRequests?.() ?? []) {
      if (r.by !== this.deps.deviceId || now < r.until || now >= r.expires) continue;
      const key = `${r.deviceId}|${r.waitFrom}`;
      const st = this.finishing.get(key) ?? { next: 0, tries: 0 };
      if (st.refused) {
        problems[r.deviceId] = st.refused;
        continue;
      }
      if (now < st.next) continue;
      const target = { deviceId: r.deviceId, pubKey: r.pubKey };
      try {
        if (r.reason !== 'lost' && relay.askToSend && relay.removalStatus) {
          if (st.askedUntil === undefined) {
            const a = await relay.askToSend(
              target,
              r.reason,
              now + REMOVAL_GRACE_MS,
              r.waitFrom,
              r.request,
            );
            if (a.state === 'waiting') this.finishing.set(key, { ...st, askedUntil: a.until });
            else {
              this.finishing.delete(key);
              await this.owesKeyChange([`${r.deviceId}|${r.pubKey}`]).catch(() => undefined);
            }
            continue;
          }
          if (now < st.askedUntil) {
            const status = await relay.removalStatus(r.deviceId);
            if (status.state === 'removed') {
              // It sent everything and retired itself: it still has the key (#128 S8).
              this.finishing.delete(key);
              await this.owesKeyChange([`${r.deviceId}|${r.pubKey}`]).catch(() => undefined);
            }
            continue;
          }
        }
        // Lost, or it did not answer in time: at the relay's head, checked against this ledger.
        const localView = await ledgerHeadOf(this.deps.db, r.deviceId);
        await relay.removeDevice(
          target,
          r.reason,
          { localView },
          { waitFrom: r.waitFrom, until: r.until, request: r.request },
        );
        this.finishing.delete(key);
        // The removed device still has the sync key: change it, as the owner does (#128 S8).
        await this.owesKeyChange([`${r.deviceId}|${r.pubKey}`]).catch(() => undefined);
        this.nudge();
      } catch (e) {
        const tries = st.tries + 1;
        const final = finishRefusal(e);
        this.finishing.set(key, {
          ...st,
          tries,
          next: now + Math.min(60 * 60_000, 60_000 * 2 ** (tries - 1)),
          ...(final ? { refused: final } : {}),
        });
        if (final) problems[r.deviceId] = final;
      }
    }
    publish({ removalProblems: problems });
  }

  /** A newer device asks to remove an older one: removed after 24 hours unless cancelled. */
  async requestRemoval(
    target: { deviceId: string; pubKey: string },
    reason: DeviceRemovalReason,
  ): Promise<
    ({ state: 'requested' } & RemovalRequestInfo) | { state: 'removed'; notice: RemovalNotice }
  > {
    if (this.stopped || !this.deps.relay.requestRemoval) {
      throw new Error('Sync is not running on this device, so it cannot remove another one.');
    }
    const r = await this.deps.relay.requestRemoval(target, reason);
    this.nudge();
    return r;
  }

  /** Cancels a pending request to remove a device. */
  async cancelRemovalRequest(deviceId: string): Promise<'cancelled' | 'removed' | 'none'> {
    if (this.stopped || !this.deps.relay.cancelRemovalRequest) {
      throw new Error('Sync is not running on this device. Connect and try again.');
    }
    const done = await this.deps.relay.cancelRemovalRequest(deviceId);
    publish({ removalRequests: status.removalRequests.filter((r) => r.deviceId !== deviceId) });
    this.nudge();
    return done;
  }

  /** Cancels a wipe of the cloud copy that waits. */
  async cancelWipe(): Promise<'cancelled' | 'none'> {
    if (this.stopped || !this.deps.relay.cancelWipe) {
      throw new Error('Sync is not running on this device. Connect and try again.');
    }
    const done = await this.deps.relay.cancelWipe();
    publish({ pendingWipe: null });
    this.nudge();
    return done;
  }

  /** Asks a device added after this one to send everything, then retire (ADR-026). */
  async askToSend(
    target: { deviceId: string; pubKey: string },
    reason: 'broken' | 'replaced',
    until: number,
  ): Promise<{ state: 'waiting'; until: number } | { state: 'removed'; notice: RemovalNotice }> {
    if (this.stopped || !this.deps.relay.askToSend) {
      throw new Error('Sync is not running on this device, so it cannot remove another one.');
    }
    return this.deps.relay.askToSend(target, reason, until);
  }

  /**
   * Keeps an ask this device sent until its outcome is seen: the owner's removal is then recorded
   * even if the dialog was closed during the wait.
   */
  async rememberRemovalAsk(ask: PendingRemovalAsk): Promise<void> {
    await keepRemovalAsk(this.deps.db, ask);
  }

  /**
   * After a round: an ask this device sent whose device is now removed (a verified notice) is
   * recorded as the owner's removal; one past its time with no removal is dropped.
   */
  private async recordRemovalOutcomes(): Promise<void> {
    try {
      const asks = await pendingRemovalAsks(this.deps.db);
      if (asks.length === 0) return;
      const notices = this.deps.relay.removalNotices?.() ?? [];
      const now = (this.deps.now ?? Date.now)();
      for (const a of asks) {
        const n = notices.find((x) => x.deviceId === a.deviceId && x.pubKey === a.pubKey);
        if (n) {
          await this.deps.bus.dispatch(
            {
              type: 'sync.device_removed',
              payload: {
                deviceId: a.deviceId,
                pubKey: a.pubKey,
                reason: a.reason,
                lastSeq: n.lastSeq,
                removedAt: n.at,
              },
            },
            a.ctx,
          );
          await dropRemovalAsk(this.deps.db, a.deviceId);
        } else if (now > a.until) {
          await dropRemovalAsk(this.deps.db, a.deviceId);
        }
      }
    } catch {
      // The next round tries again.
    }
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
  if (s.block) {
    return isHistoryProgress(s.block)
      ? { tone: 'low', label: s.block.message }
      : { tone: 'bad', label: `Sync stopped: ${s.block.message}` };
  }
  if (s.headWarning) return { tone: 'bad', label: `Sync warning: ${s.headWarning}` };
  if (s.removalWarning) return { tone: 'bad', label: `Sync warning: ${s.removalWarning}` };
  if (s.clockWarning) return { tone: 'bad', label: `Sync warning: ${s.clockWarning}` };
  if (s.keyChangeWarning) return { tone: 'bad', label: `Sync warning: ${s.keyChangeWarning}` };
  const waiting =
    s.pending === 1
      ? '1 change waiting'
      : s.pending > 1
        ? `${String(s.pending)} changes waiting`
        : '';
  if (s.offline) {
    // Sent through the hub PC: still waiting for the cloud's own word (ADR-027 §5, P2).
    const viaPc = s.sentThroughPc > 0 ? `, ${String(s.sentThroughPc)} sent through the PC` : '';
    return { tone: 'low', label: waiting ? `Offline, ${waiting}${viaPc}` : 'Offline' };
  }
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
