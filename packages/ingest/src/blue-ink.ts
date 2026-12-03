import { cloneImage, dilate, luma, type RasterImage } from './image.js';

/**
 * Blue-ink suppression (reader improvement 2a).
 *
 * Pharmacy staff tick and strike invoices with a blue or violet ballpoint. The ink crosses the
 * batch and expiry columns and confuses the text recogniser. This removes it BEFORE OCR:
 *
 *  1. estimate the paper colour block by block (the brightest pixels of each block), so lighting
 *     gradients and a colour cast of the photo are normalised away;
 *  2. express every pixel as a ratio of that paper colour. Black print absorbs all three channels
 *     alike (ratios about equal); blue or violet ink absorbs red and green much more than blue.
 *     A pixel is ink when `b' - min(r', g')` is large and `b'` is at least `r'` (so black print on
 *     a blue-tinted photo is NOT touched: its ratios stay equal);
 *  3. grow the mask to the soft anti-aliased edge of the stroke (hysteresis, then 1 px dilation);
 *  4. paint the masked pixels with the local paper colour.
 *
 * Where ink lies on top of print the print under it is lost (the pen covers it); that is accepted.
 * Black or dark ink is not touched by design (it cannot be told from print by colour).
 */

export interface BlueInkOptions {
  /** `b' - min(r', g')` at or above this is certainly ink (default 0.2). */
  coreThreshold?: number;
  /** Pixels next to the core above this are the soft edge of a stroke (default 0.09). */
  edgeThreshold?: number;
  /** Pixels darker than this fraction of paper are never "blue" (black print; default 0.06). */
  minBrightness?: number;
}

export interface BlueInkResult {
  image: RasterImage;
  /** Pixels repainted. */
  maskedPixels: number;
  /** maskedPixels / all pixels. */
  maskedFraction: number;
}

interface PaperMap {
  bw: number;
  bh: number;
  block: number;
  rgb: Float32Array; // bw*bh*3
}

function estimatePaper(img: RasterImage): PaperMap {
  const block = Math.max(16, Math.round(Math.min(img.width, img.height) / 32));
  const bw = Math.ceil(img.width / block);
  const bh = Math.ceil(img.height / block);
  const rgb = new Float32Array(bw * bh * 3);
  const global = [0, 0, 0];
  let globalN = 0;
  const step = Math.max(1, Math.floor(block / 12));
  const blockPaper: Array<[number, number, number] | null> = [];
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const px: Array<[number, number, number, number]> = [];
      const y1 = Math.min(img.height, (by + 1) * block);
      const x1 = Math.min(img.width, (bx + 1) * block);
      for (let y = by * block; y < y1; y += step) {
        for (let x = bx * block; x < x1; x += step) {
          const i = (y * img.width + x) * 4;
          const r = img.data[i] ?? 0;
          const g = img.data[i + 1] ?? 0;
          const b = img.data[i + 2] ?? 0;
          px.push([luma(r, g, b), r, g, b]);
        }
      }
      px.sort((a, b) => b[0] - a[0]);
      const take = Math.max(1, Math.floor(px.length * 0.25));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < take; k++) {
        const p = px[k];
        if (!p) continue;
        r += p[1];
        g += p[2];
        b += p[3];
      }
      const entry: [number, number, number] = [r / take, g / take, b / take];
      blockPaper.push(entry);
      global[0] = (global[0] ?? 0) + entry[0];
      global[1] = (global[1] ?? 0) + entry[1];
      global[2] = (global[2] ?? 0) + entry[2];
      globalN++;
    }
  }
  const gr = (global[0] ?? 0) / Math.max(1, globalN);
  const gg = (global[1] ?? 0) / Math.max(1, globalN);
  const gb = (global[2] ?? 0) / Math.max(1, globalN);
  for (let i = 0; i < blockPaper.length; i++) {
    const p = blockPaper[i];
    // A block with no paper in it (dark folder) borrows the global paper colour.
    const ok = p && luma(p[0], p[1], p[2]) > 90;
    rgb[i * 3] = ok && p ? p[0] : gr;
    rgb[i * 3 + 1] = ok && p ? p[1] : gg;
    rgb[i * 3 + 2] = ok && p ? p[2] : gb;
  }
  return { bw, bh, block, rgb };
}

function paperAt(map: PaperMap, x: number, y: number, out: [number, number, number]): void {
  // Bilinear between block centres.
  const fx = Math.min(map.bw - 1, Math.max(0, x / map.block - 0.5));
  const fy = Math.min(map.bh - 1, Math.max(0, y / map.block - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(map.bw - 1, x0 + 1);
  const y1 = Math.min(map.bh - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  for (let c = 0; c < 3; c++) {
    const a = map.rgb[(y0 * map.bw + x0) * 3 + c] ?? 255;
    const b = map.rgb[(y0 * map.bw + x1) * 3 + c] ?? 255;
    const d = map.rgb[(y1 * map.bw + x0) * 3 + c] ?? 255;
    const e = map.rgb[(y1 * map.bw + x1) * 3 + c] ?? 255;
    out[c] = (a * (1 - tx) + b * tx) * (1 - ty) + (d * (1 - tx) + e * tx) * ty;
  }
}

/** Removes blue and violet ballpoint ink; never reads or writes outside the buffers. */
export function suppressBlueInk(img: RasterImage, options: BlueInkOptions = {}): BlueInkResult {
  const core = options.coreThreshold ?? 0.2;
  const edge = options.edgeThreshold ?? 0.09;
  const minBright = options.minBrightness ?? 0.06;
  const { width: w, height: h } = img;
  const paper = estimatePaper(img);
  const score = new Float32Array(w * h); // blueness, negative where not eligible
  const brightness = new Float32Array(w * h); // mean paper-relative brightness
  const p: [number, number, number] = [255, 255, 255];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      paperAt(paper, x, y, p);
      const r = (img.data[i] ?? 0) / Math.max(1, p[0]);
      const g = (img.data[i + 1] ?? 0) / Math.max(1, p[1]);
      const b = (img.data[i + 2] ?? 0) / Math.max(1, p[2]);
      const bright = (r + g + b) / 3;
      brightness[y * w + x] = bright;
      if (bright < minBright || bright > 1.02) {
        score[y * w + x] = -1;
        continue;
      }
      // Ink: blue/violet, i.e. blue is not absorbed while red and/or green are.
      score[y * w + x] = b >= r && b >= g * 0.9 ? b - Math.min(r, g) : -1;
    }
  }
  const seed = new Uint8Array(w * h);
  const soft = new Uint8Array(w * h);
  for (let i = 0; i < score.length; i++) {
    const s = score[i] ?? -1;
    if (s >= core) seed[i] = 1;
    else if (s >= edge) soft[i] = 1;
  }
  // Hysteresis: soft pixels join the mask only when they touch a certain-ink pixel.
  const nearSeed = dilate(seed, w, h, 2);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = seed[i] || (soft[i] && nearSeed[i]) ? 1 : 0;
  const grown = dilate(mask, w, h, 1);

  // Ink over black print is darker than ink over bare paper: the print is still under there.
  // Unmix linearly between the darkest (print under the ink) and the usual (paper under it)
  // brightness of the stroke pixels, and paint print-dark where print is, paper elsewhere. With
  // no clearly darker population (nothing under the ink) every pixel becomes paper.
  const seedBright: number[] = [];
  for (let i = 0; i < seed.length; i++) if (seed[i]) seedBright.push(brightness[i] ?? 0);
  seedBright.sort((a, b) => a - b);
  const at = (q: number): number => seedBright[Math.floor(seedBright.length * q)] ?? 0.4;
  const hi = at(0.6);
  const lo = at(0.03);
  const hasPrintBelow = hi > 0 && lo / hi < 0.85;

  const out = cloneImage(img);
  let masked = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!grown[y * w + x]) continue;
      const i = (y * w + x) * 4;
      // The dilation ring may contain black print touching the stroke; keep a pixel that is
      // neutral and dark (print), repaint only what is coloured or already part of the mask.
      if (!mask[y * w + x]) {
        const s = score[y * w + x] ?? -1;
        if (s < edge * 0.5) continue;
      }
      paperAt(paper, x, y, p);
      // 0 = black print under the ink, 1 = bare paper under it.
      const t = hasPrintBelow
        ? Math.min(1, Math.max(0, ((brightness[y * w + x] ?? 1) - lo) / Math.max(1e-3, hi - lo)))
        : 1;
      const k = 0.12 + 0.88 * t;
      out.data[i] = Math.round(p[0] * k);
      out.data[i + 1] = Math.round(p[1] * k);
      out.data[i + 2] = Math.round(p[2] * k);
      masked++;
    }
  }
  return { image: out, maskedPixels: masked, maskedFraction: masked / (w * h) };
}
