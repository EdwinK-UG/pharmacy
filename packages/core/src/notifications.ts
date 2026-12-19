import type { LedgerDatabase } from '@dawa/db';
import {
  ALERT_TYPES,
  latestDigestSlot,
  meetsMinSeverity,
  releaseTime,
  renderAlertEmail,
  resolvePrefs,
  type AlertMessageItem,
  type AlertType,
  type EmailTransport,
  type NotificationPrefs,
  type RenderedEmail,
  type Severity,
  type StoredPrefs,
} from '@dawa/notify';
import type { Kysely } from 'kysely';
import { NotificationStateError } from './alert-guards.js';
import { shapeAlertForViewer } from './alerts.js';
import { loadRoleTable } from './authorization.js';
import type { CommandBus, CommandContext } from './command-bus.js';
import { isRole, roleCan } from './permissions.js';
import { generateUlid } from './ulid.js';

type Db = Kysely<LedgerDatabase>;

interface UserPrefs {
  rows: StoredPrefs[];
  /** HLC of the op that last set each preference row. */
  updatedHlc: Map<string, string>;
}

async function loadPrefsByUser(db: Db): Promise<Map<string, UserPrefs>> {
  const rows = await db.selectFrom('notification_prefs').selectAll().execute();
  const map = new Map<string, UserPrefs>();
  for (const r of rows) {
    const entry: UserPrefs = map.get(r.user_id) ?? { rows: [], updatedHlc: new Map() };
    entry.rows.push({
      alertType: r.alert_type as StoredPrefs['alertType'],
      prefs: JSON.parse(r.prefs_json) as NotificationPrefs,
    });
    entry.updatedHlc.set(r.alert_type, r.updated_hlc);
    map.set(r.user_id, entry);
  }
  return map;
}

/** What one user may receive: switched-off users and roles without `alerts.use` get nothing. */
export interface RecipientAccess {
  /** Active and allowed to use the notification centre (`alerts.use`). */
  eligible: boolean;
  /** May see cost values (`costs.view`). */
  canSeeCosts: boolean;
}

/**
 * Looks up what a user may receive. A ledger with no users at all is brand new (first-run set-up,
 * tests): like the command bus's bootstrap rule, nobody is restricted there. Once users exist, an
 * unknown id is not eligible and sees no costs.
 */
export type RecipientAccessLookup = (userId: string) => RecipientAccess;

export async function loadRecipientAccess(db: Db): Promise<RecipientAccessLookup> {
  const table = await loadRoleTable(db);
  const users = await db.selectFrom('users').select(['id', 'role', 'active']).execute();
  if (users.length === 0) return () => ({ eligible: true, canSeeCosts: true });
  const out = new Map<string, RecipientAccess>();
  for (const u of users) {
    const role = u.role;
    const live = u.active === 1 && isRole(role);
    out.set(u.id, {
      eligible: live && roleCan(table, role, 'alerts.use'),
      canSeeCosts: live && roleCan(table, role, 'costs.view'),
    });
  }
  return (userId) => out.get(userId) ?? { eligible: false, canSeeCosts: false };
}

/** True when this user may see cost values (`costs.view`, and switched on). */
export async function userCanSeeCosts(db: Db, userId: string): Promise<boolean> {
  return (await loadRecipientAccess(db))(userId).canSeeCosts;
}

function wantsEmail(prefs: NotificationPrefs): boolean {
  return prefs.channels.includes('email') && prefs.emailAddress !== null;
}

/**
 * The newest change among the rows that decide this alert type's preferences, as an HLC. HLCs
 * are monotonic per device even if the PC clock is wrong or later corrected, so "raised after
 * the preferences were set" is compared on HLCs only, never on wall-clock times.
 */
function prefsSince(entry: UserPrefs, type: AlertType): string {
  const times = [entry.updatedHlc.get('*'), entry.updatedHlc.get(type)].filter(
    (t): t is string => t !== undefined,
  );
  return times.sort().at(-1) ?? '';
}

/** SQLite caps bound parameters per statement (999 on older builds): look ids up in chunks. */
const LOOKUP_CHUNK = 500;

/** The subset of `alertIds` that already has an `alert` message queued or sent for this user. */
export async function coveredAlertIds(
  db: Db,
  userId: string,
  alertIds: readonly string[],
): Promise<Set<string>> {
  const covered = new Set<string>();
  for (let i = 0; i < alertIds.length; i += LOOKUP_CHUNK) {
    const chunk = alertIds.slice(i, i + LOOKUP_CHUNK);
    const rows = await db
      .selectFrom('notification_outbox_alerts')
      .select('alert_id')
      .where('user_id', '=', userId)
      .where('kind', '=', 'alert')
      .where('alert_id', 'in', chunk)
      .execute();
    for (const r of rows) covered.add(r.alert_id);
  }
  return covered;
}

/** Alerts per immediate message. Keeps every `outbox.queued` op small and bounded. */
export const MAX_ALERTS_PER_MESSAGE = 100;

const SEVERITY_ORDER: Record<string, number> = { critical: 0, warning: 1, info: 2 };

async function queueEmail(
  bus: CommandBus,
  ctx: CommandContext,
  msg: {
    userId: string;
    to: string;
    kind: 'alert' | 'digest';
    dedupeKey: string;
    alertIds: string[];
    notBeforeMs: number;
    period?: 'daily' | 'weekly';
  },
): Promise<boolean> {
  const nowMs = ctx.nowMs ?? Date.now();
  try {
    await bus.dispatch(
      {
        type: 'outbox.queued',
        payload: {
          outboxId: `ob-${generateUlid(nowMs)}`,
          userId: msg.userId,
          channel: 'email',
          toAddress: msg.to,
          kind: msg.kind,
          ...(msg.period ? { period: msg.period } : {}),
          dedupeKey: msg.dedupeKey,
          alertIds: msg.alertIds,
          notBefore: new Date(msg.notBeforeMs).toISOString(),
          createdAt: new Date(nowMs).toISOString(),
        },
      },
      ctx,
    );
    return true;
  } catch (err) {
    // Already queued (another tab or an earlier run): exactly the duplicate we must not send.
    if (err instanceof NotificationStateError) return false;
    throw err;
  }
}

type AlertRow = LedgerDatabase['alerts'];

function toMessageItem(a: AlertRow): AlertMessageItem {
  return {
    id: a.id,
    kind: a.kind as AlertType,
    severity: a.severity as Severity,
    title: a.title,
    body: a.body,
    data: JSON.parse(a.data_json) as Record<string, unknown>,
  };
}

/** Who else is in the pharmacy, for `mayQueueEmail`. */
export interface MayQueueEmailOptions {
  /**
   * The device ids on the pharmacy's current licence (the verified file), or null when there is
   * none. Used only when it lists this device too, so a licence older than this device is ignored.
   */
  licensedDeviceIds?: readonly string[] | null;
  /** Now, for a removal still in its 24-hour wait (ADR-026). */
  nowMs?: number;
}

/**
 * May this device queue e-mail (review R2-M3)? A message belongs to the device that queued it
 * first (its dedupe key names no device), and only that device ever sends it. So a device that
 * cannot send (the browser app, or a PC with no e-mail set up) queues only while it is the
 * pharmacy's only device: there its outbox is the way to send by hand (Q10, Q27). Once another
 * device is in the pharmacy, mail is queued, and so sent, only where it can be sent: a phone that
 * queued first would otherwise keep every alert e-mail and digest from the PC, unsent.
 *
 * "Another device" is one that wrote to the ledger and is still in the pharmacy: not removed or
 * retired (a `sync.device_removed` record not cancelled, ADR-026), and on the current licence
 * when there is one. So a PC restored from a backup, or set up again as a new device, still
 * queues on its own: the ops of the device it replaced do not count.
 */
export async function mayQueueEmail(
  db: Db,
  deviceId: string,
  canSend: boolean,
  opts: MayQueueEmailOptions = {},
): Promise<boolean> {
  if (canSend) return true;
  const nowMs = opts.nowMs ?? Date.now();
  const licensed =
    opts.licensedDeviceIds && opts.licensedDeviceIds.includes(deviceId)
      ? new Set(opts.licensedDeviceIds)
      : null;
  // The latest removal record per device decides (a requested removal can be cancelled).
  const removals = await db
    .selectFrom('ops')
    .select(['payload', 'hlc', 'id'])
    .where('type', '=', 'sync.device_removed')
    .orderBy('hlc')
    .orderBy('id')
    .execute();
  const removed = new Set<string>();
  for (const r of removals) {
    let p: { deviceId?: unknown; stage?: unknown; removedAt?: unknown };
    try {
      p = JSON.parse(r.payload) as typeof p;
    } catch {
      continue;
    }
    if (typeof p.deviceId !== 'string') continue;
    const waiting =
      p.stage === 'requested' &&
      typeof p.removedAt === 'string' &&
      !(Date.parse(p.removedAt) <= nowMs);
    if (p.stage === 'cancelled' || waiting) removed.delete(p.deviceId);
    else removed.add(p.deviceId);
  }
  // Each device that wrote, one index seek apiece on (device_id, seq).
  let after: string | null = null;
  for (;;) {
    let q = db.selectFrom('ops').select('device_id').orderBy('device_id').limit(1);
    if (after !== null) q = q.where('device_id', '>', after);
    const row = await q.executeTakeFirst();
    if (!row) return true;
    after = row.device_id;
    if (after === deviceId || removed.has(after)) continue;
    if (licensed && !licensed.has(after)) continue;
    return false;
  }
}

/**
 * Queues e-mail for the open alerts each user has not been told about yet, per preferences:
 * channel, immediate delivery, minimum severity and quiet hours (a message in quiet hours waits
 * for them to end). Alerts that came up together reach a user as one grouped message.
 *
 * The queue is DERIVED FROM STORED STATE, not from what the evaluator just raised: an open alert
 * (its current id, new or escalated) with no `alert` outbox row for that user is still owed. So a
 * power cut or error between raising an alert and queueing its e-mail loses nothing; the next
 * pass queues it. Only alerts raised after the user's preferences were last set are considered,
 * so turning e-mail on does not mail the whole backlog. Users on a digest are covered by
 * `queueDueDigests`. Without a saved preference nobody is e-mailed (opt-in).
 */
export async function queueImmediateNotifications(
  db: Db,
  bus: CommandBus,
  ctx: CommandContext,
): Promise<{ queued: number }> {
  const nowMs = ctx.nowMs ?? Date.now();
  const byUser = await loadPrefsByUser(db);
  if (byUser.size === 0) return { queued: 0 };
  const access = await loadRecipientAccess(db);
  const open = await db.selectFrom('alerts').selectAll().where('status', '=', 'open').execute();
  if (open.length === 0) return { queued: 0 };

  let queued = 0;
  for (const [userId, entry] of byUser) {
    // A user who is switched off, or whose role lacks `alerts.use`, is not mailed.
    if (!access(userId).eligible) continue;
    const wanted = open.filter((a) => {
      const type = a.kind as AlertType;
      const prefs = resolvePrefs(entry.rows, type);
      return (
        wantsEmail(prefs) &&
        prefs.delivery === 'immediate' &&
        meetsMinSeverity(prefs, a.severity as Severity) &&
        a.raised_hlc >= prefsSince(entry, type)
      );
    });
    if (wanted.length === 0) continue;

    // Which of these alert ids already have a message? An indexed lookup by alert id (no wall-
    // clock window, so a long history or a PC clock that jumped cannot hide a sent message).
    const covered = await coveredAlertIds(
      db,
      userId,
      wanted.map((a) => a.id),
    );
    const owed = wanted.filter((a) => !covered.has(a.id));

    // group by when (quiet hours) and where (a per-type address) the message goes
    const groups = new Map<string, { at: number; to: string; alerts: AlertRow[] }>();
    for (const a of owed) {
      const prefs = resolvePrefs(entry.rows, a.kind as AlertType);
      const at = releaseTime(prefs, a.severity as Severity, nowMs);
      const to = prefs.emailAddress ?? '';
      const key = `${String(at)}|${to}`;
      const g = groups.get(key) ?? { at, to, alerts: [] };
      g.alerts.push(a);
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      g.alerts.sort(
        (x, y) =>
          (SEVERITY_ORDER[x.severity] ?? 3) - (SEVERITY_ORDER[y.severity] ?? 3) ||
          x.id.localeCompare(y.id),
      );
      for (let i = 0; i < g.alerts.length; i += MAX_ALERTS_PER_MESSAGE) {
        const ids = g.alerts.slice(i, i + MAX_ALERTS_PER_MESSAGE).map((a) => a.id);
        const first = [...ids].sort()[0] ?? '';
        const ok = await queueEmail(bus, ctx, {
          userId,
          to: g.to,
          kind: 'alert',
          dedupeKey: `imm:${userId}:email:${first}`,
          alertIds: ids,
          notBeforeMs: g.at,
        });
        if (ok) queued += 1;
      }
    }
  }
  return { queued };
}

/** The open alerts a user's digest of this cadence lists: subscribed types, at or above min severity. */
async function digestAlerts(
  db: Db,
  rows: readonly StoredPrefs[],
  mode: 'daily' | 'weekly',
): Promise<AlertRow[]> {
  const types = ALERT_TYPES.filter((t) => {
    const p = resolvePrefs(rows, t);
    return wantsEmail(p) && p.delivery === mode;
  });
  if (types.length === 0) return [];
  const open = await db
    .selectFrom('alerts')
    .selectAll()
    .where('status', '=', 'open')
    .where('kind', 'in', types)
    .execute();
  return open.filter((a) =>
    meetsMinSeverity(resolvePrefs(rows, a.kind as AlertType), a.severity as Severity),
  );
}

/**
 * Queues each user's daily / weekly digest once per period (the period is part of the dedupe
 * key). The message lists the alerts that are open when it is delivered, so it is never empty or
 * stale; no open alerts means none is queued.
 */
export async function queueDueDigests(
  db: Db,
  bus: CommandBus,
  ctx: CommandContext,
): Promise<{ queued: number }> {
  const nowMs = ctx.nowMs ?? Date.now();
  const byUser = await loadPrefsByUser(db);
  const access = await loadRecipientAccess(db);
  let queued = 0;
  for (const [userId, entry] of byUser) {
    if (!access(userId).eligible) continue;
    for (const mode of ['daily', 'weekly'] as const) {
      const first = ALERT_TYPES.find((t) => {
        const p = resolvePrefs(entry.rows, t);
        return wantsEmail(p) && p.delivery === mode;
      });
      if (!first) continue;
      const slotPrefs = resolvePrefs(entry.rows, first);
      const slot = latestDigestSlot(slotPrefs, mode, nowMs);
      if (slot.dueAtMs > nowMs) continue;
      const dedupeKey = `digest:${userId}:${slot.key}`;
      const exists = await db
        .selectFrom('notification_outbox')
        .select('id')
        .where('dedupe_key', '=', dedupeKey)
        .executeTakeFirst();
      if (exists) continue;
      if ((await digestAlerts(db, entry.rows, mode)).length === 0) continue;
      const ok = await queueEmail(bus, ctx, {
        userId,
        to: slotPrefs.emailAddress ?? '',
        kind: 'digest',
        period: mode,
        dedupeKey,
        alertIds: [],
        notBeforeMs: releaseTime(slotPrefs, 'info', nowMs),
      });
      if (ok) queued += 1;
    }
  }
  return { queued };
}

export interface OutboxMessageRef {
  user_id: string;
  kind: string;
  period: string | null;
  alert_ids_json: string;
}

export interface RenderedOutboxMessage extends RenderedEmail {
  itemCount: number;
}

/**
 * Renders a queued message from the CURRENT alert rows. An `alert` message lists the alerts it
 * was queued for that are still open; a digest lists the user's open alerts. Returns null when
 * nothing is left to report (everything was resolved or dismissed in the meantime).
 */
export async function renderOutboxMessage(
  db: Db,
  msg: OutboxMessageRef,
  opts: { pharmacyName: string; nowMs: number; showCosts?: boolean },
): Promise<RenderedOutboxMessage | null> {
  let alerts: AlertRow[];
  if (msg.kind === 'digest') {
    const entry = (await loadPrefsByUser(db)).get(msg.user_id);
    alerts = entry
      ? await digestAlerts(db, entry.rows, msg.period === 'weekly' ? 'weekly' : 'daily')
      : [];
  } else {
    const ids = JSON.parse(msg.alert_ids_json) as string[];
    alerts =
      ids.length === 0
        ? []
        : await db
            .selectFrom('alerts')
            .selectAll()
            .where('id', 'in', ids)
            .where('status', '=', 'open')
            .execute();
  }
  if (alerts.length === 0) return null;
  const email = renderAlertEmail({
    pharmacyName: opts.pharmacyName,
    kind: msg.kind === 'digest' ? 'digest' : 'alert',
    ...(msg.kind === 'digest'
      ? { period: msg.period === 'weekly' ? ('weekly' as const) : ('daily' as const) }
      : {}),
    items: alerts.map(toMessageItem),
    nowMs: opts.nowMs,
    showCosts: opts.showCosts ?? false,
  });
  return { ...email, itemCount: alerts.length };
}

export const MAX_DELIVERY_ATTEMPTS = 5;

export interface DeliveryReport {
  sent: number;
  /** Failed this time but will be retried later. */
  retrying: number;
  /** Gave up after the maximum number of attempts. */
  failed: number;
  /** Dropped because nothing was left to report by the time it was due. */
  cancelled: number;
  /** Queued messages this device could not try (no SMTP here, or not yet due). */
  waiting: number;
  /** Set when the transport cannot send at all (the PWA, or SMTP not set up). */
  unavailableReason: string | null;
}

/** 5 min, 10 min, 20 min … capped at 6 h. */
export function retryDelayMs(attempts: number): number {
  return Math.min(5 * 60_000 * 2 ** Math.max(0, attempts - 1), 6 * 3_600_000);
}

/**
 * Sends the messages this device queued, once they are due. Each outcome is a ledger op, so the
 * outbox always shows what happened. Offline or failing SMTP never loses a message: it stays
 * queued and is retried with back-off.
 */
export async function deliverDueOutbox(
  db: Db,
  bus: CommandBus,
  ctx: CommandContext,
  transport: EmailTransport,
  opts: { pharmacyName: string; limit?: number },
): Promise<DeliveryReport> {
  const nowMs = ctx.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const report: DeliveryReport = {
    sent: 0,
    retrying: 0,
    failed: 0,
    cancelled: 0,
    waiting: 0,
    unavailableReason: null,
  };
  const mine = () =>
    db
      .selectFrom('notification_outbox')
      .selectAll()
      .where('status', '=', 'queued')
      .where('channel', '=', 'email')
      .where('device_id', '=', ctx.deviceId);

  const status = await transport.status();
  if (!status.available) {
    report.unavailableReason = status.reason ?? 'E-mail delivery is not available on this device';
  }
  // Where this device can send, a batch is bounded and every row in it leaves the due set (sent,
  // cancelled, failed, or pushed back by retry back-off), so the next pass reaches the rest.
  // Where it cannot send (the PWA), nothing leaves the due set except by cancelling, so a limit
  // would let 20 live rows hide every stale one behind them: check ALL due rows.
  const access = await loadRecipientAccess(db);
  let step = 0;
  // Messages queued for someone who has since been switched off, or lost `alerts.use`, are
  // cancelled whether or not they are due yet (cancelling sends nothing, so it works anywhere).
  const pending = await mine().execute();
  for (const row of pending) {
    if (access(row.user_id).eligible) continue;
    await bus.dispatch(
      {
        type: 'outbox.status_changed',
        payload: {
          outboxId: row.id,
          status: 'cancelled',
          attempts: row.attempts,
          error: 'No longer applies: the recipient is switched off or cannot use alerts',
          at: new Date(nowMs + step).toISOString(),
        },
      },
      { ...ctx, nowMs: nowMs + step++ },
    );
    report.cancelled += 1;
  }
  const dueQuery = mine().where('not_before', '<=', nowIso).orderBy('not_before', 'asc');
  const due = await (status.available ? dueQuery.limit(opts.limit ?? 20) : dueQuery).execute();
  for (const row of due) {
    const rendered = await renderOutboxMessage(db, row, {
      pharmacyName: opts.pharmacyName,
      nowMs,
      showCosts: access(row.user_id).canSeeCosts,
    });
    if (!rendered) {
      // Everything it was about has since been resolved or dismissed: do not send stale news.
      // Cancelling sends nothing, so it is done even where this device cannot send mail.
      await bus.dispatch(
        {
          type: 'outbox.status_changed',
          payload: {
            outboxId: row.id,
            status: 'cancelled',
            attempts: row.attempts,
            error: 'No longer applies: nothing left to report',
            at: new Date(nowMs + step).toISOString(),
          },
        },
        { ...ctx, nowMs: nowMs + step++ },
      );
      report.cancelled += 1;
      continue;
    }
    if (!status.available) continue; // waits, with no op churn
    const result = await transport.send({
      to: row.to_address,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
    const attempts = row.attempts + 1;
    const at = new Date(nowMs + step).toISOString();
    const stepCtx = { ...ctx, nowMs: nowMs + step++ };
    if (result.ok) {
      await bus.dispatch(
        {
          type: 'outbox.status_changed',
          payload: { outboxId: row.id, status: 'sent', attempts, error: null, at },
        },
        stepCtx,
      );
      report.sent += 1;
    } else if (attempts >= MAX_DELIVERY_ATTEMPTS) {
      await bus.dispatch(
        {
          type: 'outbox.status_changed',
          payload: { outboxId: row.id, status: 'failed', attempts, error: result.error, at },
        },
        stepCtx,
      );
      report.failed += 1;
    } else {
      await bus.dispatch(
        {
          type: 'outbox.status_changed',
          payload: {
            outboxId: row.id,
            status: 'queued',
            attempts,
            error: result.error,
            notBefore: new Date(nowMs + retryDelayMs(attempts)).toISOString(),
            at,
          },
        },
        stepCtx,
      );
      report.retrying += 1;
    }
  }
  report.waiting = (await mine().execute()).length;
  return report;
}

/** Puts a failed (or waiting) message back in the queue for another try. */
export async function requeueOutboxMessage(
  bus: CommandBus,
  ctx: CommandContext,
  outboxId: string,
): Promise<void> {
  const nowIso = new Date(ctx.nowMs ?? Date.now()).toISOString();
  await bus.dispatch(
    {
      type: 'outbox.status_changed',
      payload: {
        outboxId,
        status: 'queued',
        attempts: 0,
        error: null,
        notBefore: nowIso,
        at: nowIso,
      },
    },
    ctx,
  );
}

/** For the PWA: the owner sent the message from their own mail app (mailto / download). */
export async function markOutboxSentManually(
  bus: CommandBus,
  ctx: CommandContext,
  outboxId: string,
): Promise<void> {
  const nowIso = new Date(ctx.nowMs ?? Date.now()).toISOString();
  await bus.dispatch(
    {
      type: 'outbox.status_changed',
      payload: {
        outboxId,
        status: 'sent',
        attempts: 0,
        error: 'Sent manually by the user',
        at: nowIso,
      },
    },
    ctx,
  );
}

// ---------------------------------------------------------------------------------------------
// Notification centre (in-app, always on)
// ---------------------------------------------------------------------------------------------

export interface CentreAlert {
  dedupeKey: string;
  id: string;
  kind: 'expiry' | 'low_stock' | 'backup';
  severity: Severity;
  tier: number;
  status: 'open' | 'dismissed' | 'resolved';
  title: string;
  body: string;
  data: Record<string, unknown>;
  productId: string | null;
  batchId: string | null;
  raisedAt: string;
  read: boolean;
}

const SEV_RANK: Record<string, number> = { critical: 0, warning: 1, info: 2 };

/** Open alerts (most urgent first) with this user's read state. */
export async function loadNotificationCentre(
  db: Db,
  userId: string,
  opts: { includeDismissed?: boolean } = {},
): Promise<CentreAlert[]> {
  const statuses = opts.includeDismissed ? ['open', 'dismissed'] : ['open'];
  const canSeeCosts = await userCanSeeCosts(db, userId);
  const rows = await db
    .selectFrom('alerts as a')
    .leftJoin('alert_reads as r', (j) =>
      j.onRef('r.alert_id', '=', 'a.id').on('r.user_id', '=', userId),
    )
    .select([
      'a.dedupe_key',
      'a.id',
      'a.kind',
      'a.severity',
      'a.tier',
      'a.status',
      'a.title',
      'a.body',
      'a.data_json',
      'a.product_id',
      'a.batch_id',
      'a.raised_at',
      'r.read_at',
    ])
    .where('a.status', 'in', statuses)
    .execute();
  return rows
    .map((r) => ({
      dedupeKey: r.dedupe_key,
      id: r.id,
      kind: r.kind as CentreAlert['kind'],
      severity: r.severity as Severity,
      tier: r.tier,
      status: r.status as CentreAlert['status'],
      title: r.title,
      ...shapeAlertForViewer(
        r.body,
        JSON.parse(r.data_json) as Record<string, unknown>,
        canSeeCosts,
      ),
      productId: r.product_id,
      batchId: r.batch_id,
      raisedAt: r.raised_at,
      read: r.read_at !== null,
    }))
    .sort(
      (a, b) =>
        (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3) ||
        b.raisedAt.localeCompare(a.raisedAt),
    );
}

export async function markAlertsRead(
  bus: CommandBus,
  ctx: CommandContext,
  userId: string,
  alertIds: readonly string[],
): Promise<void> {
  if (alertIds.length === 0) return;
  await bus.dispatch(
    {
      type: 'alert.read',
      payload: {
        alertIds: [...alertIds],
        userId,
        readAt: new Date(ctx.nowMs ?? Date.now()).toISOString(),
      },
    },
    ctx,
  );
}

export async function dismissAlert(
  bus: CommandBus,
  ctx: CommandContext,
  userId: string,
  dedupeKey: string,
): Promise<void> {
  await bus.dispatch(
    {
      type: 'alert.dismissed',
      payload: {
        dedupeKey,
        userId,
        dismissedAt: new Date(ctx.nowMs ?? Date.now()).toISOString(),
      },
    },
    ctx,
  );
}
