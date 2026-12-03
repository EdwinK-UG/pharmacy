import { createImage, rotateQuarterTurns, type RasterImage } from '../src/image.js';
import { homographyFrom4, warpPerspective, type Quad } from '../src/deskew.js';
import {
  formatInvoiceDate,
  formatMoney,
  mulberry32,
  type SyntheticInvoiceSpec,
  type SyntheticPage,
  type SyntheticRow,
} from '../src/synthetic/spec.js';

/**
 * Renders a synthetic invoice page the way the pilot pharmacy's two supplier layouts look, then
 * "photographs" it: rotation and perspective on a dark folder, uneven light, noise. Runs in the
 * browser (canvas); `scripts/generate-synthetic-invoices.mjs` drives it in headless Chromium.
 */

const PAGE_W = 1240;
const PAGE_H = 1754;

function canvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

const PEN: Record<SyntheticRow['penColour'], string> = {
  blue: 'rgba(28,52,176,0.74)',
  violet: 'rgba(92,48,160,0.74)',
  black: 'rgba(20,20,24,0.8)',
};

function wobblyLine(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rnd: () => number,
): void {
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  const steps = Math.max(2, Math.round(Math.hypot(x1 - x0, y1 - y0) / 30));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = x0 + (x1 - x0) * t;
    const y = y0 + (y1 - y0) * t + (rnd() - 0.5) * 3;
    ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function penMarks(
  ctx: CanvasRenderingContext2D,
  row: SyntheticRow,
  y: number,
  cols: Cols,
  rnd: () => number,
): void {
  if (row.pen === 'none') return;
  ctx.save();
  ctx.strokeStyle = PEN[row.penColour];
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 2.6 + rnd() * 1.2;
  if (row.pen === 'strike_batch' || row.pen === 'tick_and_strike') {
    // A pen line right through the middle of the batch cell, a little longer than the text.
    wobblyLine(
      ctx,
      cols.batch - 8,
      y - 6 + (rnd() - 0.5) * 4,
      cols.batch + 128,
      y - 7 + (rnd() - 0.5) * 4,
      rnd,
    );
  }
  if (row.pen === 'tick' || row.pen === 'tick_and_strike') {
    // A tick in the margin and one more over the quantity.
    const tx = cols.serial - 34 + rnd() * 6;
    ctx.beginPath();
    ctx.moveTo(tx, y - 12);
    ctx.lineTo(tx + 9, y + 2);
    ctx.lineTo(tx + 30, y - 24);
    ctx.stroke();
  }
  ctx.restore();
}

interface Cols {
  serial: number;
  desc: number;
  qty: number;
  batch: number;
  expiry: number;
  rateRight: number;
  amountRight: number;
  taxRight: number;
  rate: number;
  amount: number;
  tax: number;
}

const COLS_A: Cols = {
  serial: 62,
  desc: 140,
  qty: 470,
  batch: 580,
  expiry: 735,
  rate: 850,
  rateRight: 960,
  amount: 985,
  amountRight: 1120,
  tax: 1135,
  taxRight: 1185,
};

function drawPageA(
  spec: SyntheticInvoiceSpec,
  page: SyntheticPage,
  pageNo: number,
  rnd: () => number,
): HTMLCanvasElement {
  const c = canvas(PAGE_W, PAGE_H);
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  ctx.fillStyle = '#f7f6f1';
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  ctx.fillStyle = '#25252a';
  const mono = '"Liberation Mono", "DejaVu Sans Mono", "Courier New", monospace';
  const text = (
    s: string,
    x: number,
    y: number,
    size = 20,
    bold = false,
    align: CanvasTextAlign = 'left',
  ): void => {
    ctx.font = `${bold ? 'bold ' : ''}${String(size)}px ${mono}`;
    ctx.textAlign = align;
    ctx.fillText(s, x, y);
  };
  const cols = COLS_A;
  let y = 100;
  if (pageNo === 1) {
    text('TAX INVOICE', PAGE_W / 2, y, 30, true, 'center');
    y += 50;
    text(spec.supplierName, PAGE_W / 2, y, 24, true, 'center');
    y += 32;
    text(spec.address, PAGE_W / 2, y, 17, false, 'center');
    y += 50;
    text(`Invoice No: ${spec.invoiceNo}`, 70, y, 20);
    text(`Date: ${formatInvoiceDate(spec.invoiceDate, 'dd-Mon-yyyy')}`, 760, y, 20);
    y += 34;
    text('Customer: SAMPLE PHARMACY (SYNTHETIC)', 70, y, 18);
    y += 52;
  } else {
    text(`${spec.supplierName}   Invoice ${spec.invoiceNo}   Page ${String(pageNo)}`, 70, y, 17);
    y += 50;
  }
  const rowH = 42;
  if (page.header) {
    ctx.fillRect(60, y - 28, PAGE_W - 120, 2);
    text('Sr.No', cols.serial, y, 18, true);
    text('Description of Goods', spec.wideDescription ? cols.desc + 100 : cols.desc, y, 18, true);
    text('Quantity', cols.qty, y, 18, true);
    text('Batch', cols.batch, y, 18, true);
    text('Expiry', cols.expiry, y, 18, true);
    text('Rate', cols.rate, y, 18, true);
    text('Amount', cols.amount, y, 18, true);
    text('Tax', cols.tax, y, 18, true);
    ctx.fillRect(60, y + 12, PAGE_W - 120, 2);
    y += 50;
  }
  for (const row of page.rows) {
    text(String(row.serial), cols.serial, y, 19);
    text(row.description, cols.desc, y, 19);
    text(row.qtyText, cols.qty, y, 19);
    text(row.batch, cols.batch, y, 19);
    text(row.expiryRaw, cols.expiry, y, 19);
    text(formatMoney(row.rate, 2), cols.rateRight, y, 19, false, 'right');
    text(formatMoney(row.amount, 2), cols.amountRight, y, 19, false, 'right');
    text('0%', cols.taxRight, y, 19, false, 'right');
    penMarks(ctx, row, y, cols, rnd);
    y += rowH;
  }
  const last = pageNo === spec.pages.length;
  if (last) {
    y += 8;
    ctx.fillRect(60, y - 26, PAGE_W - 120, 2);
    text('Grand Total', cols.desc, y + 10, 22, true);
    text(formatMoney(spec.grandTotal, 2), cols.amountRight, y + 10, 22, true, 'right');
    text('SYNTHETIC TEST DATA - NOT A REAL INVOICE', 70, PAGE_H - 70, 14);
  } else {
    text('Continued ...', cols.amountRight, y + 10, 18, false, 'right');
  }
  return c;
}

const COLS_B = {
  serial: 85,
  desc: 150,
  qtyRight: 760,
  rateRight: 900,
  per: 925,
  amountRight: 1130,
};

function drawPageB(
  spec: SyntheticInvoiceSpec,
  page: SyntheticPage,
  pageNo: number,
): HTMLCanvasElement {
  const c = canvas(PAGE_W, PAGE_H);
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  ctx.fillStyle = '#fbfbfa';
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  ctx.fillStyle = '#111';
  ctx.strokeStyle = '#222';
  const sans = '"Liberation Sans", "DejaVu Sans", Arial, sans-serif';
  const text = (
    s: string,
    x: number,
    y: number,
    size = 20,
    bold = false,
    align: CanvasTextAlign = 'left',
  ): void => {
    ctx.font = `${bold ? 'bold ' : ''}${String(size)}px ${sans}`;
    ctx.textAlign = align;
    ctx.fillText(s, x, y);
  };
  let y = 90;
  if (pageNo === 1) {
    text(spec.supplierName, 70, y, 28, true);
    y += 30;
    text(spec.address, 70, y, 16);
    y += 36;
    ctx.strokeRect(60, y, PAGE_W - 120, 110);
    text('Invoice No.', 80, y + 30, 16);
    text('Dated', 660, y + 30, 16);
    text(spec.invoiceNo, 80, y + 66, 22, true);
    text(formatInvoiceDate(spec.invoiceDate, 'dd-Mon-yyyy'), 660, y + 66, 22, true);
    text('Buyer: SAMPLE PHARMACY (SYNTHETIC)', 80, y + 98, 15);
    y += 160;
  } else {
    text(
      `${spec.supplierName}  -  Invoice ${spec.invoiceNo}  -  page ${String(pageNo)}`,
      70,
      y,
      16,
    );
    y += 40;
  }
  const cols = COLS_B;
  const rowH = 40;
  const tableTop = y - 30;
  if (page.header) {
    ctx.fillRect(60, tableTop, PAGE_W - 120, 1.5);
    text('SI No', cols.serial, y, 17, true);
    text('Description of Goods', cols.desc, y, 17, true);
    text('Quantity', cols.qtyRight - 80, y, 17, true);
    text('Rate', cols.rateRight - 50, y, 17, true);
    text('per', cols.per + 10, y, 17, true);
    text('Amount', cols.amountRight - 90, y, 17, true);
    ctx.fillRect(60, y + 14, PAGE_W - 120, 1.5);
    y += 52;
  }
  for (const row of page.rows) {
    text(String(row.serial), cols.serial, y, 19);
    text(row.description, cols.desc, y, 19, true);
    text(row.qtyText, cols.qtyRight, y, 19, true, 'right');
    text(formatMoney(row.rate), cols.rateRight, y, 19, false, 'right');
    text(row.unit, cols.per + 10, y, 19);
    text(formatMoney(row.amount), cols.amountRight, y, 19, true, 'right');
    y += rowH;
  }
  ctx.fillRect(60, y - 22, PAGE_W - 120, 1.5);
  if (pageNo === spec.pages.length) {
    y += 14;
    text('Total', cols.desc, y + 8, 22, true);
    text(formatMoney(spec.grandTotal), cols.amountRight, y + 8, 22, true, 'right');
    text('SYNTHETIC TEST DATA - NOT A REAL INVOICE', 70, PAGE_H - 70, 14);
  } else {
    text('continued ...', cols.amountRight, y + 8, 17, false, 'right');
  }
  return c;
}

function dotMatrixTexture(c: HTMLCanvasElement, rnd: () => number): void {
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  const img = ctx.getImageData(0, 0, c.width, c.height);
  // Slight grain, and a faint horizontal banding like a worn ribbon.
  for (let y = 0; y < c.height; y++) {
    const band = y % 3 === 0 ? 4 : 0;
    for (let x = 0; x < c.width; x++) {
      const i = (y * c.width + x) * 4;
      const n = (rnd() - 0.5) * 10 + band;
      img.data[i] = Math.min(255, Math.max(0, (img.data[i] ?? 0) + n));
      img.data[i + 1] = Math.min(255, Math.max(0, (img.data[i + 1] ?? 0) + n));
      img.data[i + 2] = Math.min(255, Math.max(0, (img.data[i + 2] ?? 0) + n));
    }
  }
  ctx.putImageData(img, 0, 0);
}

/** Puts a flat page on a dark folder with rotation, perspective, uneven light and noise. */
function photograph(
  page: HTMLCanvasElement,
  photo: SyntheticInvoiceSpec['photo'],
  rnd: () => number,
): RasterImage {
  const ctx = page.getContext('2d') as CanvasRenderingContext2D;
  const flat = ctx.getImageData(0, 0, page.width, page.height);
  const src: RasterImage = {
    width: flat.width,
    height: flat.height,
    data: new Uint8ClampedArray(flat.data),
  };
  const outW = 1500;
  const outH = 2000;
  if (!photo.folder) {
    // A flat scan-like capture: only light and noise.
    return finishLight(warpPerspective(src, [1, 0, 0, 0, 1, 0, 0, 0, 1], PAGE_W, PAGE_H), rnd);
  }
  const cx = outW / 2;
  const cy = outH / 2;
  const hw = 590;
  const hh = (hw * PAGE_H) / PAGE_W;
  const rot = (photo.rotationDeg * Math.PI) / 180;
  const corner = (dx: number, dy: number, jx: number, jy: number): [number, number] => {
    const x = dx * hw + jx * hw * photo.skew * 2;
    const y = dy * hh + jy * hh * photo.skew * 2;
    return [cx + x * Math.cos(rot) - y * Math.sin(rot), cy + x * Math.sin(rot) + y * Math.cos(rot)];
  };
  const j = (): number => rnd() - 0.5;
  const quad: Quad = [
    corner(-1, -1, j(), j()),
    corner(1, -1, j(), j()),
    corner(1, 1, j(), j()),
    corner(-1, 1, j(), j()),
  ];
  const rect: Quad = [
    [0, 0],
    [PAGE_W, 0],
    [PAGE_W, PAGE_H],
    [0, PAGE_H],
  ];
  const photoToPage = homographyFrom4(quad, rect);
  if (!photoToPage) throw new Error('degenerate synthetic photo quad');
  const out = createImage(outW, outH, [30, 32, 40]);
  const H = photoToPage;
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const w = (H[6] ?? 0) * x + (H[7] ?? 0) * y + 1;
      const u = ((H[0] ?? 0) * x + (H[1] ?? 0) * y + (H[2] ?? 0)) / w;
      const v = ((H[3] ?? 0) * x + (H[4] ?? 0) * y + (H[5] ?? 0)) / w;
      const i = (y * outW + x) * 4;
      if (u >= 0 && v >= 0 && u < PAGE_W - 1 && v < PAGE_H - 1) {
        const x0 = Math.floor(u);
        const y0 = Math.floor(v);
        const fx = u - x0;
        const fy = v - y0;
        for (let ch = 0; ch < 3; ch++) {
          const a = src.data[(y0 * PAGE_W + x0) * 4 + ch] ?? 0;
          const b = src.data[(y0 * PAGE_W + x0 + 1) * 4 + ch] ?? 0;
          const cc = src.data[((y0 + 1) * PAGE_W + x0) * 4 + ch] ?? 0;
          const d = src.data[((y0 + 1) * PAGE_W + x0 + 1) * 4 + ch] ?? 0;
          out.data[i + ch] = (a * (1 - fx) + b * fx) * (1 - fy) + (cc * (1 - fx) + d * fx) * fy;
        }
      } else {
        // Folder surface: dark blue-grey with a faint texture.
        const t = (rnd() - 0.5) * 8;
        out.data[i] = 30 + t;
        out.data[i + 1] = 33 + t;
        out.data[i + 2] = 44 + t;
      }
    }
  }
  return finishLight(out, rnd);
}

function finishLight(img: RasterImage, rnd: () => number): RasterImage {
  const gx = (rnd() - 0.5) * 0.25;
  const gy = (rnd() - 0.5) * 0.25;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * 4;
      const light = 1 + gx * (x / img.width - 0.5) * 2 + gy * (y / img.height - 0.5) * 2 - 0.08;
      const n = (rnd() - 0.5) * 6;
      for (let ch = 0; ch < 3; ch++)
        img.data[i + ch] = Math.min(255, Math.max(0, (img.data[i + ch] ?? 0) * light + n));
    }
  }
  return img;
}

/** An upright photo centred on a wider dark background (a phone held sideways over a portrait page). */
function onLandscapeCanvas(img: RasterImage): RasterImage {
  const out = createImage(Math.round(img.height * 1.45), img.height, [30, 33, 44]);
  const ox = Math.floor((out.width - img.width) / 2);
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const si = (y * img.width + x) * 4;
      const di = (y * out.width + x + ox) * 4;
      out.data[di] = img.data[si] ?? 0;
      out.data[di + 1] = img.data[si + 1] ?? 0;
      out.data[di + 2] = img.data[si + 2] ?? 0;
    }
  }
  return out;
}

/** Re-samples the photo `k` times larger (smoothly), as a higher-resolution camera would store it. */
function upscale(img: RasterImage, k: number): RasterImage {
  const src = canvas(img.width, img.height);
  (src.getContext('2d') as CanvasRenderingContext2D).putImageData(
    new ImageData(new Uint8ClampedArray(img.data), img.width, img.height),
    0,
    0,
  );
  const w = Math.round(img.width * k);
  const h = Math.round(img.height * k);
  const dst = canvas(w, h);
  const ctx = dst.getContext('2d') as CanvasRenderingContext2D;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h);
  return { width: w, height: h, data: new Uint8ClampedArray(d.data) };
}

export async function renderInvoicePhotos(spec: SyntheticInvoiceSpec): Promise<string[]> {
  const rnd = mulberry32(spec.photo.seed * 7919);
  const out: string[] = [];
  for (let p = 0; p < spec.pages.length; p++) {
    const page = spec.pages[p];
    if (!page) continue;
    const flat =
      spec.layout === 'A' ? drawPageA(spec, page, p + 1, rnd) : drawPageB(spec, page, p + 1);
    if (spec.layout === 'A') dotMatrixTexture(flat, rnd);
    let photo = rotateQuarterTurns(photograph(flat, spec.photo, rnd), spec.photo.quarterTurns ?? 0);
    if (spec.photo.landscapeCanvas) photo = onLandscapeCanvas(photo);
    if (spec.photo.outputScale) photo = upscale(photo, spec.photo.outputScale);
    const c = canvas(photo.width, photo.height);
    (c.getContext('2d') as CanvasRenderingContext2D).putImageData(
      new ImageData(new Uint8ClampedArray(photo.data), photo.width, photo.height),
      0,
      0,
    );
    const blob: Blob = await new Promise((resolve, reject) =>
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), 'image/jpeg', 0.82),
    );
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000)
      bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    out.push(btoa(bin));
  }
  return out;
}
