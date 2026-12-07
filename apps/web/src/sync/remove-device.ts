/**
 * The owner removes a device in the app, or this device retires itself (ADR-026): a removal
 * notice, signed with THIS device's key, carrying the removed device's last change the cloud
 * holds. The cloud blocks that device as it takes the notice, and every till refuses its later
 * changes. The vendor's licence revision (which frees the seat) follows.
 */
import type { LedgerCommand } from '@dawa/core';
import {
  TEST_LICENCE_ID,
  removalCode,
  signRemovalNotice,
  type RemovalNotice,
  type DeviceRemovalReason,
  type RemovalReason,
} from '@dawa/licensing';
import type { HeadsResponse, SyncEngine } from '@dawa/sync';

export async function retireDeviceWithApproval(input: {
  allowed: boolean;
  checkPin: () => Promise<string | null>;
  device: { deviceId: string; pubKey: string };
  write: (command: LedgerCommand<'sync.device_removed'>) => Promise<void>;
  retire: () => Promise<void>;
}): Promise<void> {
  if (!input.allowed) throw new Error('Only the owner can retire this device.');
  const bad = await input.checkPin();
  if (bad) throw new Error(bad);
  // The record goes first, so it is sent before this device stops.
  await input.write({
    type: 'sync.device_removed',
    payload: {
      deviceId: input.device.deviceId,
      pubKey: input.device.pubKey,
      reason: 'retired',
      lastSeq: 0,
      removedAt: new Date().toISOString(),
    },
  });
  await input.retire();
}

export interface RemovalTransport {
  heads(): Promise<HeadsResponse>;
  postRemoval(notice: RemovalNotice): Promise<{ notice: RemovalNotice; duplicate: boolean }>;
}

/** How often a notice is signed again because the device sent more meanwhile. */
const BOUND_ATTEMPTS = 3;

/** A device's last change: its seq and hash (0 and '' when none). */
export interface ChainHead {
  seq: number;
  hash: string;
}

/** The relay holds less of that device than this ledger does (it lies, or lost some). */
export class RelayBehindError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayBehindError';
  }
}

/**
 * Signs and sends the notice (ADR-026).
 *
 * - **Retiring this device** (`own`): the bound is this device's own last change, from its own
 *   ledger, never the relay's word. The relay must hold exactly that (everything was sent); if it
 *   reports anything else the notice is not signed.
 * - **Removing another device**: the bound is the relay's head of it, but never below what this
 *   ledger already holds of it (`localView`), nor a different op at that seq: a relay that lies
 *   low would otherwise make every till refuse changes already received. If the device sent more
 *   before the notice arrived, the relay answers with its new head (`removal_bound`) and the
 *   notice is signed again with that (checked the same way), a few times at most.
 */
export async function sendRemovalNotice(input: {
  transport: RemovalTransport;
  licenceId: string;
  /** This device (it signs). */
  by: string;
  secretKeyHex: string;
  target: { deviceId: string; pubKey: string };
  reason: RemovalReason;
  now: () => number;
  /** Retiring this device: its own last change (its ledger). */
  own?: ChainHead;
  /** Removing another device: the last change of it this ledger holds (null: none). */
  localView?: ChainHead | null;
  /**
   * A newer device removing an older one: the relay's stamp, when the wait is over (ms), and this
   * device's signed request the wait began with (carried by the notice).
   */
  wait?: { waitFrom: string; until: number; request?: unknown };
}): Promise<RemovalNotice> {
  const self = input.target.deviceId === input.by;
  if (self && !input.own) throw new Error("Retiring needs this device's own last change");
  const heads = await input.transport.heads();
  const relay: ChainHead = {
    seq: heads.devices[input.target.deviceId] ?? 0,
    hash:
      (heads.devices[input.target.deviceId] ?? 0) > 0
        ? (heads.hashes[input.target.deviceId] ?? '')
        : '',
  };
  const check = (h: ChainHead): ChainHead => {
    if (self && input.own) {
      if (h.seq !== input.own.seq || h.hash !== input.own.hash) {
        throw new RelayBehindError(
          'The cloud does not hold every change of this device yet. Press Sync now, then try again.',
        );
      }
      return input.own;
    }
    const mine = input.localView;
    if (mine && (h.seq < mine.seq || (h.seq === mine.seq && h.hash !== mine.hash))) {
      throw new RelayBehindError(
        'The cloud holds fewer of its changes than this device does. Nothing was removed. Try again later, or contact support.',
      );
    }
    return h;
  };
  let bound = check(relay);
  for (let attempt = 1; ; attempt++) {
    const notice = signRemovalNotice(
      {
        v: 1,
        licenceId: input.licenceId,
        deviceId: input.target.deviceId,
        pubKey: input.target.pubKey,
        lastSeq: bound.seq,
        lastHash: bound.hash,
        reason: input.reason,
        by: input.by,
        // After a wait: never stamped before its end (a slow clock here would fail the tills' check).
        at: new Date(Math.max(input.now(), input.wait?.until ?? 0)).toISOString(),
        ...(input.wait ? { waitFrom: input.wait.waitFrom } : {}),
        ...(input.wait?.request !== undefined
          ? { request: input.wait.request as RemovalNotice['request'] }
          : {}),
      },
      input.secretKeyHex,
    );
    try {
      return (await input.transport.postRemoval(notice)).notice;
    } catch (e) {
      const err = e as { code?: unknown; high?: unknown; highHash?: unknown };
      // Retiring: the relay's head is not ours to take; only another device's may move on.
      if (self || err.code !== 'removal_bound' || attempt >= BOUND_ATTEMPTS) throw e;
      const seq = typeof err.high === 'number' ? err.high : 0;
      bound = check({ seq, hash: seq > 0 && typeof err.highHash === 'string' ? err.highHash : '' });
    }
  }
}

/** Kept on a device that was retired or removed: the app shows the "removed" screen, not the till. */
const RETIRED_KEY = 'dawa.sync.removed';

export interface RemovedMark {
  licenceId: string;
  deviceId: string;
  /** The key that was removed: a device set up afresh (a new key) is not held by this mark. */
  pubKey: string;
  /**
   * `retired`: this device retired itself; `removed`: the owner removed it from another device;
   * `removed_synced`: the owner removed it after it sent everything (broken or replaced).
   */
  how: 'retired' | 'removed' | 'removed_synced' | 'pharmacy_started_over';
  unsent?: number;
  at: string;
}

export function readRemovedMark(
  licenceId: string,
  deviceId: string,
  pubKey: string,
): RemovedMark | null {
  try {
    const raw = localStorage.getItem(RETIRED_KEY);
    if (!raw) return null;
    const m = JSON.parse(raw) as RemovedMark;
    return m.licenceId === licenceId && m.deviceId === deviceId && m.pubKey === pubKey ? m : null;
  } catch {
    return null;
  }
}

const markListeners = new Set<() => void>();

export function writeRemovedMark(mark: RemovedMark): void {
  try {
    localStorage.setItem(RETIRED_KEY, JSON.stringify(mark));
  } catch {
    // A private window: the cloud still refuses this device; the screen shows until a reload.
  }
  for (const l of markListeners) l();
}

export function onRemovedMark(listener: () => void): () => void {
  markListeners.add(listener);
  return () => markListeners.delete(listener);
}

/** Plain words for the reasons the owner picks from (UI copy, ADR-026). */
export const REMOVAL_REASON_TEXT: Record<
  DeviceRemovalReason,
  {
    label: string;
    effect: string;
  }
> = {
  lost: {
    label: 'Lost or stolen',
    effect:
      "We'll block it now. Any sales it made while offline and never sent are lost. Ask DawaTill to change your pharmacy's sync key too.",
  },
  broken: {
    label: 'Broken',
    effect:
      'If it is still on and online, it sends its last sales first (we wait up to 10 minutes). If not, any sales it made while offline and never sent are lost.',
  },
  replaced: {
    label: 'Replacing it',
    effect:
      'If the old one still switches on, open DawaTill on it and tap Retire this device: nothing is lost that way. Or remove it from here: if it is on and online, it sends its last sales first (we wait up to 10 minutes).',
  },
};

/** How long the owner's device waits for a broken or replaced device to send everything. */
export const REMOVAL_GRACE_MS = 10 * 60_000;
/** How often it asks the cloud whether that device has answered. */
const ANSWER_POLL_MS = 3_000;

export interface RemovalFlowApi {
  /** A sync round: this device then holds every change the cloud has. */
  syncNow(): Promise<void>;
  /** Signs and sends the ask (it lasts until `until`). */
  askToSend(
    target: { deviceId: string; pubKey: string },
    reason: 'broken' | 'replaced',
    until: number,
  ): Promise<{ state: 'waiting'; until: number } | { state: 'removed'; notice: RemovalNotice }>;
  removalStatus(
    deviceId: string,
  ): Promise<
    | { state: 'waiting'; until: number }
    | { state: 'removed'; notice: RemovalNotice }
    | { state: 'none' }
  >;
  /** Signs and sends the notice at the cloud's current head of the device (blocks it at once). */
  removeNow(
    target: { deviceId: string; pubKey: string },
    reason: DeviceRemovalReason,
  ): Promise<RemovalNotice>;
}

export type RemovalOutcome =
  /** Lost or stolen: blocked at once at the cloud's head. */
  | 'at_once'
  /** It answered: it sent everything, then removed itself. */
  | 'arrived'
  /** It did not answer in time: blocked at the cloud's head; what it never sent is lost. */
  | 'no_answer';

/**
 * The owner's "sync first, then remove" (ADR-026). This device first syncs, so it holds every
 * change the removed device ever sent. Lost or stolen: blocked at once (a thief could otherwise
 * send made-up sales). Broken or replaced: the device is asked to send everything and retire
 * itself; this waits up to `graceMs` for that, then blocks it at the cloud's head.
 */
export async function removeDeviceFlow(input: {
  api: RemovalFlowApi;
  target: { deviceId: string; pubKey: string };
  reason: DeviceRemovalReason;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  onProgress: (text: string) => void;
  graceMs?: number;
}): Promise<{ notice: RemovalNotice; outcome: RemovalOutcome }> {
  const { api, target, reason } = input;
  const name = target.deviceId;
  input.onProgress(`Getting everything ${name} already sent…`);
  await api.syncNow();
  if (reason === 'lost') {
    return { notice: await api.removeNow(target, reason), outcome: 'at_once' };
  }
  input.onProgress(
    `Asking ${name} to send its last sales… (waiting up to ${String(Math.round((input.graceMs ?? REMOVAL_GRACE_MS) / 60_000))} minutes)`,
  );
  const asked = await api.askToSend(
    target,
    reason,
    input.now() + (input.graceMs ?? REMOVAL_GRACE_MS),
  );
  const until =
    asked.state === 'waiting'
      ? Math.min(asked.until, input.now() + (input.graceMs ?? REMOVAL_GRACE_MS))
      : 0;
  let status: Awaited<ReturnType<RemovalFlowApi['removalStatus']>> = asked;
  while (status.state === 'waiting' && input.now() < until) {
    await input.sleep(ANSWER_POLL_MS);
    status = await api.removalStatus(target.deviceId);
  }
  if (status.state === 'removed') {
    // It sent everything, then removed itself: fetch what it sent.
    await api.syncNow();
    return { notice: status.notice, outcome: 'arrived' };
  }
  await api.syncNow();
  const notice = await api.removeNow(target, reason);
  // It may have answered at the very last moment: the cloud then keeps its own notice.
  return { notice, outcome: notice.reason === 'retired' ? 'arrived' : 'no_answer' };
}

/** The line the owner reads once it is done (UI copy agreed with the owner). */
export function removalOutcomeText(outcome: RemovalOutcome): string {
  switch (outcome) {
    case 'arrived':
      return 'All its sales arrived. Removed. DawaTill will free its seat.';
    case 'no_answer':
      return "It didn't answer. Removed; sales it never sent are lost. DawaTill will free its seat.";
    default:
      return 'Removed. It can no longer sync. DawaTill will free its seat.';
  }
}

/**
 * Whether this pharmacy's sync key can be changed (ADR-026, key handoff). Decided by the licence,
 * not the build: the public test licence's relay is found by its key id, so a new key would be a
 * new, empty relay (#128 review N8). Its devices are paired again instead.
 */
export function canChangeSyncKey(licence: { licenceId: string }): boolean {
  return licence.licenceId !== TEST_LICENCE_ID;
}

/**
 * The line that lets the owner have the seat freed (ADR-026, part b): the vendor's tool lists the
 * same code. TEST builds re-sign the test licence themselves, so they show none.
 */
export function seatCodeText(notice: Pick<RemovalNotice, 'sig'>): string {
  return `To free its seat, give DawaTill this code: ${removalCode(notice)}`;
}

// ---------------------------------------------------------------- kept in the ledger (sync_local)

type SyncLocalDb = ConstructorParameters<typeof SyncEngine>[0];

const NOTICES_KEY = 'removal_notices';
const ASKS_KEY = 'removal_asks';
const KEY_CHANGE_KEY = 'key_change';

async function readJsonList(db: SyncLocalDb, key: string): Promise<unknown[]> {
  const row = await db
    .selectFrom('sync_local')
    .select('value')
    .where('key', '=', key)
    .executeTakeFirst();
  if (!row) return [];
  try {
    const v = JSON.parse(row.value) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

async function writeJsonList(db: SyncLocalDb, key: string, list: unknown[]): Promise<void> {
  const value = JSON.stringify(list);
  await db
    .insertInto('sync_local')
    .values({ key, value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();
}

/**
 * The owners' removal notices this till verified, as kept (ADR-026): loaded when sync starts and
 * verified again, so a relay that stops serving one cannot lift its bound after a restart.
 */
export function savedRemovalNotices(db: SyncLocalDb): Promise<unknown[]> {
  return readJsonList(db, NOTICES_KEY);
}

/** Adds notices to the kept list in one read and one write (callers serialize: `noticeSaver`). */
export async function saveRemovalNotices(
  db: SyncLocalDb,
  notices: readonly RemovalNotice[],
): Promise<void> {
  const list = await readJsonList(db, NOTICES_KEY);
  const has = (n: RemovalNotice) =>
    list.some((x) => {
      const k = x as { deviceId?: unknown; pubKey?: unknown };
      return k.deviceId === n.deviceId && k.pubKey === n.pubKey;
    });
  const added = notices.filter((n) => !has(n));
  if (added.length === 0) return;
  await writeJsonList(db, NOTICES_KEY, [...list, ...added]);
}

/**
 * Saves notices one batch after another (each a read then a write), so two batches arriving
 * together cannot overwrite each other. The returned promise settles when that batch is kept.
 */
export function noticeSaver(db: SyncLocalDb): (notices: RemovalNotice[]) => Promise<void> {
  let queue: Promise<void> = Promise.resolve();
  return (notices) => {
    const next = queue.then(() => saveRemovalNotices(db, notices));
    queue = next.catch(() => undefined);
    return next;
  };
}

/**
 * An ask this device sent (broken or replaced), kept until its outcome is seen, so the owner's
 * removal is on the record even when the dialog was closed during the wait (ADR-026).
 */
export interface PendingRemovalAsk {
  deviceId: string;
  pubKey: string;
  reason: 'broken' | 'replaced';
  /** The owner's command context at the ask (who removed it). */
  ctx: { tenantId: string; branchId: string; deviceId: string; actorUserId: string };
  /** After this (ms) with no removal seen, it is dropped. */
  until: number;
}

export async function pendingRemovalAsks(db: SyncLocalDb): Promise<PendingRemovalAsk[]> {
  return (await readJsonList(db, ASKS_KEY)) as PendingRemovalAsk[];
}

export async function keepRemovalAsk(db: SyncLocalDb, ask: PendingRemovalAsk): Promise<void> {
  const list = (await pendingRemovalAsks(db)).filter((a) => a.deviceId !== ask.deviceId);
  await writeJsonList(db, ASKS_KEY, [...list, ask]);
}

export async function dropRemovalAsk(db: SyncLocalDb, deviceId: string): Promise<void> {
  const list = (await pendingRemovalAsks(db)).filter((a) => a.deviceId !== deviceId);
  await writeJsonList(db, ASKS_KEY, list);
}

/**
 * A key the cloud transport keeps across app starts (who holds the current sync key, #131): kept
 * in `sync_local` under `transport.<key>`.
 */
export async function readTransportState(db: SyncLocalDb, key: string): Promise<string | null> {
  const row = await db
    .selectFrom('sync_local')
    .select('value')
    .where('key', '=', `transport.${key}`)
    .executeTakeFirst();
  return row?.value ?? null;
}

export async function writeTransportState(
  db: SyncLocalDb,
  key: string,
  value: string,
): Promise<void> {
  await db
    .insertInto('sync_local')
    .values({ key: `transport.${key}`, value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();
}

/**
 * The sync key change this device owes after a removal (#128 review N15–N17, #131 review), kept
 * on disk so an app restart between the removal and the key change does not forget it:
 *  - `due`: a key change to make for the removed `devices` (`deviceId|pubKey`), with its backoff
 *    (`next`, ms), failures so far and since when (`since`, ms); dropped once the current key
 *    keeps all of them out;
 *  - `failed`: the key id when it was given up (failing for a day): the owner is told to change
 *    the key by hand, until the key id changes;
 *  - `seenRetired`: the self-retirements already taken into account (`deviceId|pubKey`).
 */
export interface KeyChangeState {
  due: {
    next: number;
    tries: number;
    since?: number;
    /** Dropped lines and busy servers in a row (backoff only, never counted). */
    drops?: number;
    devices: string[];
  } | null;
  failed: string | null;
  seenRetired: string[];
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

export async function readKeyChange(db: SyncLocalDb): Promise<KeyChangeState> {
  const [v] = (await readJsonList(db, KEY_CHANGE_KEY)) as Array<Record<string, unknown> | null>;
  const due = v?.due as Record<string, unknown> | null | undefined;
  return {
    due:
      due && Number.isFinite(due.next) && Number.isSafeInteger(due.tries)
        ? {
            next: due.next as number,
            tries: due.tries as number,
            ...(Number.isFinite(due.since) ? { since: due.since as number } : {}),
            ...(Number.isSafeInteger(due.drops) ? { drops: due.drops as number } : {}),
            devices: strings(due.devices),
          }
        : null,
    failed: typeof v?.failed === 'string' ? v.failed : null,
    seenRetired: strings(v?.seenRetired),
  };
}

export async function writeKeyChange(db: SyncLocalDb, state: KeyChangeState): Promise<void> {
  await writeJsonList(db, KEY_CHANGE_KEY, [state]);
}

/** A device's last change in this ledger (null: none). */
export async function ledgerHeadOf(db: SyncLocalDb, deviceId: string): Promise<ChainHead | null> {
  const row = await db
    .selectFrom('ops')
    .select(['seq', 'hash'])
    .where('device_id', '=', deviceId)
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row ? { seq: Number(row.seq), hash: row.hash } : null;
}
