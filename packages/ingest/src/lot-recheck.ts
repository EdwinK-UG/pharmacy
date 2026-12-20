import { createImage, luma, type RasterImage } from './image.js';
import type { PositionedTextToken as Token } from './types.js';

// Only use coordinates of an explicit batch column. Exclude quantities,
// labels, and any box not flanked by other codes in the same column.
export function weakLots(tokens: Token[]): Token[] {
  const mid = (t: Token) => t.x + (t.width ?? 0) / 2;
  const head = tokens.find((t) => /^batch(?: no\.?)?$/i.test(t.text));
  if (
    !head ||
    !tokens.some(
      (t) =>
        /^exp(?:iry|\.? date)$/i.test(t.text) &&
        t.x > head.x &&
        Math.abs(t.y - head.y) < 2 * (head.height ?? 14),
    )
  )
    return [];
  const inColumn = tokens.filter(
    (t) =>
      t.y > head.y &&
      Math.abs(mid(t) - mid(head)) < (head.width ?? 0) * 0.8 &&
      /^[a-z0-9-]{1,14}$/i.test(t.text) &&
      /\d/.test(t.text),
  );
  if (inColumn.length < 4) return [];
  return inColumn
    .filter(
      (t) =>
        /^\d$/.test(t.text) ||
        ((t.confidence ?? 1) < 0.98 && /^[a-z]{1,3}[o0]\d{2,}[a-z]?$/i.test(t.text)),
    )
    .slice(0, 10);
}

// One small contact sheet per page. Sample the original photo at different
// margins and contrast levels, leaving space between the detector's boxes.
const W = 320,
  H = 100;
export function lotSheet(img: RasterImage, width: number, cells: Token[]): RasterImage {
  const sheet = createImage(W * 3, H * cells.length);
  const scale = img.width / width;
  for (const [i, t] of cells.entries()) {
    // Crowded pairs of round glyphs need a little more whitespace.
    const crowded = /O0/i.test(t.text);
    const margins = crowded ? [1, 2, 3] : [0, 2, -2];
    for (const [j, pad] of margins.entries()) {
      const w = (t.width ?? 10) + 2 * pad,
        h = (t.height ?? 10) + 2 * pad;
      const dw = Math.min(W - 24, Math.round((52 * w) / h));
      const data: number[] = [];
      let min = 255,
        max = 0;
      for (let y = 0; y < 52; y++) {
        for (let x = 0; x < dw; x++) {
          const sx = Math.floor((t.x - pad + ((x + 0.5) * w) / dw) * scale);
          const sy = Math.floor((t.y - pad + ((y + 0.5) * h) / 52) * scale);
          const k = 4 * (sy * img.width + sx);
          const v =
            sx < 0 || sx >= img.width || sy < 0 || sy >= img.height
              ? 255
              : luma(img.data[k] ?? 255, img.data[k + 1] ?? 255, img.data[k + 2] ?? 255);
          data.push(v);
          min = Math.min(min, v);
          max = Math.max(max, v);
        }
      }
      for (const [k, v] of data.entries()) {
        const dest = 4 * ((i * H + 20 + Math.floor(k / dw)) * sheet.width + j * W + 12 + (k % dw));
        const gray = ((v - min) * 255) / Math.max(1, max - min);
        // A hard threshold on two of the crops separates thin round
        // glyphs from grey paper. Keep one continuous-tone reading.
        const ink =
          !crowded && t.text.length > 1 && j !== 1 ? (gray - 145) * (j === 0 ? 6 : 3) + 160 : gray;
        sheet.data.fill(ink, dest, dest + 3);
      }
    }
  }
  return sheet;
}

// A letter O next to a zero is ambiguous. Check whether both are the
// same narrow glyph by segmenting the ink into vertical runs. Require
// one run per character, matching widths and nearly identical ink.
function repeatedZero(sheet: RasterImage, row: number, col: number, text: string): boolean {
  const idx = text.indexOf('O0');
  if (idx < 1 || !/O0\d/.test(text)) return false;
  const ink = (x: number, y: number) =>
    (sheet.data[4 * ((row * H + 20 + y) * sheet.width + col * W + x)] ?? 255) < 92;
  const runs: { start: number; end: number }[] = [];
  for (let x = 0; x < W; x++) {
    let count = 0;
    for (let y = 0; y < 52; y++) if (ink(x, y)) count++;
    if (count < 3) continue;
    const prev = runs[runs.length - 1];
    if (prev && prev.end === x) prev.end++;
    else runs.push({ start: x, end: x + 1 });
  }
  const a = runs[idx],
    b = runs[idx + 1];
  if (runs.length !== text.length || !a || !b) return false;
  const w = a.end - a.start;
  if (w < 6 || Math.abs(w - (b.end - b.start)) > 1) return false;
  let common = 0,
    union = 0;
  for (let x = 0; x < w; x++)
    for (let y = 0; y < 52; y++) {
      const l = ink(a.start + x, y),
        r = ink(b.start + x, y);
      if (l || r) union++;
      if (l && r) common++;
    }
  return common > 0.68 * union;
}
export function recheckedLots(
  tokens: Token[],
  cells: Token[],
  reads: Token[],
  sheet: RasterImage,
): Token[] {
  return tokens.map((t) => {
    const i = cells.indexOf(t);
    if (i < 0) return t;
    const votes = new Map<string, Set<number>>();
    for (const r of reads) {
      if (Math.floor((r.y + (r.height ?? 0) / 2) / H) !== i || (r.confidence ?? 0) < 0.8) continue;
      const txt = r.text.toUpperCase();
      if (txt.length !== t.text.length || !/^[A-Z0-9]+$/.test(txt)) continue;
      const cols = votes.get(txt) ?? new Set<number>();
      cols.add(Math.floor(r.x / W));
      votes.set(txt, cols);
    }
    const text = t.text.toUpperCase();
    if (/O0\d/.test(text) && [0, 1, 2].filter((j) => repeatedZero(sheet, i, j, text)).length >= 2) {
      return {
        ...t,
        text: text.replace(/O0(?=\d)/, '00'),
        confidence: Math.min(0.6, t.confidence ?? 1),
      };
    }
    const top = [...votes].filter(([, boxes]) => boxes.size >= 2);
    const choice = top[0]?.[0];
    if (top.length !== 1 || !choice || choice === t.text.toUpperCase()) return t;
    // A one-digit lot must still be a digit. Longer codes can only
    // change O/0, never be rewritten to a different identifier.
    if (
      t.text.length === 1
        ? !/^\d$/.test(choice)
        : choice.replace(/O/g, '0') !== t.text.toUpperCase().replace(/O/g, '0')
    )
      return t;
    return { ...t, text: choice, confidence: Math.min(0.6, t.confidence ?? 1) };
  });
}
