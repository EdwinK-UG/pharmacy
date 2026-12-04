/**
 * Tiny pure-TypeScript raster helpers for the photo reader's preprocessing (blue-ink suppression,
 * deskew). They work on plain RGBA buffers so the same code runs in the browser (app and
 * evaluation harness) and in Node unit tests, with no DOM, canvas or native dependency.
 */

/** RGBA, 8 bits per channel, row-major (the same layout as the DOM `ImageData`). */
export interface RasterImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  /** Size of the photo this was decoded from, when it was scaled down on decoding. */
  sourceWidth?: number;
  sourceHeight?: number;
}

export function createImage(
  width: number,
  height: number,
  fill: readonly [number, number, number] = [255, 255, 255],
): RasterImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

export function cloneImage(img: RasterImage): RasterImage {
  return { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
}

/** Rec. 601 luma, 0..255. */
export function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

export interface GrayImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Box-average downscale to a grey image whose longest side is at most `maxSide`. */
export function toGrayDownscaled(
  img: RasterImage,
  maxSide: number,
): { gray: GrayImage; scale: number } {
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8Array(w * h);
  const sx = img.width / w;
  const sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor((y + 1) * sy)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor((x + 1) * sx)));
      let sum = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * img.width + xx) * 4;
          sum += luma(img.data[i] ?? 0, img.data[i + 1] ?? 0, img.data[i + 2] ?? 0);
          n++;
        }
      }
      out[y * w + x] = Math.round(sum / n);
    }
  }
  return { gray: { width: w, height: h, data: out }, scale: w / img.width };
}

/** Otsu threshold of a grey image (optionally only where `mask` is non-zero). */
export function otsuThreshold(gray: GrayImage, mask?: Uint8Array): number {
  const hist = new Array<number>(256).fill(0);
  let total = 0;
  for (let i = 0; i < gray.data.length; i++) {
    if (mask && !mask[i]) continue;
    hist[gray.data[i] ?? 0] = (hist[gray.data[i] ?? 0] ?? 0) + 1;
    total++;
  }
  if (total === 0) return 128;
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * (hist[t] ?? 0);
  let wB = 0;
  let sumB = 0;
  let best = 0;
  let bestT = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t] ?? 0;
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * (hist[t] ?? 0);
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      bestT = t;
    }
  }
  return bestT;
}

/** 3x3 box blur of a grey image (edges clamped). */
export function boxBlur3(gray: GrayImage): GrayImage {
  const { width: w, height: h } = gray;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.min(h - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(w - 1, Math.max(0, x + dx));
          s += gray.data[yy * w + xx] ?? 0;
        }
      }
      out[y * w + x] = Math.round(s / 9);
    }
  }
  return { width: w, height: h, data: out };
}

/** Binary dilation with a (2r+1)^2 square (separable). */
export function dilate(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let dx = -r; dx <= r && !v; dx++) {
        const xx = x + dx;
        if (xx >= 0 && xx < w && mask[y * w + xx]) v = 1;
      }
      tmp[y * w + x] = v;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let dy = -r; dy <= r && !v; dy++) {
        const yy = y + dy;
        if (yy >= 0 && yy < h && tmp[yy * w + x]) v = 1;
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

/** Binary erosion with a (2r+1)^2 square; pixels outside the image count as set. */
export function erode(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < inv.length; i++) inv[i] = mask[i] ? 0 : 1;
  const d = dilate(inv, w, h, r);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = d[i] ? 0 : 1;
  return out;
}

/** Bilinear sample of one channel; coordinates outside the image are clamped to the edge. */
export function sampleChannel(img: RasterImage, x: number, y: number, ch: number): number {
  const cx = Math.min(img.width - 1, Math.max(0, x));
  const cy = Math.min(img.height - 1, Math.max(0, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(img.width - 1, x0 + 1);
  const y1 = Math.min(img.height - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const w = img.width;
  const a = img.data[(y0 * w + x0) * 4 + ch] ?? 0;
  const b = img.data[(y0 * w + x1) * 4 + ch] ?? 0;
  const c = img.data[(y1 * w + x0) * 4 + ch] ?? 0;
  const d = img.data[(y1 * w + x1) * 4 + ch] ?? 0;
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
}

/** Rotates by whole quarter turns clockwise (0..3). Pure pixel moves, no resampling. */
export function rotateQuarterTurns(img: RasterImage, turns: number): RasterImage {
  const t = ((Math.round(turns) % 4) + 4) % 4;
  if (t === 0) return img;
  const { width: w, height: h } = img;
  const ow = t === 2 ? w : h;
  const oh = t === 2 ? h : w;
  const out = new Uint8ClampedArray(ow * oh * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // destination of source pixel (x, y) after t clockwise quarter turns
      const dx = t === 1 ? h - 1 - y : t === 2 ? w - 1 - x : y;
      const dy = t === 1 ? x : t === 2 ? h - 1 - y : w - 1 - x;
      const si = (y * w + x) * 4;
      const di = (dy * ow + dx) * 4;
      out[di] = img.data[si] ?? 0;
      out[di + 1] = img.data[si + 1] ?? 0;
      out[di + 2] = img.data[si + 2] ?? 0;
      out[di + 3] = img.data[si + 3] ?? 255;
    }
  }
  return { width: ow, height: oh, data: out };
}

/** Box-average downscale of an RGBA image so its longest side is at most `maxSide` (never upscales). */
export function downscaleRaster(img: RasterImage, maxSide: number): RasterImage {
  const k = Math.min(1, maxSide / Math.max(img.width, img.height));
  if (k >= 1) return img;
  const w = Math.max(1, Math.round(img.width * k));
  const h = Math.max(1, Math.round(img.height * k));
  const out = new Uint8ClampedArray(w * h * 4);
  const sx = img.width / w;
  const sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor((y + 1) * sy)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor((x + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * img.width + xx) * 4;
          r += img.data[i] ?? 0;
          g += img.data[i + 1] ?? 0;
          b += img.data[i + 2] ?? 0;
          n++;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}
