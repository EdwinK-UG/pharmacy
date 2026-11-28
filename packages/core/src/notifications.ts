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
  type Severity,
  type StoredPrefs,
} from '@dawa/notify';
import type { Kysely } from 'kysely';
import { NotificationStateError } from './alert-guards.js';
import type { RaisedAlert } from './alerts.js';
import type { CommandBus, CommandContext } from './command-bus.js';
import { generateUlid } from './ulid.js';

type Db = Kysely<LedgerDatabase>;

async function loadPrefsByUser(db: Db): Promise<Map<string, StoredPrefs[]>> {
  const rows = await db.selectFrom('notification_prefs').selectAll().execute();
  const map = new Map<string, StoredPrefs[]>();
  for (const r of rows) {
    const list = map.get(r.user_id) ?? [];
    list.push({
      alertType: r.alert_type as StoredPrefs['alertType'],
      prefs: JSON.parse(r.prefs_json) as NotificationPrefs,
    });
    map.set(r.user_id, list);
  }
  return map;
}

function wantsEmail(prefs: NotificationPrefs): boolean {
  return prefs.channels.includes('email') && prefs.emailAddress !== null;
}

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
    items: AlertMessageItem[];
    pharmacyName: string;
  },
): Promise<boolean> {
  const nowMs = ctx.nowMs ?? Date.now();
  const email = renderAlertEmail({
    pharmacyName: msg.pharmacyName,
    kind: msg.kind,
    ...(msg.period ? { period: msg.period } : {}),
    items: msg.items,
    nowMs,
  });
  try {
    await bus.dispatch(
      {
        type: 'outbox.queued',
        payload: {
          outboxId: `ob-${generateUlid(nowMs)}`,
          userId: msg.userId,
          channel: 'email',
          toAddress: msg.to,
          subject: email.subject,
          bodyText: email.text,
          bodyHtml: email.html,
          kind: msg.kind,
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

function toMessageItem(r: RaisedAlert): AlertMessageItem {
  return {
    id: r.alertId,
    kind: r.desired.kind === 'expiry' ? 'expiry' : 'low_stock',
    severity: r.desired.severity,
    title: r.desired.title,
    body: r.desired.body,
    data: r.desired.data,
  };
}

/**
 * Queues e-mail for newly raised or escalated alerts, per user preferences: channel, immediate
 * delivery, minimum severity and quiet hours (a message in quiet hours waits for them to end).
 * Alerts raised together reach a user as ONE grouped message. Users on a digest are not mailed
 * here; `queueDueDigests` covers them. Without any saved preference nobody is e-mailed (opt-in).
 */
export async function queueImmediateNotifications(
  db: Db,
  bus: CommandBus,
  ctx: CommandContext,
  raised: readonly RaisedAlert[],
  opts: { pharmacyName: string },
): Promise<{ queued: number }> {
  if (raised.length === 0) return { queued: 0 };
  const nowMs = ctx.nowMs ?? Date.now();
  const byUser = await loadPrefsByUser(db);
  let queued = 0;
  for (const [userId, rows] of byUser) {
    // group by release time so quiet hours (and the critical exception) apply per alert
    const groups = new Map<number, { to: string; items: RaisedAlert[] }>();
    for (const r of raised) {
      const type: AlertType = r.desired.kind;
      const prefs = resolvePrefs(rows, type);
      if (!wantsEmail(prefs) || prefs.delivery !== 'immediate') continue;
      if (!meetsMinSeverity(prefs, r.desired.severity)) continue;
      const at = releaseTime(prefs, r.desired.severity, nowMs);
      const g = groups.get(at) ?? { to: prefs.emailAddress ?? '', items: [] };
      g.items.push(r);
      groups.set(at, g);
    }
    for (const [at, g] of groups) {
      const ids = g.items.map((i) => i.alertId).sort();
      const ok = await queueEmail(bus, ctx, {
        userId,
        to: g.to,
        kind: 'alert',
        dedupeKey: `imm:${userId}:email:${ids[0] ?? ''}`,
        alertIds: ids,
        notBeforeMs: at,
        items: g.items.map(toMessageItem),
        pharmacyName: opts.pharmacyName,
      });
      if (ok) queued += 1;
    }
  }
  return { queued };
}

/**
 * Queues each user's daily / weekly digest once per period (the period is part of the dedupe
 * key), listing the alerts that are open now. No open alerts means no message.
 */
export async function queueDueDigests(
  db: Db,
  bus: CommandBus,
  ctx: CommandContext,
  opts: { pharmacyName: string },
): Promise<{ queued: number }> {
  const nowMs = ctx.nowMs ?? Date.now();
  const byUser = await loadPrefsByUser(db);
  let queued = 0;
  for (const [userId, rows] of byUser) {
    for (const mode of ['daily', 'weekly'] as const) {
      const types = ALERT_TYPES.filter((t) => {
        const p = resolvePrefs(rows, t);
        return wantsEmail(p) && p.delivery === mode;
      });
      const first = types[0];
      if (!first) continue;
      const slotPrefs = resolvePrefs(rows, first);
      const slot = latestDigestSlot(slotPrefs, mode, nowMs);
      if (slot.dueAtMs > nowMs) continue;
      const dedupeKey = `digest:${userId}:${slot.key}`;
      const exists = await db
        .selectFrom('notification_outbox')
        .select('id')
        .where('dedupe_key', '=', dedupeKey)
        .executeTakeFirst();
      if (exists) continue;

      const open = await db
        .selectFrom('alerts')
        .selectAll()
        .where('status', '=', 'open')
        .where('kind', 'in', types)
        .execute();
      const items: AlertMessageItem[] = open
        .filter((a) =>
          meetsMinSeverity(resolvePrefs(rows, a.kind as AlertType), a.severity as Severity),
        )
        .map((a) => ({
          id: a.id,
          kind: a.kind as AlertType,
          severity: a.severity as Severity,
          title: a.title,
          body: a.body,
          data: JSON.parse(a.data_json) as Record<string, unknown>,
        }));
      if (items.length === 0) continue;
      const ok = await queueEmail(bus, ctx, {
        userId,
        to: slotPrefs.emailAddress ?? '',
        kind: 'digest',
        period: mode,
        dedupeKey,
        alertIds: items.map((i) => i.id).sort(),
        notBeforeMs: releaseTime(slotPrefs, 'info', nowMs),
        items,
        pharmacyName: opts.pharmacyName,
      });
      if (ok) queued += 1;
    }
  }
  return { queued };
}

export const MAX_DELIVERY_ATTEMPTS = 5;

export interface DeliveryReport {
  sent: number;
  /** Failed this time but will be retried later. */
  retrying: number;
  /** Gave up after the maximum number of attempts. */
  failed: number;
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
  opts: { limit?: number } = {},
): Promise<DeliveryReport> {
  const nowMs = ctx.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const report: DeliveryReport = {
    sent: 0,
    retrying: 0,
    failed: 0,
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
    report.waiting = (await mine().execute()).length;
    return report;
  }
  const due = await mine()
    .where('not_before', '<=', nowIso)
    .orderBy('not_before', 'asc')
    .limit(opts.limit ?? 20)
    .execute();
  let step = 0;
  for (const row of due) {
    const result = await transport.send({
      to: row.to_address,
      subject: row.subject,
      text: row.body_text,
      html: row.body_html,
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
  kind: 'expiry' | 'low_stock';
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
      body: r.body,
      data: JSON.parse(r.data_json) as Record<string, unknown>,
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
