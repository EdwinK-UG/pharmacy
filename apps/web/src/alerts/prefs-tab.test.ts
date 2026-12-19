import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextValue } from '../auth/context.js';
import { clearOwnerConfirm, markOwnerConfirmed } from '../auth/owner-confirm.js';
import { PrefsTab } from './PrefsTab.js';

// The desktop app has a mail server (SMTP) transport; the browser build has none.
const transport = vi.hoisted(() => ({ smtp: null as unknown }));
vi.mock('./transport.js', () => ({ getSmtpTransport: () => transport.smtp }));

const owner = {
  user: { id: 'usr-owner', displayName: 'Owner', role: 'owner', hasPassword: true },
  can: (p: string) => p === 'settings.manage',
  service: null,
} as unknown as AuthContextValue;

/** The owner, who typed their password again a moment ago unless `confirmed` is false. */
function firstPaint(canManageMail = true, confirmed = true): string {
  if (confirmed) markOwnerConfirmed('usr-owner');
  return renderToStaticMarkup(
    createElement(
      AuthContext.Provider,
      { value: owner },
      createElement(PrefsTab, { onChanged: () => undefined, canManageMail }),
    ),
  );
}

describe('alert preferences screen', () => {
  afterEach(() => {
    transport.smtp = null;
    clearOwnerConfirm();
  });

  // A read of the stored settings that finished after someone had ticked "e-mail" or typed an
  // address put the stored values back, and "Save" then saved e-mail as off.
  it('shows the preferences form only once the stored settings are read', () => {
    const html = firstPaint();
    expect(html).toContain('data-testid="prefs-loading"');
    expect(html).not.toContain('data-testid="pref-all-email"');
    expect(html).not.toContain('data-testid="pref-all-address"');
    expect(html).not.toContain('data-testid="prefs-save"');
  });

  // The same for the desktop's mail server: a late read put the saved server back over what was
  // being typed.
  it('shows the mail server fields only once the saved server is read', () => {
    transport.smtp = { configStatus: () => new Promise(() => undefined) };
    const html = firstPaint();
    expect(html).toContain('data-testid="smtp-card"');
    expect(html).toContain('data-testid="smtp-loading"');
    expect(html).not.toContain('data-testid="smtp-host"');
    expect(html).not.toContain('data-testid="smtp-password"');
    expect(html).not.toContain('data-testid="smtp-save"');
  });

  it('asks the owner for their password before it reads or shows the mail account', () => {
    const configStatus = vi.fn(() => new Promise(() => undefined));
    transport.smtp = { configStatus };
    const html = firstPaint(true, false);
    expect(html).toContain('data-testid="owner-confirm"');
    expect(html).toContain('Enter your password to open alert mail settings.');
    expect(html).not.toContain('data-testid="smtp-card"');
    expect(html).not.toContain('data-testid="smtp-host"');
    expect(configStatus).not.toHaveBeenCalled();
  });

  it('shows the mail account only to someone who may change owner settings', () => {
    transport.smtp = { configStatus: () => new Promise(() => undefined) };
    const html = firstPaint(false);
    expect(html).toContain('data-testid="smtp-owner-only"');
    expect(html).not.toContain('data-testid="smtp-card"');
    expect(html).not.toContain('data-testid="smtp-host"');
    expect(html).not.toContain('data-testid="smtp-test"');
  });

  it('still says the browser has no mail server, whoever is signed in', () => {
    expect(firstPaint(false)).toContain('data-testid="smtp-unavailable"');
  });
});
