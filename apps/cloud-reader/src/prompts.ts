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
 * Output budget: a pack answer is a few tokens, but the cap also has to cover any reasoning the
 * model does, so it is generous (the pack call also turns thinking off); a long invoice page can
 * carry 40+ rows.
 */
export const MAX_TOKENS = { pack: 2000, invoice: 8000 } as const;
