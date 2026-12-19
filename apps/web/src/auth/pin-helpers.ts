import { roleCan, type RolePermissionTable, type SignInUser } from '@dawa/core';

/**
 * Who may type their password to set `user`'s PIN on this till: the person themselves (with a
 * password), then anyone who may manage users (an owner's PIN needs an owner).
 */
export function pinHelpersFor(
  user: SignInUser,
  everyone: readonly SignInUser[],
  table: RolePermissionTable | null,
): SignInUser[] {
  const self = user.hasPassword ? [user] : [];
  if (!table) return self;
  const others = everyone.filter(
    (u) =>
      u.id !== user.id &&
      u.active &&
      u.hasPassword &&
      roleCan(table, u.role, 'users.manage') &&
      (user.role !== 'owner' || u.role === 'owner'),
  );
  return [...self, ...others];
}
