/**
 * The prompts, in one versioned file (ADR-022). They were tested on real supplier invoices and
 * pack photos (aggregate results in the ADR); change one only with a new version string and a new
 * measurement, because the whole accuracy figure depends on this wording.
 */
export const PROMPT_VERSION = 'cr1-2026-12-04.1';

export const PACK_PROMPT =
  'This photo shows the batch/expiry print on a medicine pack. Read it carefully. Reply with ONLY one JSON object: {"batch": string or null, "expiry": "YYYY-MM" or null, "mfg": "YYYY-MM" or null}. batch is the lot/batch number (labels like Batch, Batch No, B.No, Lot, LOT, (10)); copy it exactly, character by character. Never use a serial number (SN, S/N, (21)), a GTIN/PC/(01) or a licence number as the batch. expiry is the expiry/use-before date (EXP, Exp. Date, (17)); mfg is the manufacturing date (MFG, Mfd, Mfg. Date). If a value is not visible or you are unsure, use null.';

export const INVOICE_PROMPT =
  'This is one page of a pharmaceutical supplier invoice from Uganda (amounts in UGX). Read the table of items. Reply with ONLY one JSON object: {"supplier": string, "invoice_number": string, "invoice_date": "YYYY-MM-DD" or null, "total": number or null, "lines": [{"description": string, "pack": string or null, "qty": number, "free_qty": number or null, "batch": string or null, "expiry": "YYYY-MM" or null, "unit_price": number, "amount": number}]}. One entry per item row, in order, skipping header, subtotal and total rows. Copy batch numbers exactly. Numbers without thousands separators. If a value is not on this page, use null.';

/**
 * The compact invoice reply (selected by the Worker's INVOICE_FORMAT). The instructions are the
 * JSON prompt's, word for word in meaning; only the shape of the reply differs: a four-line header
 * and one pipe-separated row per item, so the keys are not repeated on every line (output tokens
 * are about 90% of the cost of an invoice read). Parsed back into the SAME shape by
 * invoice-compact.ts. Column order and the `-` null token are part of the contract.
 */
/**
 * The columns of a compact item line, in order, with what each holds (the same types as the JSON
 * prompt's schema). ONE list: the prompt text above and the parser (invoice-compact.ts) are both
 * built from it, so the order the model is asked for is the order that is read back.
 */
export const COMPACT_FIELDS = [
  ['description', 'text'],
  ['pack', 'text, or -'],
  ['qty', 'number'],
  ['free_qty', 'number, or -'],
  ['batch', 'text, or -'],
  ['expiry', 'YYYY-MM, or -'],
  ['unit_price', 'number'],
  ['amount', 'number'],
] as const;

/** One made-up row in the right order, to show the shape (not real data). */
const COMPACT_EXAMPLE_ROW = 'EXAMPLE SYRUP 100ML|btl|5|-|AB123|2028-09|12000|60000';

export const INVOICE_PROMPT_COMPACT =
  'This is one page of a pharmaceutical supplier invoice from Uganda (amounts in UGX). Read the table of items. Reply with ONLY this block of plain text, with no code fence and nothing before or after it:\n' +
  'supplier: <text>\n' +
  'invoice_number: <text>\n' +
  'invoice_date: <YYYY-MM-DD or ->\n' +
  'total: <number or ->\n' +
  'rows:\n' +
  '<one line per item row>\n' +
  'end\n' +
  `Each item line has exactly ${String(COMPACT_FIELDS.length)} fields separated by the | character, in this order, named as in a JSON reply: ${COMPACT_FIELDS.map(([name]) => name).join('|')}. Values: ${COMPACT_FIELDS.map(([name, type]) => `${name} ${type}`).join('; ')}. For example: ${COMPACT_EXAMPLE_ROW}. Write a single - for any value that is not on this page (never leave a field empty). The | character separates fields, so if a value itself contains one, write / in its place. One line per item row, in order, skipping header, subtotal and total rows. Copy batch numbers exactly. Numbers without thousands separators. Finish with the line end.`;

/**
 * Output budget: a pack answer is a few tokens, but the cap also has to cover any reasoning the
 * model does, so it is generous (the pack call also turns thinking off); a long invoice page can
 * carry 40+ rows.
 */
export const MAX_TOKENS = { pack: 2000, invoice: 8000 } as const;
