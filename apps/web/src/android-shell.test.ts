import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAndroidShell } from './android-shell.js';
import { directPrintingAvailable } from './print/desktop-printing.js';
import { desktopHub } from './sync/lan/desktop-hub.js';
import { desktopUpdateApi } from './updates/api.js';

describe('Android shell boundaries', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['Android WebView', true, true, false],
    ['Android Chrome', false, false, false],
    ['Windows NT', true, false, true],
    ['Windows NT', false, false, false],
  ] as const)('%s with Tauri=%s', (userAgent, tauri, android, desktop) => {
    const invoke = vi.fn();
    vi.stubGlobal('navigator', { userAgent });
    vi.stubGlobal('window', tauri ? { __TAURI_INTERNALS__: { invoke } } : {});
    expect(isAndroidShell()).toBe(android);
    expect(directPrintingAvailable()).toBe(desktop);
    expect(desktopHub() !== null).toBe(desktop);
    expect(desktopUpdateApi() !== null).toBe(desktop);
    expect(invoke).not.toHaveBeenCalled();
  });
});
