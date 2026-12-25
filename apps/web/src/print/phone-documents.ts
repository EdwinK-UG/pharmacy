import { getCurrentUser } from '../auth/session.js';
import { getTauriInvoke } from '../db/client.js';

/**
 * A4 documents in the Android phone app. The WebView has no print call, so the shell turns the
 * document into a PDF and opens Android's own print screen (which also offers "Save as PDF") or the
 * sharing screen. The PDF is made first: what is printed cannot change if the till locks behind the
 * print screen. It is kept in memory; only sharing writes a file (the receipt PDF's rules).
 */

export type Paper =
  /** A document of @dawa/print, with its own styles (the scan book, a receipt). */
  | { html: string }
  /** Part of the screen made for paper (`print-target`). */
  | { element: Element }
  /** A finished PDF (a report). */
  | { pdf: Uint8Array };

const ON = 'phone-paper-on';
// Added only while a document is prepared, so the shared stylesheet stays as it is.
const STYLE = `
.phone-paper { display: none; }
@media print {
  html.${ON}, html.${ON} body { height: auto !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; overflow: visible !important; background: #fff !important; }
  html.${ON} body > * { display: none !important; }
  html.${ON} body > .phone-paper { display: block !important; color: #000; }
  .phone-paper > * { border: 0 !important; box-shadow: none !important; }
}`;

/** Puts only this document on the page's print layout. Returns how to take it away again. */
export function layOutPaper(paper: { html: string } | { element: Element }): () => void {
  const style = document.createElement('style');
  style.textContent = STYLE;
  const holder = document.createElement('div');
  holder.className = 'phone-paper';
  if ('element' in paper) {
    holder.append(paper.element.cloneNode(true));
  } else {
    // Its styles name `body` and `header`. In a shadow root they reach nothing else.
    const doc = new DOMParser().parseFromString(paper.html, 'text/html');
    // A receipt is laid out for 80 mm paper, which cuts its lines short. A4 has room for them.
    const lines = doc.querySelectorAll<HTMLElement>('pre.receipt, pre.slip');
    if (lines.length > 0) doc.body.style.width = 'max-content';
    for (const block of lines) block.style.whiteSpace = 'pre';
    const root = holder.attachShadow({ mode: 'open' });
    // The app's line height and font would still be inherited, and push the last line of a
    // fixed-height cell (the digits under a barcode) out of it.
    const plain = document.createElement('style');
    plain.textContent = ':host { all: initial; }';
    root.append(plain, ...doc.querySelectorAll('style'), document.importNode(doc.body, true));
  }
  document.head.append(style);
  document.body.append(holder);
  document.documentElement.classList.add(ON);
  return () => {
    document.documentElement.classList.remove(ON);
    holder.remove();
    style.remove();
  };
}

let busy = false;

/**
 * Opens Android's print or sharing screen with this document. Stops quietly when the till was locked,
 * another person signed in, or the document was closed (`still`) while the PDF was being made.
 * Tells whether the screen opened.
 */
export async function sendPaper(
  action: 'print' | 'share',
  name: string,
  paper: Paper,
  opts: { secret?: boolean; still?: () => boolean } = {},
): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error('Printing works in the phone app only');
  if (busy) return false;
  busy = true;
  try {
    const session = getCurrentUser();
    let ticket: string;
    if ('pdf' in paper) {
      ticket = await invoke<string>('prepare_file_pdf', { name, bytes: Array.from(paper.pdf) });
    } else {
      const takeAway = layOutPaper(paper);
      try {
        ticket = await invoke<string>('prepare_page_pdf', { name, secret: opts.secret ?? false });
      } finally {
        takeAway();
      }
    }
    if (getCurrentUser() !== session || opts.still?.() === false) return false;
    await invoke(action === 'print' ? 'print_pdf' : 'share_pdf', { ticket });
    return true;
  } finally {
    busy = false;
  }
}
