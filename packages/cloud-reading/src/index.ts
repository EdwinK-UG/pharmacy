/**
 * The wire contract between the app and the DawaTill cloud reader Worker (ADR-022). Types and
 * constants only: no key, no prompt and no provider detail lives here, because this package ships
 * inside the desktop and web apps.
 */

/** Where the app reaches the Worker. Overridable per build (`VITE_CLOUD_READER_URL`). */
export const CLOUD_READER_DEFAULT_URL = 'https://reader.dawatill.app';
/**
 * Test builds (staging, preview, demo) read through a SEPARATE staging Worker: the production
 * Worker never accepts the public test licence key (ADR-016, ADR-022).
 */
export const CLOUD_READER_STAGING_URL = 'https://reader-staging.dawatill.app';

/** What the device signs into its proof (`createDeviceProof`), so a proof is good for this call only. */
export const DEVICE_PROOF_PURPOSE = 'cloud-read';

export const CLOUD_READ_PATHS = {
  pack: '/v1/read/pack',
  invoice: '/v1/read/invoice',
  /** PT1 part B (ADR-024): a prescription photo, read only with the patient's consent. */
  prescription: '/v1/read/prescription',
} as const;

/** How long the app waits before it gives up and reads on this computer (ADR-022). */
export const CLOUD_TIMEOUT_MS = { pack: 15_000, invoice: 45_000, prescription: 45_000 } as const;

export const MAX_PACK_PHOTOS = 3;
export const MAX_INVOICE_PAGES = 8;
/** A prescription is one sheet; a second and third photo cover the back or a long list. */
export const MAX_PRESCRIPTION_PHOTOS = 3;
/** Long edge, in pixels, the app resizes to before upload (saves mobile data). */
export const CLOUD_IMAGE_LONG_EDGE = { pack: 1280, invoice: 1600, prescription: 1600 } as const;
/** Largest single image the Worker accepts (the app sends far less after resizing). */
export const MAX_IMAGE_BYTES = 2_500_000;

export type CloudReadKind = 'pack' | 'invoice' | 'prescription';

export type CloudErrorCode =
  /** The request was malformed (no image, not a JPEG, too many images). */
  | 'invalid_request'
  /** The licence is missing, edited, from an untrusted key, or expired. */
  | 'licence_invalid'
  /** The licence has no `cloud-reading` feature and the free trial is not available. */
  | 'not_entitled'
  /** The free trial allowance for this month is used up. */
  | 'allowance_exhausted'
  /** Too many requests in a short time for this licence. */
  | 'rate_limited'
  | 'too_large'
  /** The model declined to read the image. */
  | 'refused'
  /** The model service failed or answered something unusable. */
  | 'provider_error'
  | 'server';

export interface CloudAllowance {
  /** True when the licence itself carries `cloud-reading` (no monthly cap). */
  entitled: boolean;
  /** Free trial only: reads used and the monthly limit of this kind. */
  used?: number;
  limit?: number;
  /** Free trial only: first day of the next month, when the count starts again (YYYY-MM-DD). */
  resetsOn?: string;
}

export interface CloudErrorBody {
  error: { code: CloudErrorCode; message: string };
  allowance?: CloudAllowance;
}

/** The cloud readers the Worker can use (the app may ask for one; the Worker decides). */
export const CLOUD_READER_PROVIDERS = ['gemini', 'deepseek'] as const;
export type CloudReaderProvider = (typeof CLOUD_READER_PROVIDERS)[number];

export interface CloudMeta {
  model: string;
  /** Which service read it (absent from Workers older than the Gemini/DeepSeek change). */
  provider?: CloudReaderProvider;
  latencyMs: number;
  images: number;
  promptVersion: string;
  allowance: CloudAllowance;
}

/** One value read from a pack: `uncertain` is true when staff must check it against the pack. */
export interface CloudField<T> {
  value: T | null;
  /** 0..1. Below 0.85 the app shows the value amber, never filled in silently. */
  confidence: number;
  uncertain: boolean;
}

export interface CloudPackResponse {
  kind: 'pack';
  /** Batch / lot number, copied as printed (upper case). */
  batch: CloudField<string>;
  /** YYYY-MM */
  expiry: CloudField<string>;
  /** YYYY-MM */
  mfg: CloudField<string>;
  /** Plain-language notes for the person ("the two photos disagree on the batch"). */
  notes: string[];
  meta: CloudMeta;
}

export type CloudLineField =
  | 'description'
  | 'packText'
  | 'qty'
  | 'freeQty'
  | 'batchNo'
  | 'expiryDate'
  | 'unitCost'
  | 'lineTotal';

export interface CloudInvoiceLine {
  description: string;
  packText: string;
  qty: number;
  freeQty: number;
  /** Empty when the invoice shows none. */
  batchNo: string;
  /** YYYY-MM, or null when not shown. */
  expiryDate: string | null;
  unitCost: number;
  lineTotal: number;
  /** qty x unitCost against lineTotal. */
  arithmetic: 'ok' | 'mismatch';
  /** Cells staff must confirm (shown amber). */
  uncertain: CloudLineField[];
}

export interface CloudInvoiceHeader {
  supplier: string;
  invoiceNo: string;
  /** YYYY-MM-DD */
  invoiceDate: string | null;
  total: number | null;
}

export interface CloudInvoiceResponse {
  kind: 'invoice';
  header: CloudInvoiceHeader;
  lines: CloudInvoiceLine[];
  /** True when the lines on this read add up to the invoice total (null: no total read). */
  totalMatches: boolean | null;
  /** Pages of this read that failed (the others are still returned). */
  failedPages: number[];
  notes: string[];
  meta: CloudMeta;
}

/** One line of a prescription, every field with its own confidence. */
export interface CloudPrescriptionItem {
  drug: CloudField<string>;
  strength: CloudField<string>;
  form: CloudField<string>;
  dose: CloudField<string>;
  frequency: CloudField<string>;
  duration: CloudField<string>;
  /** Total quantity to supply, a whole number as written. */
  quantity: CloudField<number>;
  /** Number of repeats written against this item (0 or more). */
  repeats: CloudField<number>;
}

/**
 * What the reader found on a prescription photo (PT1 part B, ADR-024). Nothing here is trusted:
 * the app shows it beside the photo for the pharmacist to correct and confirm. No image and no
 * text of the answer is kept by the Worker.
 */
export interface CloudPrescriptionResponse {
  kind: 'prescription';
  prescriber: {
    name: CloudField<string>;
    qualification: CloudField<string>;
    address: CloudField<string>;
  };
  /** YYYY-MM-DD as written on the prescription. */
  date: CloudField<string>;
  patient: {
    name: CloudField<string>;
    age: CloudField<number>;
    address: CloudField<string>;
  };
  items: CloudPrescriptionItem[];
  /** `yes` only when a signature is plainly there; otherwise `unclear` (the pharmacist decides). */
  signature: 'yes' | 'unclear';
  notes: string[];
  meta: CloudMeta;
}

export type CloudReadResponse =
  | CloudPackResponse
  | CloudInvoiceResponse
  | CloudPrescriptionResponse;

/**
 * What a device proof is bound to: a SHA-256 over the kind and every image's length and bytes, in
 * order (hex). The app computes it over the photos it sends, the Worker over the photos it got, so
 * a captured proof is useless with any other photos.
 */
export async function requestBinding(
  kind: CloudReadKind,
  images: readonly Uint8Array[],
): Promise<string> {
  const head = new TextEncoder().encode(`dawa-cloud-read-v1\n${kind}\n${String(images.length)}\n`);
  const parts: Uint8Array[] = [head];
  for (const img of images) {
    parts.push(new TextEncoder().encode(`${String(img.length)}\n`), img);
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const all = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', all));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}
export * from './phone-link.js';
