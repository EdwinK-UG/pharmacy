import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrefsTab } from './PrefsTab.js';

// The desktop app has a mail server (SMTP) transport; the browser build has none.
const transport = vi.hoisted(() => ({ smtp: null as unknown }));
vi.mock('./transport.js', () => ({ getSmtpTransport: () => transport.smtp }));

function firstPaint(): string {
  return renderToStaticMarkup(createElement(PrefsTab, { onChanged: () => undefined }));
}

describe('alert preferences screen', () => {
  afterEach(() => {
    transport.smtp = null;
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
});
