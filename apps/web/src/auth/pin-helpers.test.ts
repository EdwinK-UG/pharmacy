import { resolveRolePermissions, type Role, type SignInUser } from '@dawa/core';
import { describe, expect, it } from 'vitest';
import { pinHelpersFor } from './pin-helpers.js';

const person = (id: string, role: Role, hasPassword: boolean, hasPin = true): SignInUser => ({
  id,
  displayName: id,
  role,
  initials: null,
  active: true,
  hasPin,
  hasPassword,
});

describe('who can set a PIN on this till', () => {
  const table = resolveRolePermissions(undefined);
  const owner = person('owner', 'owner', true);
  const pharm = person('pharm', 'pharmacist', true);
  const cashier = person('cashier', 'cashier', false);
  const everyone = [owner, pharm, cashier];

  it('someone with a password first, then the people who may manage users', () => {
    const newPharm = person('pharm-2', 'pharmacist', true, false);
    expect(pinHelpersFor(newPharm, [...everyone, newPharm], table).map((u) => u.id)).toEqual([
      'pharm-2',
      'owner',
    ]);
  });

  it('a cashier needs the owner; an owner needs an owner', () => {
    const newCashier = person('cashier-2', 'cashier', false, false);
    expect(pinHelpersFor(newCashier, [...everyone, newCashier], table).map((u) => u.id)).toEqual([
      'owner',
    ]);
    const owner2 = person('owner-2', 'owner', true, false);
    expect(pinHelpersFor(owner2, [...everyone, owner2], table).map((u) => u.id)).toEqual([
      'owner-2',
      'owner',
    ]);
  });
});
