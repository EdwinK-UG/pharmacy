import { describe, expect, it, vi } from 'vitest';
import { openExternalUrl } from './openExternal.js';

const URL_OK = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y';

describe('opening the Google sign-in page (final review B, item 6)', () => {
  it('in the desktop app it asks the shell to open the default browser', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const open = vi.fn();
    await openExternalUrl(URL_OK, { invoke: invoke as never, isDesktop: true, open });
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', { url: URL_OK });
    expect(open).not.toHaveBeenCalled();
  });

  it('in a browser it opens a tab', async () => {
    const open = vi.fn();
    await openExternalUrl(URL_OK, { invoke: null, isDesktop: false, open });
    expect(open).toHaveBeenCalledWith(URL_OK);
  });

  it('refuses anything that is not https', async () => {
    const open = vi.fn();
    for (const bad of ['http://accounts.google.com/', 'javascript:alert(1)', 'file:///c:/x', '']) {
      await expect(openExternalUrl(bad, { invoke: null, isDesktop: false, open })).rejects.toThrow(
        /https/,
      );
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('a shell that cannot open it rejects, so the screen keeps the link to copy', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('not allowed'));
    await expect(
      openExternalUrl(URL_OK, { invoke: invoke as never, isDesktop: true, open: vi.fn() }),
    ).rejects.toThrow('not allowed');
  });
});
