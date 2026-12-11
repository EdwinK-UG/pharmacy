import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PrefsTab } from './PrefsTab.js';

describe('alert preferences form', () => {
  // A read of the stored settings that finished after someone had ticked "e-mail" or typed an
  // address put the stored values back, and "Save" then saved e-mail as off.
  it('is not shown until the stored settings are read', () => {
    const html = renderToStaticMarkup(createElement(PrefsTab, { onChanged: () => undefined }));
    expect(html).toContain('data-testid="prefs-loading"');
    expect(html).not.toContain('data-testid="pref-all-email"');
    expect(html).not.toContain('data-testid="pref-all-address"');
    expect(html).not.toContain('data-testid="prefs-save"');
  });
});
