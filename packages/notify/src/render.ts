import type { AlertType, Severity } from './prefs.js';

/** One alert as an e-mail needs it. `data` carries the table columns (see `columnsFor`). */
export interface AlertMessageItem {
  id: string;
  kind: AlertType;
  severity: Severity;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

export interface RenderEmailInput {
  /** Pharmacy name shown in the subject and heading. */
  pharmacyName: string;
  kind: 'alert' | 'digest';
  /** For a digest: `daily` or `weekly`. */
  period?: 'daily' | 'weekly';
  items: readonly AlertMessageItem[];
  /** Epoch ms used for the "generated" line. */
  nowMs: number;
  /**
   * Show what stock is worth at cost. Only for a recipient who may see costs (`costs.view`); the
   * default is OFF, so a caller that forgets to decide never leaks a cost.
   */
  showCosts?: boolean;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

/** Whole-number UGX with thousands separators. Money is integer UGX; no decimals exist. */
export function formatUgxPlain(value: unknown): string {
  const n = typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
  const sign = n < 0 ? '-' : '';
  return `${sign}UGX ${Math.abs(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

/** `2027-02-28` → `02/2027` (expiries display as MM/YYYY). */
export function formatExpiry(iso: unknown): string {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(str(iso));
  return m ? `${m[2]}/${m[1]}` : str(iso);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface Column {
  header: string;
  cell: (item: AlertMessageItem) => string;
  alignRight?: boolean;
}

function daysLabel(v: unknown): string {
  const d = typeof v === 'number' ? v : Number.NaN;
  if (Number.isNaN(d)) return '';
  if (d < 0) return `expired ${String(-d)} d ago`;
  if (d === 0) return 'today';
  return `${String(d)} d`;
}

function columnsFor(kind: AlertType, showCosts: boolean): Column[] {
  if (kind === 'expiry') {
    return [
      { header: 'Product', cell: (i) => str(i.data['productName']) },
      { header: 'Batch', cell: (i) => str(i.data['batchNo']) },
      { header: 'Expiry', cell: (i) => formatExpiry(i.data['expiryDate']) },
      { header: 'Left', cell: (i) => daysLabel(i.data['daysLeft']) },
      { header: 'Qty', cell: (i) => str(i.data['qtyLabel']), alignRight: true },
      ...(showCosts
        ? [
            {
              header: 'Value',
              cell: (i: AlertMessageItem) => formatUgxPlain(i.data['valueUgx']),
              alignRight: true,
            },
          ]
        : []),
      {
        header: 'Supplier return',
        cell: (i) => {
          const by = str(i.data['returnBy']);
          if (!by) return '';
          return `by ${by.slice(8, 10)}/${by.slice(5, 7)}/${by.slice(0, 4)}`;
        },
      },
    ];
  }
  if (kind === 'backup') {
    return [
      { header: 'What', cell: (i) => i.title },
      { header: 'Last backup', cell: (i) => str(i.data['lastBackupLabel']) },
      { header: 'Hours ago', cell: (i) => str(i.data['hoursAgo']), alignRight: true },
    ];
  }
  return [
    { header: 'Product', cell: (i) => str(i.data['productName']) },
    { header: 'On hand', cell: (i) => str(i.data['onHandLabel']), alignRight: true },
    { header: 'Minimum', cell: (i) => str(i.data['minimumLabel']), alignRight: true },
    {
      header: 'Suggested order',
      cell: (i) => str(i.data['suggestedOrderLabel']),
      alignRight: true,
    },
  ];
}

const SECTION_TITLE: Record<AlertType, string> = {
  expiry: 'Expiring and expired batches',
  low_stock: 'Low stock',
  backup: 'Backups',
};

function groupByKind(items: readonly AlertMessageItem[]): [AlertType, AlertMessageItem[]][] {
  const out: [AlertType, AlertMessageItem[]][] = [];
  for (const kind of ['expiry', 'low_stock', 'backup'] as const) {
    const list = items
      .filter((i) => i.kind === kind)
      .sort(
        (a, b) =>
          SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.title.localeCompare(b.title),
      );
    if (list.length > 0) out.push([kind, list]);
  }
  return out;
}

function pad(s: string, width: number, right: boolean): string {
  return right ? s.padStart(width) : s.padEnd(width);
}

function textTable(cols: Column[], rows: AlertMessageItem[]): string {
  const cells = rows.map((r) => cols.map((c) => c.cell(r)));
  const widths = cols.map((c, i) =>
    Math.max(c.header.length, ...cells.map((row) => row[i]?.length ?? 0)),
  );
  const line = (vals: string[]) =>
    vals
      .map((v, i) => pad(v, widths[i] ?? 0, cols[i]?.alignRight ?? false))
      .join('  ')
      .trimEnd();
  return [line(cols.map((c) => c.header)), ...cells.map(line)].join('\n');
}

function htmlTable(cols: Column[], rows: AlertMessageItem[]): string {
  const th = cols
    .map(
      (c) =>
        `<th style="text-align:${c.alignRight ? 'right' : 'left'};padding:4px 8px;border-bottom:1px solid #cbd5e1">${escapeHtml(c.header)}</th>`,
    )
    .join('');
  const body = rows
    .map((r) => {
      const color =
        r.severity === 'critical' ? '#b91c1c' : r.severity === 'warning' ? '#b45309' : '#334155';
      const tds = cols
        .map(
          (c) =>
            `<td style="text-align:${c.alignRight ? 'right' : 'left'};padding:4px 8px;border-bottom:1px solid #e2e8f0;color:${color}">${escapeHtml(c.cell(r))}</td>`,
        )
        .join('');
      return `<tr>${tds}</tr>`;
    })
    .join('');
  return `<table style="border-collapse:collapse;font-size:13px"><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`;
}

function countPhrase(kind: AlertType, n: number): string {
  if (kind === 'expiry') return `${String(n)} batch${n === 1 ? '' : 'es'} expiring`;
  if (kind === 'backup') return 'backup overdue';
  return `${String(n)} item${n === 1 ? '' : 's'} low`;
}

/**
 * Renders alerts as a plain-text and an HTML e-mail: tables of near-expiry batches (product,
 * batch, expiry, qty, value) and low-stock items with suggested order quantities (PLAN §8.2).
 * Identical alerts arrive grouped in one message. Everything is escaped; money is integer UGX.
 */
export function renderAlertEmail(input: RenderEmailInput): RenderedEmail {
  const groups = groupByKind(input.items);
  const summary = groups.map(([k, list]) => countPhrase(k, list.length)).join(', ');
  const prefix =
    input.kind === 'digest' ? `${input.period === 'weekly' ? 'Weekly' : 'Daily'} digest` : 'Alert';
  const subject = `[${input.pharmacyName}] ${prefix}: ${summary || 'no open alerts'}`;
  const generated = new Date(input.nowMs).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  const textParts = [
    `${input.pharmacyName} — ${prefix.toLowerCase()}`,
    `Generated ${generated}`,
    '',
  ];
  const htmlParts = [
    `<h2 style="margin:0 0 4px;font-family:sans-serif">${escapeHtml(input.pharmacyName)}</h2>`,
    `<p style="margin:0 0 12px;font-family:sans-serif;color:#475569">${escapeHtml(prefix)} · generated ${escapeHtml(generated)}</p>`,
  ];
  for (const [kind, list] of groups) {
    const cols = columnsFor(kind, input.showCosts === true);
    textParts.push(
      `${SECTION_TITLE[kind].toUpperCase()} (${String(list.length)})`,
      textTable(cols, list),
      '',
    );
    htmlParts.push(
      `<h3 style="font-family:sans-serif;margin:16px 0 6px">${escapeHtml(SECTION_TITLE[kind])} (${String(list.length)})</h3>`,
      htmlTable(cols, list),
    );
  }
  textParts.push('Open the app for details and to act on these alerts.');
  htmlParts.push(
    '<p style="font-family:sans-serif;color:#475569;margin-top:16px">Open the app for details and to act on these alerts.</p>',
  );
  return {
    subject,
    text: textParts.join('\n'),
    html: `<div style="font-family:sans-serif">${htmlParts.join('')}</div>`,
  };
}
