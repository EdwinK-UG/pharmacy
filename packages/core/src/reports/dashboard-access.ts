import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { loadRoleTable, loadUser } from '../authorization.js';
import { roleCan } from '../permissions.js';

export type DashboardAccess =
  | { canView: false }
  | {
      canView: true;
      canViewAudit: boolean;
      canManageBackup: boolean;
      lastBackup: { destination: string; last_at: string } | undefined;
    };

/** Checks current permissions and reads permitted backup metadata from the same ledger snapshot. */
export async function readDashboardAccess(
  db: Kysely<LedgerDatabase>,
  actorUserId: string,
): Promise<DashboardAccess> {
  return db.transaction().execute(async (trx) => {
    const actor = await loadUser(trx, actorUserId);
    if (!actor?.active) return { canView: false };
    const table = await loadRoleTable(trx);
    if (!roleCan(table, actor.role, 'reports.view')) return { canView: false };
    const canManageBackup = roleCan(table, actor.role, 'backup.manage');
    const lastBackup = canManageBackup
      ? await trx
          .selectFrom('backup_status')
          .select(['destination', 'last_at'])
          .where('destination', 'in', ['file', 'gdrive'])
          .orderBy('last_at', 'desc')
          .orderBy('destination')
          .limit(1)
          .executeTakeFirst()
      : undefined;
    return {
      canView: true,
      canViewAudit: roleCan(table, actor.role, 'audit.view'),
      canManageBackup,
      lastBackup,
    };
  });
}
