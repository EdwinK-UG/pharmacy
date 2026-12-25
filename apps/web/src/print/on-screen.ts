import { getCurrentUser, subscribeCurrentUser } from '../auth/session.js';
import { getTauriInvoke } from '../db/client.js';
import { isAndroidShell } from '../android-shell.js';
import type { HtmlPrintKind } from '@dawa/print';
import { sendPaper } from './phone-documents.js';

/**
 * The Android phone app without a printer, or when the printer did not take the job: a receipt,
 * label or scan book is shown on screen instead, the same HTML the print dialog would get, in a
 * full-screen sheet with a Close button. The sale itself is already saved before this opens, so
 * closing it loses nothing. A receipt can be shared as a PDF; a receipt or scan book can also go to
 * Android's own print screen (phone-documents.ts).
 */

const TITLES: Record<HtmlPrintKind, string> = {
  receipt: 'Receipt',
  label: 'Dispensing labels',
  sticker: 'Barcode stickers',
  scanbook: 'Scan book',
};

// A sale may enqueue both a receipt and labels. Let the cashier close each in turn.
// The queue's transport timeout must never depend on how long someone reads a receipt.
interface Preview {
  html: string;
  kind: HtmlPrintKind;
  /** Why the printer did not print it. */
  problem?: string | undefined;
  /** Some of it may be on paper, so printing it is a reprint, which is written down first. */
  printed?: boolean | undefined;
}
const previews: Preview[] = [];

/** Only the current unlocked session may see its previews. */
export function showPrintOnScreen(
  html: string,
  kind: HtmlPrintKind,
  problem?: string,
  printed?: boolean,
): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  const session = getCurrentUser();
  if (!session) return Promise.reject(new Error('Sign in to view this document.'));
  const preview = { html, kind, problem, printed };
  previews.push(preview);
  if (previews.length === 1) openPreview(preview, session);
  return Promise.resolve();
}

function openPreview(
  { html, kind, problem, printed }: Preview,
  session: NonNullable<ReturnType<typeof getCurrentUser>>,
): void {
  const scrim = document.createElement('div');
  scrim.setAttribute('data-testid', 'on-screen-print');
  scrim.setAttribute('role', 'dialog');
  scrim.setAttribute('aria-modal', 'true');
  scrim.setAttribute('aria-label', TITLES[kind]);
  Object.assign(scrim.style, {
    position: 'fixed',
    // Not `inset`: older phones' WebViews (before 87) do not know it.
    top: '0',
    right: '0',
    bottom: '0',
    left: '0',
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
  const canShare = kind === 'receipt' && isAndroidShell();
  // An A4 printer can take these two. Labels and stickers need a label printer (Print setup).
  // A receipt goes on paper once from here. After that, Reprint does it, which is written down.
  const onA4 = isAndroidShell() && ((kind === 'receipt' && !printed) || kind === 'scanbook');
  const usual = canShare
    ? 'Check the recipient before sharing.'
    : onA4
      ? 'Print it, or share it as a PDF.'
      : 'Not printed. Choose a label printer under Print setup on the Sell screen.';
  note.textContent = problem ?? usual;
  note.setAttribute('role', problem ? 'alert' : 'status');
  Object.assign(note.style, { fontSize: '12px', color: problem ? '#b91c1c' : '#475569' });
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
  bar.style.flexWrap = 'wrap';
  bar.append(heading);
  const actions: HTMLButtonElement[] = [];
  const addAction = (
    text: string,
    testId: string,
    look: Partial<CSSStyleDeclaration>,
    work: () => Promise<unknown>,
    failed: string,
  ): void => {
    heading.style.flexBasis = '100%';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.setAttribute('data-testid', testId);
    Object.assign(button.style, {
      minHeight: '44px',
      flex: '1',
      borderRadius: '8px',
      fontWeight: '600',
      ...look,
    });
    button.addEventListener('click', () => {
      if (button.disabled || !current()) return;
      for (const b of actions) b.disabled = true;
      note.textContent = 'Preparing PDF…';
      void work()
        .then(() => {
          note.textContent = problem ?? usual;
        })
        .catch(() => {
          note.textContent = failed;
        })
        .finally(() => {
          for (const b of actions) b.disabled = false;
        });
    });
    actions.push(button);
    bar.append(button);
  };
  const strong = { background: '#075e54', color: 'white' };
  if (canShare || onA4) {
    addAction(
      'Share as PDF',
      canShare ? 'share-receipt' : 'share-document',
      strong,
      canShare ? sharePdf : () => sendPaper('share', TITLES[kind], { html }, { still: current }),
      canShare
        ? 'Could not share the PDF. Your sale is saved. Try again.'
        : 'Could not share the PDF. Try again.',
    );
  }
  if (onA4) {
    addAction(
      'Print on A4',
      'print-on-a4',
      { background: '#f8fafc', border: '1px solid #cbd5e1' },
      async () => {
        const opened = await sendPaper('print', TITLES[kind], { html }, { still: current });
        if (opened && kind === 'receipt') {
          const button = actions.pop();
          button?.remove();
        }
      },
      'Could not open printing. Try again.',
    );
  }
  bar.append(close);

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

  let open = true;
  const current = () => open && getCurrentUser() === session;
  async function sharePdf() {
    const invoke = getTauriInvoke();
    if (!invoke || !doc?.querySelector('pre.receipt')) throw new Error('Receipt unavailable');
    // The printed slips follow the body. Never rebuild prices or dose instructions from live data.
    const blocks = Array.from(
      doc.querySelectorAll('pre.receipt, pre.slip'),
      (el) => el.textContent ?? '',
    );
    const ticket = await invoke<string>('prepare_receipt_pdf', { blocks });
    if (current()) await invoke('share_receipt_pdf', { ticket });
  }

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dismiss = (): void => {
    open = false;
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
    if (next) openPreview(next, session);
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
