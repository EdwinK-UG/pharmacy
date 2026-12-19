import { resolveRolePermissions } from '@dawa/core';
import { describe, expect, it } from 'vitest';
import { canPresentPermission } from './presentation-access.js';

describe('permissions for private ledger views', () => {
  const roleTable = resolveRolePermissions(undefined);

  it.each(['reports.view', 'audit.view', 'backup.manage'] as const)(
    'closes %s while a committed permission change is unchecked',
    (permission) => {
      expect(canPresentPermission(roleTable, 'owner', permission, false)).toBe(false);
      expect(canPresentPermission(roleTable, 'owner', permission, true)).toBe(true);
      expect(canPresentPermission(roleTable, undefined, permission, true)).toBe(false);
    },
  );

  it('leaves routine Sell presentation permissions available during verification', () => {
    expect(canPresentPermission(roleTable, 'cashier', 'sale.create', false)).toBe(true);
  });
});
