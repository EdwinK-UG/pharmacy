import {
  boxBlur3,
  createImage,
  dilate,
  erode,
  otsuThreshold,
  sampleChannel,
  toGrayDownscaled,
  type GrayImage,
  type RasterImage,
} from './image.js';

/**
 * Deskew / perspective correction of a photographed page (reader improvement 2b).
 *
 *  1. Find the sheet: the biggest bright blob of the (downscaled) photo, the paper on a dark
 *     folder. Its four extreme points are the page corners.
 *  2. A sane quadrilateral (convex, big enough, corners about right angles, not cut off by the frame)
 *     is warped to an upright rectangle with a homography (bilinear sampling).
 *  3. Otherwise, or after the warp, the residual text skew is measured with a projection profile
 *     (the angle at which text lines are sharpest) and removed by a rotation.
 *  4. When neither is trustworthy the image is returned UNCHANGED (`method: 'none'`, with the
 *     reason): the reader then behaves exactly as without the flag.
 */

export type Point = readonly [number, number];
export type Quad = readonly [Point, Point, Point, Point]; // TL, TR, BR, BL

export interface DeskewOptions {
  /** The warped page is at most this many pixels on its longest side (default 2400). */
  maxOutputSide?: number;
  /** The text-skew search covers +-this many degrees (default 12). */
  maxSkewDeg?: number;
}

export interface DeskewResult {
  image: RasterImage;
  method: 'perspective' | 'rotate' | 'none';
  /** Text skew removed, degrees (positive = the page was rotated clockwise). */
  angleDeg: number;
  /** The page corners found in the INPUT image (perspective only). */
  quad: Quad | null;
  /** Why nothing (or only a rotation) was done, for the evaluation report. */
  reason: string | null;
}

// ------------------------------------------------------------------------------------------
// Homography
// ------------------------------------------------------------------------------------------

/** 3x3 homography H (row-major, h22 = 1) mapping `from[i]` to `to[i]`. */
export function homographyFrom4(from: Quad, to: Quad): number[] | null {
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i] as Point;
    const [u, v] = to[i] as Point;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  // Gaussian elimination with partial pivoting on the 8x9 augmented matrix.
  for (let col = 0; col < 8; col++) {
    let piv = col;
    for (let r = col + 1; r < 8; r++) {
      if (Math.abs(A[r]?.[col] ?? 0) > Math.abs(A[piv]?.[col] ?? 0)) piv = r;
    }
    const pivRow = A[piv];
    if (!pivRow || Math.abs(pivRow[col] ?? 0) < 1e-10) return null;
    [A[col], A[piv]] = [A[piv] as number[], A[col] as number[]];
    const cur = A[col] as number[];
    const d = cur[col] ?? 1;
    for (let c = col; c < 9; c++) cur[c] = (cur[c] ?? 0) / d;
    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const row = A[r] as number[];
      const f = row[col] ?? 0;
      if (f === 0) continue;
      for (let c = col; c < 9; c++) row[c] = (row[c] ?? 0) - f * (cur[c] ?? 0);
    }
  }
  const h = A.map((row) => row[8] ?? 0);
  return [...h, 1];
}

function applyH(H: readonly number[], x: number, y: number): [number, number] {
  const w = (H[6] ?? 0) * x + (H[7] ?? 0) * y + (H[8] ?? 1);
  return [
    ((H[0] ?? 0) * x + (H[1] ?? 0) * y + (H[2] ?? 0)) / w,
    ((H[3] ?? 0) * x + (H[4] ?? 0) * y + (H[5] ?? 0)) / w,
  ];
}

/**
 * Renders `src` into a new `outW` x `outH` image. `outToSrc` maps an OUTPUT pixel to the source
 * position (a homography from the output rectangle to the source quad).
 */
export function warpPerspective(
  src: RasterImage,
  outToSrc: readonly number[],
  outW: number,
  outH: number,
): RasterImage {
  const out = createImage(outW, outH);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const [sx, sy] = applyH(outToSrc, x + 0.5, y + 0.5);
      const i = (y * outW + x) * 4;
      out.data[i] = sampleChannel(src, sx - 0.5, sy - 0.5, 0);
      out.data[i + 1] = sampleChannel(src, sx - 0.5, sy - 0.5, 1);
      out.data[i + 2] = sampleChannel(src, sx - 0.5, sy - 0.5, 2);
      out.data[i + 3] = 255;
    }
  }
  return out;
}

/** Rotates by `deg` degrees clockwise about the centre (edges replicated). */
export function rotateImage(src: RasterImage, deg: number): RasterImage {
  const out = createImage(src.width, src.height);
  const a = (deg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const cx = src.width / 2;
  const cy = src.height / 2;
  for (let y = 0; y < src.height; y++) {
    for (let x = 0; x < src.width; x++) {
      // Inverse mapping of a clockwise rotation (y axis points down).
      const dx = x - cx;
      const dy = y - cy;
      const sx = cos * dx + sin * dy + cx;
      const sy = -sin * dx + cos * dy + cy;
      const i = (y * src.width + x) * 4;
      out.data[i] = sampleChannel(src, sx, sy, 0);
      out.data[i + 1] = sampleChannel(src, sx, sy, 1);
      out.data[i + 2] = sampleChannel(src, sx, sy, 2);
      out.data[i + 3] = 255;
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------
// Finding the sheet
// ------------------------------------------------------------------------------------------

interface Blob {
  mask: Uint8Array;
  area: number;
}

function largestComponent(bin: Uint8Array, w: number, h: number): Blob {
  const label = new Int32Array(w * h);
  let best: { id: number; area: number } = { id: 0, area: 0 };
  let nextId = 1;
  const stack: number[] = [];
  for (let start = 0; start < bin.length; start++) {
    if (!bin[start] || label[start]) continue;
    const id = nextId++;
    let area = 0;
    stack.push(start);
    label[start] = id;
    while (stack.length) {
      const p = stack.pop() as number;
      area++;
      const x = p % w;
      const y = (p - x) / w;
      if (x > 0 && bin[p - 1] && !label[p - 1]) {
        label[p - 1] = id;
        stack.push(p - 1);
      }
      if (x < w - 1 && bin[p + 1] && !label[p + 1]) {
        label[p + 1] = id;
        stack.push(p + 1);
      }
      if (y > 0 && bin[p - w] && !label[p - w]) {
        label[p - w] = id;
        stack.push(p - w);
      }
      if (y < h - 1 && bin[p + w] && !label[p + w]) {
        label[p + w] = id;
        stack.push(p + w);
      }
    }
    if (area > best.area) best = { id, area };
  }
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = label[i] === best.id && best.id > 0 ? 1 : 0;
  return { mask, area: best.area };
}

interface PaperFind {
  /** Paper blob with print holes closed. */
  closed: Uint8Array;
  gray: GrayImage;
  scale: number;
  area: number;
}

function findPaper(img: RasterImage): PaperFind {
  const { gray, scale } = toGrayDownscaled(img, 480);
  const blur = boxBlur3(gray);
  const { width: w, height: h } = gray;
  const thr = otsuThreshold(blur);
  const bright = new Uint8Array(w * h);
  for (let i = 0; i < bright.length; i++) bright[i] = (blur.data[i] ?? 0) > thr ? 1 : 0;
  // Close the print (small dark holes), then open to cut thin bridges to the background.
  const closed1 = erode(dilate(bright, w, h, 3), w, h, 3);
  const opened = dilate(erode(closed1, w, h, 2), w, h, 2);
  const blob = largestComponent(opened, w, h);
  return { closed: blob.mask, gray, scale, area: blob.area };
}

function cross(o: Point, a: Point, b: Point): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function dist(a: Point, b: Point): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function cornerAngleDeg(prev: Point, c: Point, next: Point): number {
  const v1: Point = [prev[0] - c[0], prev[1] - c[1]];
  const v2: Point = [next[0] - c[0], next[1] - c[1]];
  const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1);
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
}

/** The four page corners (in the small image's pixels) or the reason there are none. */
export function detectPageQuad(
  paper: Pick<PaperFind, 'closed' | 'gray' | 'area'>,
): { quad: Quad } | { reason: string } {
  const { closed, gray, area } = paper;
  const { width: w, height: h } = gray;
  if (area < 0.25 * w * h) return { reason: 'page not found (bright region too small)' };
  // Cut off by the frame? Count blob pixels on each border line.
  const side = { top: 0, bottom: 0, left: 0, right: 0 };
  for (let x = 0; x < w; x++) {
    if (closed[x]) side.top++;
    if (closed[(h - 1) * w + x]) side.bottom++;
  }
  for (let y = 0; y < h; y++) {
    if (closed[y * w]) side.left++;
    if (closed[y * w + w - 1]) side.right++;
  }
  const touching =
    (side.top > 0.25 * w ? 1 : 0) +
    (side.bottom > 0.25 * w ? 1 : 0) +
    (side.left > 0.25 * h ? 1 : 0) +
    (side.right > 0.25 * h ? 1 : 0);
  if (touching >= 1) return { reason: 'page edge is outside the frame' };

  let tl: Point = [0, 0];
  let tr: Point = [0, 0];
  let br: Point = [0, 0];
  let bl: Point = [0, 0];
  let minS = Infinity;
  let maxS = -Infinity;
  let minD = Infinity;
  let maxD = -Infinity;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!closed[y * w + x]) continue;
      const s = x + y;
      const d = x - y;
      if (s < minS) {
        minS = s;
        tl = [x, y];
      }
      if (s > maxS) {
        maxS = s;
        br = [x + 1, y + 1];
      }
      if (d > maxD) {
        maxD = d;
        tr = [x + 1, y];
      }
      if (d < minD) {
        minD = d;
        bl = [x, y + 1];
      }
    }
  }
  const quad: Quad = [tl, tr, br, bl];
  const crosses = [cross(tl, tr, br), cross(tr, br, bl), cross(br, bl, tl), cross(bl, tl, tr)];
  if (!(crosses.every((c) => c > 0) || crosses.every((c) => c < 0))) {
    return { reason: 'page outline is not a convex quadrilateral' };
  }
  const shortest = Math.min(dist(tl, tr), dist(tr, br), dist(br, bl), dist(bl, tl));
  if (shortest < 0.25 * Math.min(w, h)) return { reason: 'page outline too small' };
  for (const [a, c, b] of [
    [bl, tl, tr],
    [tl, tr, br],
    [tr, br, bl],
    [br, bl, tl],
  ] as const) {
    const ang = cornerAngleDeg(a, c, b);
    if (ang < 55 || ang > 125) return { reason: 'page corners are not roughly square' };
  }
  // The quad must explain the blob: a blob much smaller than its quad is a mis-detected shape.
  const quadArea = Math.abs(cross(tl, tr, br) + cross(tl, br, bl)) / 2;
  if (area < 0.8 * quadArea) return { reason: 'page outline does not fit the bright region' };
  return { quad };
}

// ------------------------------------------------------------------------------------------
// Text skew
// ------------------------------------------------------------------------------------------

/**
 * Angle (degrees, clockwise-positive) by which the text lines of the page are rotated, or null when
 * there is too little text to say. Uses the sharpness of the horizontal projection profile.
 */
export function estimateTextSkewDeg(
  img: RasterImage,
  maxSkewDeg = 12,
  region?: { closed: Uint8Array; gray: GrayImage },
): { angleDeg: number; gain: number } | null {
  let gray: GrayImage;
  let inside: Uint8Array | undefined;
  if (region) {
    gray = region.gray;
    inside = region.closed;
  } else {
    gray = toGrayDownscaled(img, 600).gray;
  }
  const { width: w, height: h } = gray;
  const thr = otsuThreshold(gray, inside);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (inside && !inside[i]) continue;
      if ((gray.data[i] ?? 255) < thr * 0.8) {
        xs.push(x - w / 2);
        ys.push(y - h / 2);
      }
    }
  }
  if (xs.length < 400) return null;
  const bins = h * 2;
  const score = (deg: number): number => {
    const a = (deg * Math.PI) / 180;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const hist = new Float64Array(bins + 4);
    for (let k = 0; k < xs.length; k++) {
      // Rotating the points by -deg (clockwise skew `deg` undone): y' = y cos - x sin.
      const yy = (ys[k] as number) * cos - (xs[k] as number) * sin;
      const b = Math.round(yy + bins / 2);
      if (b >= 0 && b < bins) hist[b] = (hist[b] ?? 0) + 1;
    }
    let s = 0;
    for (let b = 1; b < bins; b++) {
      const d = (hist[b] ?? 0) - (hist[b - 1] ?? 0);
      s += d * d; // sharp row edges maximise the squared first difference
    }
    return s;
  };
  let best = 0;
  let bestScore = -1;
  const base = score(0);
  for (let deg = -maxSkewDeg; deg <= maxSkewDeg + 1e-9; deg += 0.5) {
    const s = score(deg);
    if (s > bestScore) {
      bestScore = s;
      best = deg;
    }
  }
  for (let deg = best - 0.5; deg <= best + 0.5 + 1e-9; deg += 0.1) {
    const s = score(deg);
    if (s > bestScore) {
      bestScore = s;
      best = deg;
    }
  }
  return { angleDeg: best, gain: base > 0 ? bestScore / base : 1 };
}

// ------------------------------------------------------------------------------------------
// The whole step
// ------------------------------------------------------------------------------------------

/** Straightens a photographed page; returns the input unchanged when nothing reliable is found. */
export function deskewDocument(img: RasterImage, options: DeskewOptions = {}): DeskewResult {
  const maxOut = options.maxOutputSide ?? 2400;
  const maxSkew = options.maxSkewDeg ?? 12;
  const paper = findPaper(img);
  const found = detectPageQuad(paper);

  if ('quad' in found) {
    const q = found.quad;
    const inv = 1 / paper.scale;
    const quad: Quad = [
      [q[0][0] * inv, q[0][1] * inv],
      [q[1][0] * inv, q[1][1] * inv],
      [q[2][0] * inv, q[2][1] * inv],
      [q[3][0] * inv, q[3][1] * inv],
    ];
    let outW = Math.max(dist(quad[0], quad[1]), dist(quad[3], quad[2]));
    let outH = Math.max(dist(quad[0], quad[3]), dist(quad[1], quad[2]));
    const k = Math.min(1, maxOut / Math.max(outW, outH));
    outW = Math.max(16, Math.round(outW * k));
    outH = Math.max(16, Math.round(outH * k));
    const rect: Quad = [
      [0, 0],
      [outW, 0],
      [outW, outH],
      [0, outH],
    ];
    const H = homographyFrom4(rect, quad);
    if (H) {
      let warped = warpPerspective(img, H, outW, outH);
      let angleDeg = 0;
      const skew = estimateTextSkewDeg(warped, 4);
      if (skew && Math.abs(skew.angleDeg) >= 0.4 && skew.gain > 1.05) {
        warped = rotateImage(warped, -skew.angleDeg);
        angleDeg = skew.angleDeg;
      }
      return { image: warped, method: 'perspective', angleDeg, quad, reason: null };
    }
  }

  const reason = 'reason' in found ? found.reason : 'homography failed';
  const skew = estimateTextSkewDeg(
    img,
    maxSkew,
    paper.area > 0.1 * paper.gray.data.length
      ? { closed: paper.closed, gray: paper.gray }
      : undefined,
  );
  if (skew && Math.abs(skew.angleDeg) >= 0.4 && skew.gain > 1.05) {
    return {
      image: rotateImage(img, -skew.angleDeg),
      method: 'rotate',
      angleDeg: skew.angleDeg,
      quad: null,
      reason,
    };
  }
  return { image: img, method: 'none', angleDeg: 0, quad: null, reason };
}
