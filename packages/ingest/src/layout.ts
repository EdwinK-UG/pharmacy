import {
  normalizeBatchNo,
  normalizeExpiry,
  normalizeInvoiceDate,
  normalizePack,
  normalizeUgx,
} from './normalizers.js';
import type {
  CellConfidence,
  CellFieldName,
  DraftInvoice,
  DraftInvoiceLine,
  PositionedTextToken,
} from './types.js';

interface TextRow {
  y: number;
  tokens: PositionedTextToken[];
}

interface ColumnDef {
  key:
    | 'description'
    | 'pack'
    | 'batchNo'
    | 'expiryDate'
    | 'invoicedQty'
    | 'unitCostUgx'
    | 'lineTotalUgx';
  xMin: number;
  xMax: number;
  xCenter: number;
}

const HEADER_KEYWORDS: Array<{ key: ColumnDef['key']; pattern: RegExp }> = [
  { key: 'description', pattern: /\b(item|description|product|particulars|drug|medicine)\b/i },
  { key: 'pack', pattern: /\b(pack|uom|unit|size)\b/i },
  { key: 'batchNo', pattern: /\b(batch|lot|b\.?no)\b/i },
  { key: 'expiryDate', pattern: /\b(exp|expiry|exp\.?\s*date)\b/i },
  { key: 'invoicedQty', pattern: /\b(qty|quantity)\b/i },
  { key: 'unitCostUgx', pattern: /\b(cost|price|rate|unit\s*cost|unit\s*price)\b/i },
  { key: 'lineTotalUgx', pattern: /\b(amount|total|ext|value)\b/i },
];

/**
 * Clusters positioned text tokens (from pdf.js T0 text layer or PaddleOCR T1 bounding boxes)
 * into horizontal visual rows sorted top-to-bottom, with tokens in each row sorted left-to-right.
 */
export function clusterTokensIntoRows(
  tokens: readonly PositionedTextToken[],
  yTolerance?: number,
): TextRow[] {
  const valid = tokens.filter((t) => t.text.trim().length > 0);
  if (valid.length === 0) return [];

  const heights = valid.map((t) => t.height ?? 14).filter((h) => h > 0);
  const medianH =
    heights.length > 0
      ? ([...heights].sort((a, b) => a - b)[Math.floor(heights.length / 2)] ?? 14)
      : 14;
  const tol = yTolerance ?? Math.max(8, medianH * 0.65);

  const sorted = [...valid].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: TextRow[] = [];

  for (const tok of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(tok.y - last.y) <= tol) {
      last.tokens.push(tok);
      // Maintain running mean y for row stability
      last.y = last.tokens.reduce((s, t) => s + t.y, 0) / last.tokens.length;
    } else {
      rows.push({ y: tok.y, tokens: [tok] });
    }
  }

  for (const row of rows) {
    row.tokens.sort((a, b) => a.x - b.x);
  }
  return rows;
}

function detectHeaderRowAndColumns(rows: readonly TextRow[]): {
  headerRowIndex: number;
  columns: ColumnDef[];
} | null {
  let bestIdx = -1;
  let bestHits: Array<{ key: ColumnDef['key']; token: PositionedTextToken }> = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const hits: Array<{ key: ColumnDef['key']; token: PositionedTextToken }> = [];
    const seen = new Set<ColumnDef['key']>();

    for (const tok of row.tokens) {
      for (const kw of HEADER_KEYWORDS) {
        if (!seen.has(kw.key) && kw.pattern.test(tok.text)) {
          seen.add(kw.key);
          hits.push({ key: kw.key, token: tok });
          break;
        }
      }
    }

    if (hits.length >= 3 && hits.length > bestHits.length) {
      bestHits = hits;
      bestIdx = i;
    }
  }

  if (bestIdx < 0 || bestHits.length < 3) return null;

  bestHits.sort((a, b) => a.token.x - b.token.x);
  const columns: ColumnDef[] = bestHits.map((h, idx) => {
    const xCenter = h.token.x + (h.token.width ?? 40) / 2;
    const prev = bestHits[idx - 1];
    const next = bestHits[idx + 1];
    const xMin = prev ? (prev.token.x + h.token.x) / 2 : -Infinity;
    const xMax = next ? (h.token.x + next.token.x) / 2 : Infinity;
    return { key: h.key, xMin, xMax, xCenter };
  });

  return { headerRowIndex: bestIdx, columns };
}

function assignColumn(tok: PositionedTextToken, columns: readonly ColumnDef[]): ColumnDef['key'] {
  // Prefer range containment on token start x, fallback to nearest column center
  for (const col of columns) {
    if (tok.x >= col.xMin && tok.x < col.xMax) {
      return col.key;
    }
  }
  let bestKey: ColumnDef['key'] = 'description';
  let bestDist = Infinity;
  for (const col of columns) {
    const d = Math.abs(tok.x - col.xCenter);
    if (d < bestDist) {
      bestDist = d;
      bestKey = col.key;
    }
  }
  return bestKey;
}

/**
 * Reconstructs a structured DraftInvoice + per-cell confidences from positioned text tokens
 * (shared between T0 digital PDF text layers and T1 PaddleOCR bounding boxes per PLAN §5.2).
 */
export function reconstructInvoiceFromPositionedTokens(
  tokens: readonly PositionedTextToken[],
  sourceTier: 'T0_PDF' | 'T1_OCR',
): DraftInvoice & { confidences: CellConfidence[] } {
  const rows = clusterTokensIntoRows(tokens);
  const headerInfo = detectHeaderRowAndColumns(rows);

  let supplierName = '';
  let invoiceNo = '';
  let invoiceDate: string | null = null;
  let declaredTotalUgx: number | null = null;

  const headerEnd = headerInfo ? headerInfo.headerRowIndex : Math.min(rows.length, 6);
  for (let i = 0; i < headerEnd; i++) {
    const row = rows[i];
    if (!row) continue;
    const lineText = row.tokens
      .map((t) => t.text)
      .join(' ')
      .trim();
    if (!supplierName && i === 0 && !/invoice|date|tel/i.test(lineText)) {
      supplierName = lineText;
    }
    const invMatch = /INVOICE\s*(?:NO\.?|#)?\s*[:：-]?\s*([A-Z0-9/_-]{3,})/i.exec(lineText);
    if (invMatch?.[1] && !invoiceNo) {
      invoiceNo = invMatch[1].trim();
    }
    const dateMatch = /DATE\s*[:：-]?\s*(\d{1,4}[-/.]\d{1,2}[-/.]\d{2,4})/i.exec(lineText);
    if (dateMatch?.[1] && !invoiceDate) {
      invoiceDate = normalizeInvoiceDate(dateMatch[1]);
    }
  }

  const lines: DraftInvoiceLine[] = [];
  const confidences: CellConfidence[] = [];

  if (headerInfo) {
    for (let i = headerInfo.headerRowIndex + 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const fullLine = row.tokens
        .map((t) => t.text)
        .join(' ')
        .trim();

      // Check for footer total line
      if (/^(?:GRAND\s+|NET\s+)?TOTAL\b/i.test(fullLine)) {
        const totalMatch = /(?:UGX|USH|SHS?)?\s*[:：]?\s*([\d,]+(?:\.\d+)?)/i.exec(
          fullLine.replace(/^.*?TOTAL\b/i, ''),
        );
        if (totalMatch?.[1]) {
          declaredTotalUgx = normalizeUgx(totalMatch[1]);
        }
        break;
      }

      // Skip intermediate summary rows (SUBTOTAL, VAT, TAX, DISCOUNT, BALANCE DUE)
      if (/^(?:SUB[\s-]*TOTAL|VAT|TAX|DISCOUNT|BALANCE\s*DUE)\b/i.test(fullLine)) {
        continue;
      }

      const buckets = new Map<ColumnDef['key'], PositionedTextToken[]>();
      for (const tok of row.tokens) {
        const colKey = assignColumn(tok, headerInfo.columns);
        const list = buckets.get(colKey);
        if (list) list.push(tok);
        else buckets.set(colKey, [tok]);
      }

      const textOf = (k: ColumnDef['key']): string =>
        (buckets.get(k) ?? [])
          .map((t) => t.text)
          .join(' ')
          .trim();
      const confOf = (k: ColumnDef['key'], parsedOk: boolean): number => {
        const list = buckets.get(k) ?? [];
        if (list.length === 0) return parsedOk ? 0.85 : 0.4;
        const minConf = list.reduce(
          (m, t) => Math.min(m, t.confidence ?? (sourceTier === 'T0_PDF' ? 1 : 0.85)),
          1,
        );
        return parsedOk ? minConf : Math.min(minConf, 0.55);
      };

      const description = textOf('description');
      const packRaw = textOf('pack');
      const batchRaw = textOf('batchNo');
      const expRaw = textOf('expiryDate');
      const qtyRaw = textOf('invoicedQty');
      const costRaw = textOf('unitCostUgx');
      const amountRaw = textOf('lineTotalUgx');

      // Skip non-line noise rows
      if (!description && !batchRaw && !qtyRaw) continue;

      const pack = normalizePack(packRaw);
      const batchNo = normalizeBatchNo(batchRaw);
      const expiryDate = expRaw ? normalizeExpiry(expRaw) : null;
      const invoicedQty = Math.max(0, Number.parseInt(qtyRaw.replace(/[^\d]/g, ''), 10) || 0);
      const unitCostUgx = normalizeUgx(costRaw) ?? 0;
      const lineTotalUgx =
        amountRaw.length > 0
          ? (normalizeUgx(amountRaw) ?? invoicedQty * unitCostUgx)
          : invoicedQty * unitCostUgx;

      if (invoicedQty === 0 && unitCostUgx === 0 && lineTotalUgx === 0) continue;

      const lineIndex = lines.length;
      lines.push({
        lineIndex,
        description,
        packText: packRaw || `${String(pack.baseQty)}'s`,
        packBaseQty: pack.baseQty,
        batchNo,
        expiryDate,
        invoicedQty,
        receivedQty: invoicedQty,
        freeQty: 0,
        unitCostUgx,
        lineTotalUgx,
        verified: false,
      });

      const fields: Array<[CellFieldName, string, boolean, ColumnDef['key']]> = [
        ['description', description, description.length > 0, 'description'],
        ['pack', packRaw, packRaw.length > 0, 'pack'],
        ['batchNo', batchRaw, batchNo.length > 0, 'batchNo'],
        ['expiryDate', expRaw, expiryDate !== null, 'expiryDate'],
        ['invoicedQty', qtyRaw, invoicedQty > 0, 'invoicedQty'],
        ['unitCostUgx', costRaw, unitCostUgx > 0, 'unitCostUgx'],
        ['lineTotalUgx', amountRaw, lineTotalUgx > 0, 'lineTotalUgx'],
      ];
      for (const [field, rawText, ok, colKey] of fields) {
        confidences.push({
          lineIndex,
          field,
          confidence: confOf(colKey, ok),
          rawText,
        });
      }
    }
  }

  const subtotalUgx = lines.reduce((sum, l) => sum + l.lineTotalUgx, 0);
  return {
    sourceTier,
    supplierName,
    invoiceNo,
    invoiceDate,
    subtotalUgx,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: declaredTotalUgx ?? subtotalUgx,
    lines,
    confidences,
  };
}
