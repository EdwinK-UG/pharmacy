import { getTauriInvoke } from '../db/client.js';
import { isTauriRuntime } from '../pwa.js';

/**
 * Opens a page (the Google sign-in, or the activation request form) in the user's own browser. In the desktop app a plain
 * `window.open` does nothing useful in WebView2 (it can open a second app window with no address
 * bar, which Google refuses for sign-in), so the shell's opener plugin hands the address to the
 * default browser. The shell only allows `https://accounts.google.com/*`, `https://dawatill.app/*` and `https://wa.me/*` (the patient "WhatsApp" button; capabilities/default.json).
 * In a browser, `window.open` is the right thing.
 */
export async function openExternalUrl(
  url: string,
  env: {
    invoke: ReturnType<typeof getTauriInvoke>;
    isDesktop: boolean;
    open: (url: string) => void;
  } = {
    invoke: getTauriInvoke(),
    isDesktop: isTauriRuntime(),
    open: (u) => void window.open(u, '_blank', 'noopener'),
  },
): Promise<void> {
  if (!/^https:\/\//i.test(url)) throw new Error('Only https links can be opened');
  if (env.isDesktop && env.invoke) {
    await env.invoke('plugin:opener|open_url', { url });
    return;
  }
  env.open(url);
}

/** Copies text to the clipboard; false when the platform refuses (the link stays on screen to copy by hand). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}
