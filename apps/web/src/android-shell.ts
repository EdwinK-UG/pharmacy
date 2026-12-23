export { isAndroidShell } from './ui/is-android-shell.js';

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
