/**
 * True inside the Android phone app: the same Tauri shell as the desktop app, built for Android.
 * It keeps the ledger in the shell like the desktop app, but has none of the Windows parts: no
 * print spooler, no local-network hub, no in-app updater and no voice sale. Those screens check
 * this and hide; receipts show on screen instead of printing.
 *
 * Its own module (no PWA import), so code that runs under the unit tests can use it.
 */
export function isAndroidShell(): boolean {
  return (
    typeof window !== 'undefined' &&
    '__TAURI_INTERNALS__' in window &&
    typeof navigator !== 'undefined' &&
    /Android/i.test(navigator.userAgent)
  );
}

/** Native Back first belongs to a keyboard, then an open overlay. A desk change must
 * never discard an open editor. At home the activity can move to the background. */
export function handlePhoneBack(event: Event, home: (() => void) | null): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.matches('input,textarea,[contenteditable="true"]')) {
    active.blur();
    event.preventDefault();
    return;
  }
  const menu = document.querySelector<HTMLElement>('.ds-popover');
  const modal = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].at(-1);
  if (menu || modal) {
    if (
      menu ||
      modal?.hasAttribute('data-pos-dialog') ||
      document.querySelector('[data-testid="camera-scanner"]')
    ) {
      event.preventDefault();
      (menu ?? modal)?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    } else {
      const close = modal?.querySelector<HTMLButtonElement>(
        'button[aria-label="Close"], button[data-testid="on-screen-print-close"]',
      );
      if (close && !close.disabled) {
        event.preventDefault();
        close.click();
      }
    }
    return;
  }
  if (home) {
    event.preventDefault();
    home();
  }
}
