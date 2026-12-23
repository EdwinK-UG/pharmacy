import { getCurrentUser, subscribeCurrentUser } from '../auth/session.js';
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

// A sale may enqueue both a receipt and labels. Let the cashier close each in turn.
// The queue's transport timeout must never depend on how long someone reads a receipt.
const previews: Array<{ html: string; kind: HtmlPrintKind }> = [];

/** Only the current unlocked session may see its previews. */
export function showPrintOnScreen(html: string, kind: HtmlPrintKind): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  const session = getCurrentUser();
  if (!session) return Promise.reject(new Error('Sign in to view this document.'));
  previews.push({ html, kind });
  if (previews.length === 1) openPreview(html, kind, session);
  return Promise.resolve();
}

function openPreview(
  html: string,
  kind: HtmlPrintKind,
  session: NonNullable<ReturnType<typeof getCurrentUser>>,
): void {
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
    // The 72 mm paper template wraps 42 columns in WebView. Keep each amount on its
    // own row with its label. Let very narrow screens scroll instead of clipping digits.
    if (kind === 'receipt') {
      Object.assign(doc.body.style, {
        width: 'max-content',
        padding: '12px 0',
        fontSize: 'clamp(11px, 3.7vw, 15px)',
        lineHeight: '1.35',
      });
      for (const block of doc.querySelectorAll('pre')) {
        block.style.whiteSpace = 'pre';
        block.style.fontSize = 'inherit';
      }
    }
  }

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dismiss = (): void => {
    unsubscribe();
    close.removeEventListener('click', dismiss);
    document.removeEventListener('keydown', onKey, true);
    scrim.remove();
    if (getCurrentUser() !== session) {
      previews.length = 0;
      return;
    }
    previousFocus?.focus();
    previews.shift();
    const next = previews[0];
    if (next) openPreview(next.html, next.kind, session);
  };
  const unsubscribe = subscribeCurrentUser(() => {
    if (getCurrentUser() !== session) dismiss();
  });
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      dismiss();
    }
  };
  close.addEventListener('click', dismiss);
  document.addEventListener('keydown', onKey, true);
  close.focus();
}
