import { suppressBlueInk, type BlueInkResult } from './blue-ink.js';
import { deskewDocument, type DeskewResult } from './deskew.js';
import type { RasterImage } from './image.js';
import {
  reconstructInvoiceFromPages,
  type PhotoColumnLayout,
  type ReconstructFlags,
  type ReconstructResult,
} from './layout.js';
import type { PositionedTextToken } from './types.js';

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
  /** 2b: page edge detection, perspective correction and deskew before OCR. */
  deskew: boolean;
  /** 2c: NDA / non-drug suggestions for lines the catalogue did not match (used by the app and eval). */
  reference: boolean;
}

export const READER_FLAGS_NONE: ReaderFlags = {
  blueInk: false,
  deskew: false,
  reference: false,
  layoutMemory: false,
  rowCheck: false,
  cleanup: false,
};

export const READER_FLAGS_ALL: ReaderFlags = {
  blueInk: true,
  deskew: true,
  reference: true,
  layoutMemory: true,
  rowCheck: true,
  cleanup: true,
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
};

export const READER_FLAG_NAMES = {
  'blue-ink': 'blueInk',
  deskew: 'deskew',
  reference: 'reference',
  'layout-memory': 'layoutMemory',
  'row-check': 'rowCheck',
  cleanup: 'cleanup',
} as const satisfies Record<string, keyof ReaderFlags>;

/**
 * "none", "all", "default", or a comma list of flag names, optionally with +/- relative to the
 * default: `blue-ink,deskew` (exactly those), `+blue-ink,-cleanup` (default plus/minus).
 */
export function parseReaderFlags(spec: string | null | undefined): ReaderFlags {
  const text = (spec ?? '').trim().toLowerCase();
  if (text === '' || text === 'default') return { ...DEFAULT_READER_FLAGS };
  if (text === 'none' || text === 'baseline') return { ...READER_FLAGS_NONE };
  if (text === 'all') return { ...READER_FLAGS_ALL };
  const parts = text.split(/[\s,]+/).filter(Boolean);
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
      bmp.close();
      const d = ctx.getImageData(0, 0, w, h);
      return { width: w, height: h, data: new Uint8ClampedArray(d.data) };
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
  /** Longest side kept when decoding a photo for preprocessing (default 3200). */
  maxDecodeSide?: number;
}

export interface PagePreprocessInfo {
  blueInk: { maskedFraction: number } | null;
  deskew: { method: DeskewResult['method']; angleDeg: number; reason: string | null } | null;
}

export interface PhotoPageResult {
  tokens: PositionedTextToken[];
  width: number;
  height: number;
  preprocess: PagePreprocessInfo;
  timings: { preprocessMs: number; ocrMs: number };
}

export interface PhotoReadResult {
  draft: ReconstructResult;
  pages: PhotoPageResult[];
}

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Preprocesses one photo according to the flags; returns the Blob to OCR and what was done. */
export async function preprocessPhoto(
  file: Blob,
  options: Pick<PhotoReadOptions, 'flags' | 'codec' | 'maxDecodeSide'>,
): Promise<{
  blob: Blob;
  info: PagePreprocessInfo;
  size: { width: number; height: number } | null;
}> {
  const { flags } = options;
  const info: PagePreprocessInfo = { blueInk: null, deskew: null };
  if (!flags.blueInk && !flags.deskew) return { blob: file, info, size: null };
  const codec = options.codec ?? browserRasterCodec();
  let img = await codec.decode(file, options.maxDecodeSide ?? 3200);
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

/** Preprocesses and OCRs the photos (no table reconstruction yet): one entry per photo, in order. */
export async function readPhotoPages(
  files: readonly Blob[],
  ocr: OcrEngine,
  options: Pick<PhotoReadOptions, 'flags' | 'codec' | 'maxDecodeSide'>,
): Promise<PhotoPageResult[]> {
  const pages: PhotoPageResult[] = [];
  for (const file of files) {
    const t0 = nowMs();
    const pre = await preprocessPhoto(file, options);
    const t1 = nowMs();
    const results = await ocr.predict(pre.blob);
    const t2 = nowMs();
    const tokens = ocrItemsToTokens(results[0]?.items ?? []);
    let width = pre.size?.width ?? 0;
    let height = pre.size?.height ?? 0;
    if (!width) {
      // No preprocessing: the page is as wide as the text reaches.
      width = Math.max(1, ...tokens.map((t) => t.x + (t.width ?? 0)));
      height = Math.max(1, ...tokens.map((t) => t.y + (t.height ?? 0)));
    }
    pages.push({
      tokens,
      width,
      height,
      preprocess: pre.info,
      timings: { preprocessMs: t1 - t0, ocrMs: t2 - t1 },
    });
  }
  return pages;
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
  pages: ReadonlyArray<Pick<PhotoPageResult, 'tokens' | 'width'>>,
  options: Pick<PhotoReadOptions, 'flags' | 'template' | 'columnOverride'>,
): ReconstructResult {
  return reconstructInvoiceFromPages(
    pages.map((p) => ({ tokens: p.tokens, width: p.width })),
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
