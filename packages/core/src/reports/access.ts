import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { loadRoleTable, loadUser, PermissionDeniedError } from '../authorization.js';
import { PERMISSION_LABELS, roleCan, type Permission } from '../permissions.js';

/**
 * Who may read the business reports (M13, PLAN §11.4, Q65).
 *
 * Reports are read-only and emit no ops, so the command bus is not involved; the check lives here
 * in the core so a UI change cannot widen it.
 *
 * - `reports.view` opens the reports at all.
 * - `costs.view` shows batch costs, gross profit and margin. Without it the cost and profit
 *   columns are `null` (never zero, so nobody mistakes a hidden number for a real one), and the
 *   reports that are about cost by nature (supplier price history) refuse.
 *
 * A brand-new ledger with no users is open, as the command bus and the data export are
 * (ADR-009 §4).
 */
export interface ReportAccess {
  canView: boolean;
  canViewCosts: boolean;
}

const OPEN: ReportAccess = { canView: true, canViewCosts: true };

export async function resolveReportAccess(
  db: Kysely<LedgerDatabase>,
  actorUserId: string | null | undefined,
): Promise<ReportAccess> {
  return db.transaction().execute(async (trx) => {
    const anyUser = await trx.selectFrom('users').select('id').limit(1).executeTakeFirst();
    if (!anyUser) return OPEN;
    const actor = actorUserId ? await loadUser(trx, actorUserId) : null;
    if (!actor?.active) return { canView: false, canViewCosts: false };
    const table = await loadRoleTable(trx);
    return {
      canView: roleCan(table, actor.role, 'reports.view'),
      canViewCosts: roleCan(table, actor.role, 'costs.view'),
    };
  });
}

function denied(permission: Permission, actorKnown: boolean): PermissionDeniedError {
  return new PermissionDeniedError(
    actorKnown ? 'denied' : 'unknown_actor',
    actorKnown
      ? `You are not allowed to: ${PERMISSION_LABELS[permission]}`
      : 'Sign in to open the reports',
    permission,
  );
}

/** Throws unless the actor may open reports. Returns whether they may also see costs. */
export async function requireReportAccess(
  db: Kysely<LedgerDatabase>,
  actorUserId: string | null | undefined,
): Promise<ReportAccess> {
  const access = await resolveReportAccess(db, actorUserId);
  if (!access.canView) throw denied('reports.view', actorUserId != null);
  return access;
}

/** Like `requireReportAccess`, for a report that is nothing without costs. */
export async function requireCostAccess(
  db: Kysely<LedgerDatabase>,
  actorUserId: string | null | undefined,
): Promise<ReportAccess> {
  const access = await requireReportAccess(db, actorUserId);
  if (!access.canViewCosts) throw denied('costs.view', true);
  return access;
}
