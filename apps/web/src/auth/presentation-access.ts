import { roleCan, type Permission, type Role, type RolePermissionTable } from '@dawa/core';

const PRIVATE_LEDGER_VIEWS = new Set<Permission>(['reports.view', 'audit.view', 'backup.manage']);

/** Private ledger views wait for permissions checked after the latest committed change. */
export function canPresentPermission(
  roleTable: RolePermissionTable,
  role: Role | undefined,
  permission: Permission,
  accessCurrent: boolean,
): boolean {
  if (!role || (PRIVATE_LEDGER_VIEWS.has(permission) && !accessCurrent)) return false;
  return roleCan(roleTable, role, permission);
}
