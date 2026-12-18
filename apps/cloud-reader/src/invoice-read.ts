import { parseCompactInvoice } from './invoice-compact.js';
import { INVOICE_PROMPT, INVOICE_PROMPT_COMPACT, PROMPT_VERSION } from './prompts.js';
import { extractJsonObject } from './json-object.js';

/**
 * How an invoice page is asked for and read back. ONE module for the Worker and for the A/B eval
 * (scripts/reader-ab-eval.mjs), so the eval measures exactly what ships.
 */

/** `json` is one JSON object (today); `compact` is a header plus pipe-separated rows. */
export type InvoiceFormat = 'json' | 'compact';
/** `adaptive` leaves thinking to the model (today); `disabled` sends `thinking: disabled`. */
export type InvoiceThinking = 'adaptive' | 'disabled';

export const DEFAULT_INVOICE_FORMAT: InvoiceFormat = 'json';
export const DEFAULT_INVOICE_THINKING: InvoiceThinking = 'adaptive';

export const parseInvoiceFormat = (v: string | undefined): InvoiceFormat =>
  v?.trim().toLowerCase() === 'compact' ? 'compact' : DEFAULT_INVOICE_FORMAT;

export const parseInvoiceThinking = (v: string | undefined): InvoiceThinking =>
  v?.trim().toLowerCase() === 'disabled' ? 'disabled' : DEFAULT_INVOICE_THINKING;

export const invoicePromptFor = (format: InvoiceFormat): string =>
  format === 'compact' ? INVOICE_PROMPT_COMPACT : INVOICE_PROMPT;

/** The JSON reply keeps the plain version, so existing clients and logs see no change. */
export const promptVersionFor = (kind: 'pack' | 'invoice', format: InvoiceFormat): string =>
  kind === 'invoice' && format === 'compact' ? `${PROMPT_VERSION}+compact2` : PROMPT_VERSION;

export interface InvoiceReply {
  /** What `normalizeInvoicePage` takes. */
  answer: Record<string, unknown>;
  /** Compact only: rows that had to be flagged because they were malformed. */
  badRows: number;
}

/** The model's text for one page, in the chosen format, as the raw object; null if unusable. */
export function parseInvoiceReply(text: string, format: InvoiceFormat): InvoiceReply | null {
  if (format === 'compact') return parseCompactInvoice(text);
  const answer = extractJsonObject(text);
  return answer ? { answer, badRows: 0 } : null;
}
