import {
  CLOUD_IMAGE_LONG_EDGE,
  CLOUD_TIMEOUT_MS,
  MAX_INVOICE_PAGES,
  type CloudInvoiceResponse,
} from '@dawa/cloud-reading';
import { resizeToJpeg } from '@dawa/reader-kit';

/**
 * The free cloud reader on this site (ADR-036): Gemini, through the site's own server part at
 * /api/cloud-read/* (apps/cloud-reader/src/free-reader). No licence. The key stays on the server.
 *
 * Nothing is sent unless the person presses "Read in the cloud" next to a notice saying the photos
 * go to Google. When the server says it is off, unreachable or this is the reader inside DawaTill
 * before activation, the button is not shown and reading stays on this device.
 */

const STATUS_PATH = '/api/cloud-read/status';
const INVOICE_PATH = '/api/cloud-read/invoice';

export interface FreeCloudStatus {
  tier: 'free' | 'paid';
  visitorDailyPages: number;
  maxPagesPerRead: number;
}

export type FreeCloudFailure =
  | 'not_enabled'
  | 'daily_limit'
  | 'visitor_limit'
  | 'busy'
  | 'refused'
  | 'slow'
  | 'key_invalid'
  | 'model_not_found'
  | 'too_large'
  | 'offline'
  | 'failed';

/** Fixed words for each failure: the app never shows text that came back from the network. */
export const FREE_CLOUD_MESSAGES: Record<FreeCloudFailure, string> = {
  not_enabled: 'Reading in the cloud is not available now. Read on this device instead.',
  daily_limit: 'The free cloud reader is full for today. Read on this device, or try tomorrow.',
  visitor_limit:
    "You have used today's free cloud pages. Read on this device, or try again tomorrow.",
  busy: 'The cloud reader is busy. Try again in a few minutes, or read on this device.',
  refused: 'The cloud reader would not read these photos. Read on this device instead.',
  slow: 'The cloud reader took too long on this page. Try again, or read on this device.',
  key_invalid:
    'The cloud reader is not set up right: Google did not accept its key. Read on this device for now.',
  model_not_found:
    'The cloud reader is not set up right: Google does not know the model it asked for. Read on this device for now.',
  too_large: 'These photos are too large to send. Read on this device instead.',
  offline: 'Reading in the cloud needs internet. Read on this device instead.',
  failed: 'The cloud reader could not read these photos. Try again later, or read on this device.',
};

export class FreeCloudError extends Error {
  readonly code: FreeCloudFailure;
  constructor(code: FreeCloudFailure) {
    super(FREE_CLOUD_MESSAGES[code]);
    this.code = code;
    this.name = 'FreeCloudError';
  }
}

const KNOWN = new Set<string>([
  'not_enabled',
  'daily_limit',
  'visitor_limit',
  'busy',
  'refused',
  'slow',
  'key_invalid',
  'model_not_found',
  'too_large',
]);

/** The notice shown beside the button. */
export function freeCloudNotice(status: FreeCloudStatus): string {
  return status.tier === 'free'
    ? 'Your photos go to Google to be read. On this free service Google may use them to improve its products.'
    : 'Your photos go to Google to be read.';
}

/**
 * Whether this site offers the free cloud reader. null when it does not, when it cannot be
 * reached, or when the answer is not what this app expects. Never throws.
 */
export async function fetchFreeCloudStatus(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<FreeCloudStatus | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(STATUS_PATH, {
      cache: 'no-store',
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    if (body.enabled !== true) return null;
    const perDay = Number(body.visitorDailyPages);
    const perRead = Number(body.maxPagesPerRead);
    if (!Number.isInteger(perDay) || perDay < 1 || !Number.isInteger(perRead) || perRead < 1) {
      return null;
    }
    return {
      tier: body.tier === 'paid' ? 'paid' : 'free',
      visitorDailyPages: perDay,
      maxPagesPerRead: Math.min(perRead, MAX_INVOICE_PAGES),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface FreeCloudReadOptions {
  fetch?: typeof fetch;
  resize?: (blob: Blob, longEdge: number) => Promise<Blob>;
  online?: boolean;
}

/** Sends the photos (resized, in page order) and returns the invoice the server read. */
export async function readInvoiceInFreeCloud(
  files: readonly Blob[],
  opts: FreeCloudReadOptions = {},
): Promise<CloudInvoiceResponse> {
  const doFetch = opts.fetch ?? fetch;
  const resize = opts.resize ?? resizeToJpeg;
  const online = opts.online ?? (typeof navigator === 'undefined' ? true : navigator.onLine);
  if (!online) throw new FreeCloudError('offline');
  const form = new FormData();
  for (const [i, file] of files.entries()) {
    form.append(
      'image',
      await resize(file, CLOUD_IMAGE_LONG_EDGE.invoice),
      `page-${String(i + 1)}.jpg`,
    );
  }
  const controller = new AbortController();
  // The server reads one page at a time.
  const timer = setTimeout(
    () => controller.abort(),
    files.length * CLOUD_TIMEOUT_MS.invoice + 10_000,
  );
  let res: Response;
  try {
    res = await doFetch(INVOICE_PATH, {
      method: 'POST',
      body: form,
      credentials: 'omit',
      signal: controller.signal,
    });
  } catch {
    throw new FreeCloudError(controller.signal.aborted ? 'busy' : 'offline');
  } finally {
    clearTimeout(timer);
  }
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const code = (body?.error as { code?: unknown } | undefined)?.code;
    throw new FreeCloudError(
      typeof code === 'string' && KNOWN.has(code) ? (code as FreeCloudFailure) : 'failed',
    );
  }
  if (
    !body ||
    body.kind !== 'invoice' ||
    !Array.isArray(body.lines) ||
    typeof body.header !== 'object'
  ) {
    throw new FreeCloudError('failed');
  }
  return body as unknown as CloudInvoiceResponse;
}
