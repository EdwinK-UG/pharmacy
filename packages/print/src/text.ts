/**
 * Deterministic text helpers shared by every print format.
 *
 * Nothing here depends on the runtime's ICU data (`toLocaleString`, `Intl`): a receipt must look
 * the same on a 4 GB Windows 10 PC, a phone and the CI runner, or the golden snapshots would lie.
 */

/** Integer UGX with thousands separators: 1234567 -> "1,234,567". Money is never a float. */
export function groupThousands(n: number): string {
  const neg = n < 0;
  const digits = String(Math.trunc(Math.abs(n)));
  let out = '';
  for (let i = 0; i < digits.length; i += 1) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ',';
    out += digits[i];
  }
  return neg ? `-${out}` : out;
}

export function fmtUgx(n: number): string {
  return `UGX ${groupThousands(n)}`;
}

const KAMPALA_OFFSET_MS = 3 * 3_600_000; // Africa/Kampala is UTC+3 all year, no DST

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** `dd/mm/yyyy` in Africa/Kampala. Returns the input unchanged when it is not a valid instant. */
export function formatKampalaDate(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const d = new Date(t + KAMPALA_OFFSET_MS);
  return `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}/${String(d.getUTCFullYear())}`;
}

/** `dd/mm/yyyy HH:mm` in Africa/Kampala. */
export function formatKampalaTimestamp(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const d = new Date(t + KAMPALA_OFFSET_MS);
  return `${formatKampalaDate(iso)} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

const ASCII_MAP: Record<string, string> = {
  '×': 'x',
  '–': '-',
  '—': '-',
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  '·': '-',
  '…': '...',
  ' ': ' ',
  '✂': '',
};

/**
 * Thermal printers default to a single-byte code page, so UTF-8 multi-byte text prints as
 * garbage. Fold what we can to ASCII (accents stripped, typographic punctuation mapped) and
 * replace the rest with `?` rather than emit bytes the printer would misread.
 */
export function toPrinterAscii(s: string): string {
  let out = '';
  for (const ch of s.normalize('NFC')) {
    const mapped = ASCII_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code < 0x7f) {
      out += ch;
    } else if (code === 0x0a || code === 0x09) {
      out += ' ';
    } else {
      const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
      out += /^[\x20-\x7e]+$/.test(base) ? base : '?';
    }
  }
  return out;
}

/**
 * Word-wraps to `width` columns. A word longer than the width is split, never dropped: text that
 * identifies the pharmacy, the drug or the dose must not vanish silently.
 */
export function wrapText(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter((x) => x.length > 0);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let cur = '';
    for (let word of words) {
      while (word.length > w) {
        if (cur) {
          lines.push(cur);
          cur = '';
        }
        lines.push(word.slice(0, w));
        word = word.slice(w);
      }
      if (cur === '') cur = word;
      else if (cur.length + 1 + word.length <= w) cur += ` ${word}`;
      else {
        lines.push(cur);
        cur = word;
      }
    }
    if (cur) lines.push(cur);
  }
  return lines;
}

export function centerLine(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return `${' '.repeat(Math.floor((width - text.length) / 2))}${text}`;
}

/** Centres every wrapped line of `text`. */
export function centerWrapped(text: string, width: number): string[] {
  return wrapText(text, width).map((l) => centerLine(l, width));
}

/** `left` ... `right` on one line; the left side is trimmed to make room for the amount. */
export function padLine(left: string, right: string, width: number): string {
  const maxLeft = Math.max(1, width - right.length - 1);
  const trimmedLeft = left.length > maxLeft ? left.slice(0, maxLeft) : left;
  const spaces = Math.max(1, width - trimmedLeft.length - right.length);
  return `${trimmedLeft}${' '.repeat(spaces)}${right}`;
}

/**
 * Like `padLine`, but never loses text. When `left` and `right` fit on one line it IS `padLine` (so
 * the 42-column receipts are unchanged). When they do not (a 58 mm receipt is 32 characters wide),
 * `left` is wrapped on its own line(s), each after `indent`, and `right` goes on the next line,
 * right-aligned: a receipt number, a unit price or a mobile-money reference is never cut.
 */
export function padLines(left: string, right: string, width: number, indent = ''): string[] {
  if (indent.length + left.length + 1 + right.length <= width) {
    return [padLine(`${indent}${left}`, right, width)];
  }
  const out = wrapText(left, Math.max(8, width - indent.length)).map((l) => `${indent}${l}`);
  out.push(right.length >= width ? right : `${' '.repeat(width - right.length)}${right}`);
  return out;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** A non-empty trimmed string, or null. Whitespace-only counts as "not set" (e.g. a blank TIN). */
export function presentOrNull(s: string | null | undefined): string | null {
  const t = s?.trim();
  return t ? t : null;
}
