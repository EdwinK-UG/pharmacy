import { weakLots, lotSheet, recheckedLots } from './lot-recheck.js';
import { suppressBlueInk, type BlueInkResult } from './blue-ink.js';
import { deskewDocument, type DeskewResult } from './deskew.js';
import { downscaleRaster, rotateQuarterTurns, type RasterImage } from './image.js';
import { candidateTurns, looksUpright, orientationStats, ROTATION_MARGIN } from './orientation.js';
import {
  reconstructInvoiceFromPages,
  type PhotoColumnLayout,
  type ReconstructFlags,
  type ReconstructResult,
} from './layout.js';
import type { DraftInvoiceLine, PositionedTextToken } from './types.js';

/**
 * The photo reader (PLAN §5.2 T1): preprocess -> PaddleOCR -> table reconstruction. ONE code path
 * shared by the app (`apps/web/src/receiving/ocr-extractor.ts`) and the evaluation harness
 * (`pnpm reader:eval`, which runs this same module in headless Chromium), so a number measured by
 * the harness is a number the app would get. Everything here is offline: the only I/O is the
 * injected OCR engine and raster codec.
 */

export interface ReaderFlags extends ReconstructFlags {
  /** 2a: blue/violet ballpoint suppression before OCR. */
  blueInk: boolean;
  /** Re-read ambiguous lots using the same local engine. */
  lotRecheck: boolean;
  /** 2b: page edge detection, perspective correction and deskew before OCR. */
  deskew: boolean;
  /** 2c: NDA / non-drug suggestions for lines the catalogue did not match (used by the app and eval). */
  reference: boolean;
}

export const READER_FLAGS_NONE: ReaderFlags = {
  blueInk: false,
  lotRecheck: false,
  deskew: false,
  reference: false,
  layoutMemory: false,
  rowCheck: false,
  cleanup: false,
  hdrName: false,
  hdrExpiry: false,
  hdrQty: false,
  hdrRate: false,
  dataColumns: false,
  printedRows: false,
};

export const READER_FLAGS_ALL: ReaderFlags = {
  blueInk: true,
  lotRecheck: true,
  deskew: true,
  reference: true,
  layoutMemory: true,
  rowCheck: true,
  cleanup: true,
  hdrName: true,
  hdrExpiry: true,
  hdrQty: true,
  hdrRate: true,
  dataColumns: true,
  printedRows: true,
};

/**
 * What the app uses until the private-set A/B (docs/READER_EVAL.md) says otherwise: the logic-only
 * improvements are on; the two image-preprocessing steps are off because they change the picture
 * the OCR sees. Override in the browser with `localStorage['dawa.reader.flags']` (see `parseReaderFlags`).
 */
export const DEFAULT_READER_FLAGS: ReaderFlags = {
  ...READER_FLAGS_NONE,
  reference: true,
  layoutMemory: true,
  rowCheck: true,
  cleanup: true,
  dataColumns: true,
};

export const READER_FLAG_NAMES = {
  'blue-ink': 'blueInk',
  deskew: 'deskew',
  reference: 'reference',
  'layout-memory': 'layoutMemory',
  'row-check': 'rowCheck',
  cleanup: 'cleanup',
  // extra header words, one flag per group; off by default until the private set shows each is safe
  'hdr-name': 'hdrName',
  'hdr-expiry': 'hdrExpiry',
  'hdr-qty': 'hdrQty',
  'hdr-rate': 'hdrRate',
  // a page with no header row: columns worked out from the rows whose qty x rate = amount
  'data-columns': 'dataColumns',
  'printed-rows': 'printedRows',
  'lot-recheck': 'lotRecheck',
} as const satisfies Record<string, keyof ReaderFlags>;

/**
 * "none", "all", "default", or a comma list of flag names, optionally with +/- relative to the
 * default: `blue-ink,deskew` (exactly those), `+blue-ink,-cleanup` (default plus/minus).
 */
export function parseReaderFlags(spec: string | null | undefined): ReaderFlags {
  const text = (spec ?? '').trim().toLowerCase();
  // `ocr-max-side=N` is a setting, not a flag (see `parseOcrMaxSide`): ignore it here.
  const flagText = text
    .split(/[\s,]+/)
    .filter((p) => p && !p.replace(/^[+-]/, '').startsWith('ocr-max-side='))
    .join(',');
  if (flagText === '' || flagText === 'default') return { ...DEFAULT_READER_FLAGS };
  if (flagText === 'none' || flagText === 'baseline') return { ...READER_FLAGS_NONE };
  if (flagText === 'all') return { ...READER_FLAGS_ALL };
  const parts = flagText.split(',').filter(Boolean);
  const relative = parts.some((p) => p.startsWith('+') || p.startsWith('-'));
  const flags: ReaderFlags = relative ? { ...DEFAULT_READER_FLAGS } : { ...READER_FLAGS_NONE };
  for (const part of parts) {
    const on = !part.startsWith('-');
    const name = part.replace(/^[+-]/, '');
    const key = (READER_FLAG_NAMES as Record<string, keyof ReaderFlags | undefined>)[name];
    if (!key) throw new Error(`Unknown reader flag "${name}"`);
    flags[key] = on;
  }
  return flags;
}

/**
 * The OCR picture size from the same setting string as the flags: `ocr-max-side=3000` (800..6000),
 * for example `all,ocr-max-side=3000`. Undefined when absent or out of range (the default applies).
 * Lets a pilot PC go back to a larger (or smaller) picture without a new release.
 */
export function parseOcrMaxSide(spec: string | null | undefined): number | undefined {
  const m = /(?:^|[\s,])[+-]?ocr-max-side=(\d{3,5})(?=$|[\s,])/i.exec(spec ?? '');
  const n = m?.[1] ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n >= 800 && n <= 6000 ? n : undefined;
}

export function describeReaderFlags(flags: ReaderFlags): string {
  const on = (Object.entries(READER_FLAG_NAMES) as Array<[string, keyof ReaderFlags]>)
    .filter(([, key]) => flags[key])
    .map(([name]) => name);
  return on.length === 0 ? 'baseline' : on.join('+');
}

// ------------------------------------------------------------------------------------------
// OCR engine and raster codec (injected)
// ------------------------------------------------------------------------------------------

export interface OcrBoxItem {
  text?: string;
  confidence?: number;
  score?: number;
  poly?: Array<[number, number] | number[]>;
  box?: Array<[number, number] | number[]>;
}

export interface OcrEngine {
  predict(input: Blob): Promise<Array<{ items: OcrBoxItem[] }>>;
}

/** Decodes an image Blob to pixels and encodes pixels back to an image Blob (browser canvas). */
export interface RasterCodec {
  decode(blob: Blob, maxSide: number): Promise<RasterImage>;
  encode(img: RasterImage): Promise<Blob>;
}

export function ocrItemsToTokens(items: readonly OcrBoxItem[]): PositionedTextToken[] {
  const tokens: PositionedTextToken[] = [];
  for (const item of items) {
    const text = (item.text ?? '').trim();
    if (!text) continue;
    const pts = item.poly ?? item.box ?? [];
    let minX = 0;
    let maxX = 40;
    let minY = 0;
    let maxY = 14;
    if (pts.length > 0) {
      const xs = pts.map((p) => p[0] ?? 0);
      const ys = pts.map((p) => p[1] ?? 0);
      minX = Math.min(...xs);
      maxX = Math.max(...xs);
      minY = Math.min(...ys);
      maxY = Math.max(...ys);
    }
    tokens.push({
      text,
      x: minX,
      y: minY,
      width: Math.max(10, maxX - minX),
      height: Math.max(10, maxY - minY),
      confidence: item.confidence ?? item.score ?? 0.85,
    });
  }
  return tokens;
}

/** Canvas based codec for browsers (and headless Chromium). */
export function browserRasterCodec(): RasterCodec {
  interface Ctx2d {
    drawImage(img: unknown, x: number, y: number, w: number, h: number): void;
    getImageData(x: number, y: number, w: number, h: number): RasterImage;
    putImageData(d: unknown, x: number, y: number): void;
    createImageData(w: number, h: number): RasterImage;
  }
  interface CanvasLike {
    width: number;
    height: number;
    getContext(kind: '2d'): Ctx2d | null;
    convertToBlob?: (o: { type: string; quality?: number }) => Promise<Blob>;
    toBlob?: (cb: (b: Blob | null) => void, type: string, quality?: number) => void;
  }
  const g = globalThis as unknown as {
    createImageBitmap(
      b: Blob,
      o?: unknown,
    ): Promise<{ width: number; height: number; close(): void }>;
    OffscreenCanvas?: new (w: number, h: number) => CanvasLike;
    document?: { createElement(tag: 'canvas'): CanvasLike };
    ImageData: new (data: Uint8ClampedArray, w: number, h: number) => unknown;
  };
  const makeCanvas = (w: number, h: number): CanvasLike => {
    if (g.OffscreenCanvas) return new g.OffscreenCanvas(w, h);
    if (!g.document) throw new Error('No canvas available');
    const c = g.document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  };
  return {
    async decode(blob, maxSide) {
      const bmp = await g.createImageBitmap(blob);
      const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * k));
      const h = Math.max(1, Math.round(bmp.height * k));
      const canvas = makeCanvas(w, h);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('2D canvas context unavailable');
      ctx.drawImage(bmp, 0, 0, w, h);
      const srcW = bmp.width;
      const srcH = bmp.height;
      bmp.close();
      const d = ctx.getImageData(0, 0, w, h);
      return {
        width: w,
        height: h,
        data: new Uint8ClampedArray(d.data),
        sourceWidth: srcW,
        sourceHeight: srcH,
      };
    },
    async encode(img) {
      const canvas = makeCanvas(img.width, img.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('2D canvas context unavailable');
      ctx.putImageData(new g.ImageData(img.data, img.width, img.height), 0, 0);
      if (canvas.convertToBlob) return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
      const toBlob = canvas.toBlob?.bind(canvas);
      if (!toBlob) throw new Error('Cannot encode canvas');
      return new Promise<Blob>((resolve, reject) => {
        toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Canvas encode failed'))),
          'image/jpeg',
          0.95,
        );
      });
    },
  };
}

// ------------------------------------------------------------------------------------------
// The reader
// ------------------------------------------------------------------------------------------

export interface PhotoReadOptions {
  flags: ReaderFlags;
  /** The supplier's saved layout, used when `flags.layoutMemory` is on. */
  template?: PhotoColumnLayout | null;
  /** Columns confirmed or corrected by the clerk (always used when given). */
  columnOverride?: PhotoColumnLayout | null;
  codec?: RasterCodec;
  /**
   * Longest side of the picture the OCR reads (default 2200). OCR time grows with the pixels: a 12 MP
   * photo takes about twice as long at 4000 px as at 2200 px, with the same text found. A photo no
   * larger than this goes to the OCR untouched.
   */
  maxDecodeSide?: number;
}

export interface PagePreprocessInfo {
  /** Clockwise degrees the photo was turned to make the text upright (always on; 0 = as stored). */
  rotationDeg: 0 | 90 | 180 | 270;
  /** Orientation probe passes run (0 when the first pass already looked upright). */
  orientationProbes: number;
  blueInk: { maskedFraction: number } | null;
  deskew: { method: DeskewResult['method']; angleDeg: number; reason: string | null } | null;
}

export interface PhotoPageResult {
  layoutRows?: DraftInvoiceLine[] | undefined;
  tokens: PositionedTextToken[];
  width: number;
  /** `width` is the reach of the text (the page was not preprocessed), not the photo's size. */
  widthEstimated?: boolean;
  height: number;
  preprocess: PagePreprocessInfo;
  timings: { preprocessMs: number; ocrMs: number; orientationMs: number };
}

export interface PhotoReadResult {
  draft: ReconstructResult;
  pages: PhotoPageResult[];
}

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Preprocesses one photo according to the flags; returns the Blob to OCR and what was done. */
export async function preprocessPhoto(
  file: Blob,
  options: Pick<PhotoReadOptions, 'flags' | 'codec' | 'maxDecodeSide'> & {
    /** Clockwise quarter turns to apply first (orientation fix). */
    quarterTurns?: number;
    /** The photo already decoded (at `maxDecodeSide`): saves decoding it again. */
    decoded?: RasterImage | null;
  },
): Promise<{
  blob: Blob;
  info: PagePreprocessInfo;
  size: { width: number; height: number } | null;
}> {
  const { flags } = options;
  const turns = (((options.quarterTurns ?? 0) % 4) + 4) % 4;
  const info: PagePreprocessInfo = {
    rotationDeg: (turns * 90) as PagePreprocessInfo['rotationDeg'],
    orientationProbes: 0,
    blueInk: null,
    deskew: null,
  };
  const cap = options.maxDecodeSide ?? DEFAULT_OCR_MAX_SIDE;
  const decoded = options.decoded ?? null;
  // Untouched when nothing is to be done and the photo is not larger than the OCR needs.
  const tooBig =
    decoded !== null &&
    Math.max(decoded.sourceWidth ?? decoded.width, decoded.sourceHeight ?? decoded.height) >
      Math.max(decoded.width, decoded.height) + 1;
  if (!flags.blueInk && !flags.deskew && turns === 0 && !tooBig)
    return { blob: file, info, size: null };
  const codec = options.codec ?? browserRasterCodec();
  let img = rotateQuarterTurns(decoded ?? (await codec.decode(file, cap)), turns);
  if (flags.blueInk) {
    const r: BlueInkResult = suppressBlueInk(img);
    img = r.image;
    info.blueInk = { maskedFraction: r.maskedFraction };
  }
  if (flags.deskew) {
    const r = deskewDocument(img);
    img = r.image;
    info.deskew = { method: r.method, angleDeg: r.angleDeg, reason: r.reason };
  }
  return { blob: await codec.encode(img), info, size: { width: img.width, height: img.height } };
}

/** Longest side of the picture the OCR reads when the app does not say otherwise. */
const DEFAULT_OCR_MAX_SIDE = 2200;

/** Longest side of the downscaled copy used to try other orientations. */
const PROBE_SIDE = 768;

/** A probe that reads like upright text is accepted at once (no need to try the other turn). */
function probeLooksGood(stats: ReturnType<typeof orientationStats>): boolean {
  return stats.tokens >= 8 && stats.medianAspect >= 1 && stats.meanConfidence >= 0.75;
}

/**
 * Preprocesses and OCRs the photos (no table reconstruction yet): one entry per photo, in order.
 *
 * Orientation is always checked. Photos stored sideways (landscape pixels, no EXIF tag; gallery and
 * WhatsApp images often are) or upside down read as tall thin boxes of single characters or as
 * gibberish, and no header is found. Cost is paid only by such pages:
 *  - a LANDSCAPE photo (invoices are portrait) skips the full pass: 90 then 270 degrees are tried on a
 *    `PROBE_SIDE` copy, the first that reads like text wins, then one full pass runs upright;
 *  - otherwise the full pass runs; if it does not look upright, the candidate turns are tried on the
 *    small copy, scored by `orientationStats`, and the page is read again if one clearly wins.
 * A page that already looks upright costs nothing extra.
 */
export async function readPhotoPages(
  files: readonly Blob[],
  ocr: OcrEngine,
  options: Pick<PhotoReadOptions, 'flags' | 'codec' | 'maxDecodeSide'>,
): Promise<PhotoPageResult[]> {
  const pages: PhotoPageResult[] = [];
  const canProbe = options.codec !== undefined || createImageBitmapAvailable();
  // The turn the previous photo needed (photos of one invoice are usually taken the same way up): tried
  // first on the next photo, so a rotated invoice pays for one small probe instead of a wasted full pass.
  let hintTurns = 0;
  for (const file of files) {
    const t0 = nowMs();
    let probes = 0;
    let orientationMs = 0;
    let turns = 0;
    let small: RasterImage | null = null;
    let firstTokens: PositionedTextToken[] | null = null;
    const codec = options.codec ?? browserRasterCodec();
    // Probe results by turn, so a turn is never OCRed twice for one page.
    const probed = new Map<number, ReturnType<typeof orientationStats>>();
    const probeScore = async (img: RasterImage, t: number) => {
      const hit = probed.get(t);
      if (hit) return hit;
      probes++;
      let st: ReturnType<typeof orientationStats>;
      try {
        const r = await ocr.predict(await codec.encode(rotateQuarterTurns(img, t)));
        st = orientationStats(ocrItemsToTokens(r[0]?.items ?? []));
      } catch {
        st = orientationStats([]); // a probe that fails never wins: the page stays as stored
      }
      probed.set(t, st);
      return st;
    };

    // One decode per page, at the size the OCR reads; the small probe copy is made from it.
    let decoded: RasterImage | null = null;
    if (canProbe) {
      try {
        decoded = await codec.decode(file, options.maxDecodeSide ?? DEFAULT_OCR_MAX_SIDE);
        small = downscaleRaster(decoded, PROBE_SIDE);
      } catch {
        decoded = null;
        small = null; // no decoder here: read as stored
      }
    }
    // Same turn as the previous photo: one small probe; accepted only if it reads like upright text.
    if (small && (hintTurns === 1 || hintTurns === 3)) {
      const tO = nowMs();
      const st = await probeScore(small, hintTurns);
      // Stricter than a landscape probe: an upside-down page also gives wide boxes, so the hinted
      // turn must read like real upright text (invoice words, or high confidence on real words).
      if (probeLooksGood(st) && looksUpright(st)) turns = hintTurns;
      orientationMs = nowMs() - tO;
    }
    // Landscape photo of a portrait document: try 90 / 270 before spending a full pass.
    if (small && turns === 0 && small.width >= 1.15 * small.height) {
      const tO = nowMs();
      // Only a probe that READS LIKE UPRIGHT TEXT is accepted (wide boxes, good confidence). Upright
      // text turned sideways is still recognised well by PaddleOCR (it turns tall crops itself) but in
      // tall boxes, so a landscape photo of an upright page is never turned on a score alone. When no
      // probe qualifies the page is read as stored and the portrait check below can still rescue it.
      let best = 0;
      for (const t of [1, 3]) {
        const st = await probeScore(small, t);
        if (probeLooksGood(st)) {
          best = t;
          break;
        }
      }
      turns = best;
      orientationMs += nowMs() - tO;
    }

    let pre = await preprocessPhoto(file, { ...options, quarterTurns: turns, decoded });
    let tPre = nowMs();
    let preMs = tPre - t0 - orientationMs;
    let results = await ocr.predict(pre.blob);
    let ocrMs = nowMs() - tPre;
    let tokens = ocrItemsToTokens(results[0]?.items ?? []);
    firstTokens = tokens;

    // Portrait page that still does not read like text (upside down, or sideways and square-ish).
    if (turns === 0 && small && !looksUpright(orientationStats(firstTokens))) {
      const first = orientationStats(firstTokens);
      const tO = nowMs();
      // Compare like with like: the candidates are scored on the small copy, so the page as stored is
      // scored on the small copy too (not by the full-size first pass, which reads far more and would
      // out-score every probe of a page that fills only part of the frame).
      let best = { turns: 0, score: (await probeScore(small, 0)).score };
      for (const t of candidateTurns(first)) {
        const st = await probeScore(small, t);
        if (st.score > best.score * ROTATION_MARGIN && st.score > 0.05)
          best = { turns: t, score: st.score };
      }
      orientationMs += nowMs() - tO;
      if (best.turns !== 0) {
        turns = best.turns;
        orientationMs += ocrMs; // the first full pass was read in the wrong orientation: part of the check's price
        const tRe = nowMs();
        pre = await preprocessPhoto(file, { ...options, quarterTurns: turns, decoded });
        tPre = nowMs();
        preMs += tPre - tRe;
        results = await ocr.predict(pre.blob);
        ocrMs = nowMs() - tPre;
        tokens = ocrItemsToTokens(results[0]?.items ?? []);
      }
    }
    if (options.flags.lotRecheck && canProbe) {
      const cells = weakLots(tokens);
      if (cells.length) {
        const t = nowMs();
        try {
          // Deskew changes the geometry, so only use the higher-resolution
          // source for an unwarped page.
          const image =
            options.flags.deskew || options.flags.blueInk
              ? await codec.decode(pre.blob, options.maxDecodeSide ?? DEFAULT_OCR_MAX_SIDE)
              : rotateQuarterTurns(await codec.decode(file, 4096), turns);
          const sheet = lotSheet(image, pre.size?.width ?? image.width, cells);
          const second = await ocr.predict(await codec.encode(sheet));
          tokens = recheckedLots(tokens, cells, ocrItemsToTokens(second[0]?.items ?? []), sheet);
        } catch {
          // An optional crop failure must not discard the first pass.
        }
        ocrMs += nowMs() - t;
      }
    }
    pre.info.orientationProbes = probes;
    hintTurns = turns;
    let width = pre.size?.width ?? 0;
    let height = pre.size?.height ?? 0;
    const widthEstimated = !width;
    if (!width) {
      // No preprocessing: the page is as wide as the text reaches.
      width = Math.max(1, ...tokens.map((t) => t.x + (t.width ?? 0)));
      height = Math.max(1, ...tokens.map((t) => t.y + (t.height ?? 0)));
    }
    pages.push({
      tokens,
      width,
      ...(widthEstimated ? { widthEstimated } : {}),
      height,
      preprocess: pre.info,
      timings: { preprocessMs: preMs, ocrMs, orientationMs },
    });
  }
  return pages;
}

/** True in a browser (canvas decoding available): orientation probes need to decode the photo. */
function createImageBitmapAvailable(): boolean {
  return typeof (globalThis as { createImageBitmap?: unknown }).createImageBitmap === 'function';
}

/**
 * Reads the pages of ONE invoice (photos in page order) into a draft.
 * Never throws for a page that has no text: it yields no lines.
 */
export async function readInvoicePhotos(
  files: readonly Blob[],
  ocr: OcrEngine,
  options: PhotoReadOptions,
): Promise<PhotoReadResult> {
  const pages = await readPhotoPages(files, ocr, options);
  return { draft: rereadFromTokens(pages, options), pages };
}

/** Re-runs only the table reconstruction (clerk changed the columns); no OCR. */
export function rereadFromTokens(
  pages: ReadonlyArray<Pick<PhotoPageResult, 'tokens' | 'width' | 'widthEstimated' | 'layoutRows'>>,
  options: Pick<PhotoReadOptions, 'flags' | 'template' | 'columnOverride'>,
): ReconstructResult {
  return reconstructInvoiceFromPages(
    pages.map((p) => ({
      tokens: p.tokens,
      width: p.width,
      widthEstimated: p.widthEstimated,
      layoutRows: p.layoutRows,
    })),
    'T1_OCR',
    {
      flags: options.flags,
      template: options.template ?? null,
      columnOverride: options.columnOverride ?? null,
    },
  );
}

// ------------------------------------------------------------------------------------------
// PaddleOCR engine (the app's models, served from our own origin)
// ------------------------------------------------------------------------------------------

export interface PaddleAssetPaths {
  detUrl: string;
  recUrl: string;
  wasmPaths: string;
}

export const LOCAL_PADDLE_ASSETS: PaddleAssetPaths = {
  detUrl: '/ocr-models/PP-OCRv6_tiny_det_onnx_infer.tar',
  recUrl: '/ocr-models/PP-OCRv6_tiny_rec_onnx_infer.tar',
  wasmPaths: '/ort/',
};

/** PaddleOCR (PP-OCRv6 tiny det + rec, ONNX, wasm backend) with models from our own origin. */
export async function createPaddleOcrEngine(
  assets: PaddleAssetPaths = LOCAL_PADDLE_ASSETS,
): Promise<OcrEngine> {
  const { PaddleOCR } = await import('@paddleocr/paddleocr-js');
  const ocr = await PaddleOCR.create({
    textDetectionModelName: 'PP-OCRv6_tiny_det',
    textRecognitionModelName: 'PP-OCRv6_tiny_rec',
    textDetectionModelAsset: { url: assets.detUrl },
    textRecognitionModelAsset: { url: assets.recUrl },
    ortOptions: { backend: 'wasm', wasmPaths: assets.wasmPaths },
  });
  return ocr as unknown as OcrEngine;
}
