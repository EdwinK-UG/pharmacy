import {
  deliverDueOutbox,
  loadNotificationCentre,
  queueDueDigests,
  queueImmediateNotifications,
  runAlertEvaluation,
  type CommandContext,
  type DeliveryReport,
} from '@dawa/core';
import { getAppLedger } from '../db/client.js';
import { getActiveTenantIdentity } from '../tenant.js';
import { getEmailTransport } from './transport.js';
import { CURRENT_USER_ID } from './user.js';

export interface AlertsCycleResult {
  raised: number;
  resolved: number;
  queuedEmails: number;
  delivery: DeliveryReport;
  unread: number;
  at: string;
}

let chain: Promise<unknown> = Promise.resolve();

/**
 * One pass of the alerts engine: compare stock with the stored alerts and record the changes
 * (ledger ops), queue e-mail per each user's preferences, then try to deliver what is due.
 * Runs offline; passes are serialised so overlapping triggers cannot interleave.
 */
export function runAlertsCycle(): Promise<AlertsCycleResult> {
  const run = chain.then(async (): Promise<AlertsCycleResult> => {
    const { db, bus, deviceId } = await getAppLedger();
    const ctx = (): CommandContext => ({
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId,
      actorUserId: 'usr-system',
      nowMs: Date.now(),
    });
    const pharmacyName = getActiveTenantIdentity().tradingName;
    const evaluation = await runAlertEvaluation(db, bus, ctx());
    // Mail is queued from what is STORED (not from this pass's list), so a crash between the
    // alert and its e-mail loses nothing: the next pass queues what is still owed.
    const imm = await queueImmediateNotifications(db, bus, ctx());
    const dig = await queueDueDigests(db, bus, ctx());
    const delivery = await deliverDueOutbox(db, bus, ctx(), getEmailTransport(), {
      pharmacyName,
    });
    const centre = await loadNotificationCentre(db, CURRENT_USER_ID);
    return {
      raised: evaluation.raised.length,
      resolved: evaluation.resolved.length,
      queuedEmails: imm.queued + dig.queued,
      delivery,
      unread: centre.filter((a) => !a.read).length,
      at: new Date().toISOString(),
    };
  });
  chain = run.catch(() => undefined);
  return run;
}
