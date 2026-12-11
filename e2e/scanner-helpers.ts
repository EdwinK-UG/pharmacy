import type { CDPSession } from '@playwright/test';

/**
 * A USB scanner types the code (and Enter) as fast as it can, without waiting for the page: every
 * key is sent at once here. Playwright's own typing waits for each key to be handled before the
 * next, so its keys get late time stamps and a slow page looks like a slow scanner (R3 T1).
 */
export async function scanLikeAScanner(
  cdp: CDPSession,
  code: string,
  opts: { enter?: boolean } = {},
): Promise<void> {
  const sends: Promise<unknown>[] = [];
  for (const ch of opts.enter === false ? [...code] : [...code, 'Enter']) {
    const enter = ch === 'Enter';
    const upper = ch.toUpperCase();
    const key = {
      key: ch,
      code: enter ? 'Enter' : /\d/.test(ch) ? `Digit${ch}` : `Key${upper}`,
      windowsVirtualKeyCode: enter ? 13 : upper.charCodeAt(0),
    };
    const text = enter ? '\r' : ch;
    sends.push(
      cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, text, unmodifiedText: text }),
    );
    sends.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }));
  }
  await Promise.all(sends);
}
