import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthContext, type AuthContextValue } from './context.js';
import { ShortPinBanner } from './ShortPinBanner.js';
import { clearShortPin, noteSignInPin } from './short-pin.js';

afterEach(() => clearShortPin());

function bannerFor(id: string, role: 'owner' | 'cashier'): string {
  const auth = {
    user: { id, displayName: 'Test', role, initials: null, active: true, hasPin: true },
  } as unknown as AuthContextValue;
  return renderToStaticMarkup(
    <AuthContext.Provider value={auth}>
      <ShortPinBanner />
    </AuthContext.Provider>,
  );
}

describe('asking for a 6-digit PIN', () => {
  it('asks an owner who signed in with 4 digits, until the PIN is changed', () => {
    noteSignInPin('usr-owner', 'owner', '1234');
    expect(bannerFor('usr-owner', 'owner')).toContain('Your PIN has 4 digits');
    expect(bannerFor('usr-owner', 'owner')).toContain('6-digit PIN');
    expect(bannerFor('usr-cashier', 'cashier')).toBe('');
    clearShortPin();
    expect(bannerFor('usr-owner', 'owner')).toBe('');
  });

  it('does not ask a cashier, or an owner with 6 digits', () => {
    noteSignInPin('usr-cashier', 'cashier', '1234');
    expect(bannerFor('usr-cashier', 'cashier')).toBe('');
    noteSignInPin('usr-owner', 'owner', '123456');
    expect(bannerFor('usr-owner', 'owner')).toBe('');
  });
});

describe('asking for a PIN set on this till', () => {
  it('asks anyone who signed in with the PIN shared by every till, until they change it', () => {
    noteSignInPin('usr-cashier', 'cashier', '1234', false);
    expect(bannerFor('usr-cashier', 'cashier')).toContain('kept on each till');
    clearShortPin();
    expect(bannerFor('usr-cashier', 'cashier')).toBe('');
    noteSignInPin('usr-cashier', 'cashier', '1234', true);
    expect(bannerFor('usr-cashier', 'cashier')).toBe('');
  });
});
