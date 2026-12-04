import { COMPACT_FIELDS } from './prompts.js';

/**
 * The compact invoice reply (prompts.ts INVOICE_PROMPT_COMPACT) parsed back into the SAME raw
 * object the JSON reply gives, so `normalizeInvoicePage` and the app see no difference.
 *
 * The text is untrusted model output: the parser is linear (split on newlines and `|`, no regex
 * on the text), bounded (total size, line length, row count) and never throws. A row that does
 * not have exactly 8 fields is not guessed at: it becomes a row with only its first field as the
 * description and every number missing, which `normalizeInvoicePage` shows amber (the same way it
 * treats a JSON row with unreadable numbers), and it is counted in `badRows`.
 */

/** The column names, in the order the prompt asks for them (one list: COMPACT_FIELDS). */
export const COMPACT_COLUMNS = COMPACT_FIELDS.map(([name]) => name);

/** The token for "not on this page / not readable". */
export const COMPACT_NULL = '-';

/** A page has 40-60 rows; a reply with more than this is runaway output, not an invoice. */
export const MAX_COMPACT_ROWS = 300;
const MAX_REPLY_CHARS = 120_000;
const MAX_LINE_CHARS = 1_000;
const MAX_DESCRIPTION_CHARS = 200;

export interface CompactParse {
  /** The object `normalizeInvoicePage` takes (the JSON reply's shape). */
  answer: Record<string, unknown>;
  /** Rows with the wrong number of fields, or beyond MAX_COMPACT_ROWS (counted, not kept). */
  badRows: number;
}

const cell = (s: string): string | null => {
  const t = s.trim();
  return t === '' || t === COMPACT_NULL ? null : t;
};

/** A Markdown table's `---|:---:|---` line: every cell is only dashes and colons, one has 3+. */
function isSeparatorRow(parts: string[]): boolean {
  let long = false;
  for (const raw of parts) {
    const p = raw.trim();
    if (p === '') continue;
    for (const ch of p) if (ch !== '-' && ch !== ':') return false;
    if (p.length >= 3) long = true;
  }
  return long;
}

const HEADER_KEYS = ['supplier', 'invoice_number', 'invoice_date', 'total'] as const;

/**
 * Null when the reply is not a complete block: no `rows:` line, or no closing `end` line (the
 * answer was cut off, like a JSON object that never closes).
 */
export function parseCompactInvoice(text: string): CompactParse | null {
  if (text.length > MAX_REPLY_CHARS) return null;
  const lines = text.split(/\r?\n/);
  const header: Record<string, string | null> = {};
  let i = 0;
  let sawRows = false;
  for (; i < lines.length; i++) {
    const line = (lines[i] ?? '').slice(0, MAX_LINE_CHARS).trim();
    if (line.toLowerCase() === 'rows:') {
      sawRows = true;
      i++;
      break;
    }
    const colon = line.indexOf(':');
    if (colon > 0) {
      const key = line.slice(0, colon).trim().toLowerCase();
      if ((HEADER_KEYS as readonly string[]).includes(key) && !(key in header)) {
        header[key] = cell(line.slice(colon + 1));
      }
    }
  }
  if (!sawRows) return null;

  const rows: Record<string, unknown>[] = [];
  let badRows = 0;
  let closed = false;
  for (; i < lines.length; i++) {
    const line = (lines[i] ?? '').slice(0, MAX_LINE_CHARS).trim();
    if (line.toLowerCase() === 'end') {
      closed = true;
      break;
    }
    if (line === '' || line.startsWith('```') || line.startsWith('~~~')) continue;
    // A Markdown-style row ("| a | b | ... |") has an empty first and last cell: drop those.
    let parts = line.split('|');
    if (parts.length > 1 && line.startsWith('|')) parts = parts.slice(1);
    if (parts.length > 1 && line.endsWith('|')) parts = parts.slice(0, -1);
    if (isSeparatorRow(parts)) continue;
    if (
      parts.length === COMPACT_COLUMNS.length &&
      parts[0]?.trim().toLowerCase() === 'description'
    ) {
      continue; // The model echoed the column names.
    }
    if (rows.length >= MAX_COMPACT_ROWS) {
      badRows++;
      continue;
    }
    if (parts.length !== COMPACT_COLUMNS.length) {
      badRows++;
      // Never lose the item: its first filled field (or the line itself) becomes the description,
      // and every number is missing, so it shows amber.
      const first = parts.map((p) => p.trim()).find((p) => p !== '' && p !== COMPACT_NULL);
      rows.push({ description: (first ?? line).slice(0, MAX_DESCRIPTION_CHARS) });
      continue;
    }
    const row: Record<string, unknown> = {};
    COMPACT_COLUMNS.forEach((name, c) => {
      row[name] = cell(parts[c] ?? '');
    });
    rows.push(row);
  }
  if (!closed) return null;

  return {
    answer: {
      supplier: header.supplier ?? '',
      invoice_number: header.invoice_number ?? '',
      invoice_date: header.invoice_date ?? null,
      total: header.total ?? null,
      lines: rows,
    },
    badRows,
  };
}
