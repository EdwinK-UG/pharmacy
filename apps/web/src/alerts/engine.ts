import {
  deliverDueOutbox,
  loadNotificationCentre,
  mayQueueEmail,
  queueDueDigests,
  queueImmediateNotifications,
  runAlertEvaluation,
  SYSTEM_PRINCIPAL_ID,
  type AlertPassMark,
  type CommandContext,
  type DeliveryReport,
} from '@dawa/core';
import { getAppLedger } from '../db/client.js';
import { getCurrentUser } from '../auth/session.js';
import { getActiveTenantIdentity } from '../tenant.js';
import { getEmailTransport } from './transport.js';

export interface AlertsCycleResult {
  raised: number;
  resolved: number;
  queuedEmails: number;
  delivery: DeliveryReport;
  unread: number;
  at: string;
  /** False when a pass after a change found nothing to do (see `quiet`): the numbers are as before. */
  changed: boolean;
}

/**
 * `full`: look at the whole shelf (at start-up, on the timer, on reconnect, when asked).
 * `since-last`: look only at what changed since the last pass; after a sale, the products it
 * moved. The core falls back to a full pass when anything else changed or there is no last pass.
 */
export type AlertsCycleMode = 'full' | 'since-last';

const NOTHING_DELIVERED: DeliveryReport = {
  sent: 0,
  retrying: 0,
  failed: 0,
  cancelled: 0,
  waiting: 0,
  unavailableReason: null,
};

let chain: Promise<unknown> = Promise.resolve();
/** Where the last pass began reading the ledger. */
let lastMark: AlertPassMark | null = null;
/** The last unread count, and whose it is. */
let lastCount: { userId: string | null; unread: number } | null = null;
/**
 * A cycle stopped after its evaluation (mail, digests, delivery or the count threw): the next pass
 * must finish that work even when it finds nothing new (PR #172 review), not wait for the timer.
 */
let mailOwed = false;

/**
 * One pass of the alerts engine: compare stock with the stored alerts and record the changes
 * (ledger ops), queue e-mail per each user's preferences, then try to deliver what is due.
 * Runs offline; passes are serialised so overlapping triggers cannot interleave.
 *
 * A `since-last` pass after a sale that changed no alert stops after the evaluation (R1-P3): no
 * mail is owed and the unread count is unchanged. Queueing, digests and delivery still run on
 * every other pass, including the full one on the timer.
 */
export function runAlertsCycle(mode: AlertsCycleMode = 'full'): Promise<AlertsCycleResult> {
  const run = chain.then(async (): Promise<AlertsCycleResult> => {
    const { db, bus, deviceId } = await getAppLedger();
    const ctx = (): CommandContext => ({
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId,
      // Alerts and e-mail are background upkeep: they run as the reserved system principal so they
      // keep working while the till is locked (core accepts it only for alert/outbox ops).
      actorUserId: SYSTEM_PRINCIPAL_ID,
      nowMs: Date.now(),
    });
    const pharmacyName = getActiveTenantIdentity().tradingName;
    const evaluation = await runAlertEvaluation(
      db,
      bus,
      ctx(),
      mode === 'since-last' ? { since: lastMark } : {},
    );
    lastMark = evaluation.mark;
    const me = getCurrentUser();
    const userId = me?.id ?? null;
    if (evaluation.quiet && !mailOwed && lastCount?.userId === userId) {
      return {
        raised: 0,
        resolved: 0,
        queuedEmails: 0,
        delivery: NOTHING_DELIVERED,
        unread: lastCount.unread,
        at: new Date().toISOString(),
        changed: false,
      };
    }
    // Mail is queued from what is STORED (not from this pass's list), so a crash between the
    // alert and its e-mail loses nothing: the next pass queues what is still owed.
    mailOwed = true;
    // Only a device that can send queues mail, unless it is the pharmacy's only device (R2-M3).
    const transport = getEmailTransport();
    // Only devices still in the pharmacy count: those on the licence, not removed (ADR-026).
    const licence = (await bus.readLicence())?.licence ?? null;
    const queueHere = await mayQueueEmail(db, deviceId, (await transport.status()).available, {
      licensedDeviceIds: licence ? licence.devices.map((d) => d.deviceId) : null,
    });
    const imm = queueHere ? await queueImmediateNotifications(db, bus, ctx()) : { queued: 0 };
    const dig = queueHere ? await queueDueDigests(db, bus, ctx()) : { queued: 0 };
    const delivery = await deliverDueOutbox(db, bus, ctx(), transport, {
      pharmacyName,
    });
    // Unread counts are per person: with nobody signed in there is nobody to count for.
    const centre = me ? await loadNotificationCentre(db, me.id) : [];
    const unread = centre.filter((a) => !a.read).length;
    lastCount = { userId, unread };
    mailOwed = false;
    return {
      raised: evaluation.raised.length,
      resolved: evaluation.resolved.length,
      queuedEmails: imm.queued + dig.queued,
      delivery,
      unread,
      at: new Date().toISOString(),
      changed: true,
    };
  });
  chain = run.catch(() => undefined);
  return run;
}
