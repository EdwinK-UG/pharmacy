import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthContext, type AuthContextValue } from './context.js';
import {
  clearOwnerConfirm,
  isOwnerConfirmed,
  markOwnerConfirmed,
  OWNER_CONFIRM_MS,
  subscribeOwnerConfirm,
} from './owner-confirm.js';
import { OwnerConfirm } from './OwnerConfirm.js';

afterEach(() => clearOwnerConfirm());

describe('owner password for the owner screens', () => {
  it('lasts a while for the person who typed it, and never for anyone else', () => {
    expect(isOwnerConfirmed('usr-owner', 1_000)).toBe(false);
    markOwnerConfirmed('usr-owner', 1_000);
    expect(isOwnerConfirmed('usr-owner', 1_000 + OWNER_CONFIRM_MS - 1)).toBe(true);
    expect(isOwnerConfirmed('usr-owner', 1_000 + OWNER_CONFIRM_MS)).toBe(false);
    expect(isOwnerConfirmed('usr-cash', 1_000)).toBe(false);
    expect(isOwnerConfirmed(null, 1_000)).toBe(false);
  });

  it('a sign-in, lock or switch of user starts over, and screens hear about it', () => {
    let heard = 0;
    const stop = subscribeOwnerConfirm(() => (heard += 1));
    markOwnerConfirmed('usr-owner');
    clearOwnerConfirm();
    clearOwnerConfirm(); // nothing left to clear: no second notice
    stop();
    expect(isOwnerConfirmed('usr-owner')).toBe(false);
    expect(heard).toBe(2);
  });
});

function auth(user: Partial<AuthContextValue['user']> | null, can: string[]): AuthContextValue {
  return {
    user: user ? { id: 'usr-owner', displayName: 'Owner', hasPassword: true, ...user } : null,
    can: (p: string) => can.includes(p),
    service: null,
  } as unknown as AuthContextValue;
}

function render(value: AuthContextValue): string {
  return renderToStaticMarkup(
    <AuthContext.Provider value={value}>
      <OwnerConfirm permission={['settings.manage', 'data.export']} what="backups">
        <p data-testid="inside">screen</p>
      </OwnerConfirm>
    </AuthContext.Provider>,
  );
}

describe('OwnerConfirm', () => {
  it('asks the owner for their password before showing the screen', () => {
    const html = render(auth({}, ['data.export']));
    expect(html).toContain('data-testid="owner-confirm"');
    expect(html).toContain('Enter your password to open backups.');
    expect(html).not.toContain('data-testid="inside"');
  });

  it('opens straight away once the password was typed', () => {
    markOwnerConfirmed('usr-owner');
    expect(render(auth({}, ['settings.manage']))).toContain('data-testid="inside"');
  });

  it('leaves people without the right, or without a password, to the screen itself', () => {
    expect(render(auth({}, []))).toContain('data-testid="inside"');
    expect(render(auth({ hasPassword: false }, ['settings.manage']))).toContain(
      'data-testid="inside"',
    );
    expect(render(auth(null, ['settings.manage']))).toContain('data-testid="inside"');
  });

  it('can stay hidden while another password box on the screen asks', () => {
    const html = renderToStaticMarkup(
      <AuthContext.Provider value={auth({}, ['data.export'])}>
        <OwnerConfirm permission="data.export" what="the export" hiddenUntilConfirmed>
          <p data-testid="inside">screen</p>
        </OwnerConfirm>
      </AuthContext.Provider>,
    );
    expect(html).toBe('');
  });
});
