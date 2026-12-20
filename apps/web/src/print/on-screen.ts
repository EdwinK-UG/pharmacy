import type { HtmlPrintKind } from '@dawa/print';

/**
 * The Android phone app has no printing yet (no Windows print spooler, and Android's WebView
 * ignores the browser print call). So a receipt, label or scan book is shown on screen instead:
 * the same HTML the print dialog would get, in a full-screen sheet with a Close button. The sale
 * itself is already saved before this opens, so closing it loses nothing.
 */

const TITLES: Record<HtmlPrintKind, string> = {
  receipt: 'Receipt',
  label: 'Dispensing labels',
  sticker: 'Barcode stickers',
  scanbook: 'Scan book',
};

/** Shows one document over the app. Resolves at once, like the print dialog path. */
export function showPrintOnScreen(html: string, kind: HtmlPrintKind): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  document.querySelector('[data-testid="on-screen-print"]')?.remove();

  const scrim = document.createElement('div');
  scrim.setAttribute('data-testid', 'on-screen-print');
  scrim.setAttribute('role', 'dialog');
  scrim.setAttribute('aria-modal', 'true');
  scrim.setAttribute('aria-label', TITLES[kind]);
  Object.assign(scrim.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '2147483000',
    display: 'flex',
    flexDirection: 'column',
    background: 'rgba(15, 23, 42, 0.55)',
    padding:
      'max(12px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) ' +
      'max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left))',
  });

  const panel = document.createElement('div');
  Object.assign(panel.style, {
    flex: '1',
    minHeight: '0',
    display: 'flex',
    flexDirection: 'column',
    background: '#fff',
    color: '#0f172a',
    borderRadius: '12px',
    overflow: 'hidden',
    fontFamily: 'system-ui, sans-serif',
  });

  const bar = document.createElement('div');
  Object.assign(bar.style, {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    padding: '8px 12px',
    borderBottom: '1px solid #e2e8f0',
  });
  const heading = document.createElement('div');
  const title = document.createElement('strong');
  title.textContent = TITLES[kind];
  const note = document.createElement('div');
  note.textContent = 'Printing is not available in the phone app yet.';
  Object.assign(note.style, { fontSize: '12px', color: '#475569' });
  heading.append(title, note);

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Close';
  close.setAttribute('data-testid', 'on-screen-print-close');
  Object.assign(close.style, {
    minWidth: '88px',
    minHeight: '44px',
    borderRadius: '8px',
    border: '1px solid #cbd5e1',
    background: '#f8fafc',
    fontSize: '15px',
    fontWeight: '600',
  });
  bar.append(heading, close);

  const frame = document.createElement('iframe');
  frame.title = TITLES[kind];
  Object.assign(frame.style, { flex: '1', width: '100%', border: '0', background: '#fff' });

  panel.append(bar, frame);
  scrim.append(panel);
  document.body.appendChild(scrim);

  const doc = frame.contentWindow?.document;
  if (doc) {
    doc.open();
    doc.write(html);
    doc.close();
  }

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dismiss = (): void => {
    scrim.remove();
    document.removeEventListener('keydown', onKey, true);
    previousFocus?.focus();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      dismiss();
    }
  };
  close.addEventListener('click', dismiss);
  document.addEventListener('keydown', onKey, true);
  close.focus();
  return Promise.resolve();
}
