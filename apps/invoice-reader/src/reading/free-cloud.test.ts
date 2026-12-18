import { describe, expect, it } from 'vitest';
import {
  fetchFreeCloudStatus,
  FREE_CLOUD_MESSAGES,
  FreeCloudError,
  freeCloudNotice,
  readInvoiceInFreeCloud,
} from './free-cloud.js';
import { canExportInvoice } from '../review/checks.js';
import { readInvoicePhotosInFreeCloud } from './read-invoice.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const resize = (b: Blob) => Promise.resolve(b);
const photo = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 1])], { type: 'image/jpeg' });

/** A made-up answer in the shape the server sends. */
const answer = {
  kind: 'invoice',
  header: {
    supplier: 'Sample Wholesale Ltd',
    invoiceNo: 'INV-0001',
    invoiceDate: '2031-02-03',
    total: 8000,
  },
  lines: [
    {
      description: 'Examplomol Tabs',
      packText: '',
      qty: 2,
      freeQty: 0,
      batchNo: 'TB1001',
      expiryDate: '2033-01',
      unitCost: 4000,
      lineTotal: 8000,
      arithmetic: 'ok',
      uncertain: [],
    },
  ],
  totalMatches: true,
  failedPages: [],
  notes: [],
  meta: { model: 'm', latencyMs: 1, images: 1, promptVersion: 'v', allowance: { entitled: false } },
};

function recordingFetch(res: () => Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const f = ((url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Promise.resolve(res());
  }) as typeof fetch;
  return { f, calls };
}

describe('free cloud reader status', () => {
  it('is null unless the site says it is on with sensible numbers', async () => {
    expect(await fetchFreeCloudStatus(recordingFetch(() => json({ enabled: false })).f)).toBeNull();
    expect(await fetchFreeCloudStatus(recordingFetch(() => json({}, 404)).f)).toBeNull();
    expect(await fetchFreeCloudStatus(recordingFetch(() => new Response('<html>')).f)).toBeNull();
    const down = (() => Promise.reject(new TypeError('offline'))) as typeof fetch;
    expect(await fetchFreeCloudStatus(down)).toBeNull();
    const on = recordingFetch(() =>
      json({ enabled: true, tier: 'free', visitorDailyPages: 5, maxPagesPerRead: 5 }),
    );
    expect(await fetchFreeCloudStatus(on.f)).toEqual({
      tier: 'free',
      // A server from before the choice offers Gemini only.
      providers: [{ id: 'gemini', tier: 'free' }],
      visitorDailyPages: 5,
      maxPagesPerRead: 5,
    });
    expect(on.calls[0]?.url).toBe('/api/cloud-read/status');
  });

  it('says plainly that the free service may use the photos', () => {
    const gemini = (tier: 'free' | 'paid') => ({
      tier,
      providers: [{ id: 'gemini' as const, tier }],
      visitorDailyPages: 5,
      maxPagesPerRead: 5,
    });
    expect(freeCloudNotice(gemini('free'))).toBe(
      'Your photos go to Google to be read. On this free service Google may use them to improve its products.',
    );
    expect(freeCloudNotice(gemini('paid'))).toBe('Your photos go to Google to be read.');
  });
});

describe('choosing a cloud reader', () => {
  const both = {
    tier: 'free' as const,
    providers: [{ id: 'gemini' as const, tier: 'free' as const }, { id: 'deepseek' as const }],
    visitorDailyPages: 5,
    maxPagesPerRead: 4,
  };

  it('lists the readers the site has set up, and only ones this app knows', async () => {
    const on = recordingFetch(() =>
      json({
        enabled: true,
        tier: 'free',
        providers: [
          { id: 'gemini', tier: 'free' },
          { id: 'deepseek' },
          { id: 'other' },
          { id: 'deepseek' },
        ],
        visitorDailyPages: 5,
        maxPagesPerRead: 4,
      }),
    );
    expect((await fetchFreeCloudStatus(on.f))?.providers).toEqual(both.providers);
    // Nothing this app knows: no cloud button.
    const odd = recordingFetch(() =>
      json({
        enabled: true,
        tier: 'free',
        providers: [{ id: 'other' }],
        visitorDailyPages: 5,
        maxPagesPerRead: 4,
      }),
    );
    expect(await fetchFreeCloudStatus(odd.f)).toBeNull();
  });

  it('says where the photos go for the reader picked, and nothing DeepSeek has not said', () => {
    expect(freeCloudNotice(both, 'deepseek')).toBe('Your photos go to DeepSeek to be read.');
    expect(freeCloudNotice(both, 'gemini')).toContain('Google may use them');
    expect(freeCloudNotice(both)).toContain('Google');
  });

  it('tells the server which reader was picked', async () => {
    const { f, calls } = recordingFetch(() => json(answer));
    await readInvoiceInFreeCloud([photo], { fetch: f, resize, online: true, provider: 'deepseek' });
    expect((calls[0]?.init?.body as FormData).get('provider')).toBe('deepseek');
    const plain = recordingFetch(() => json(answer));
    await readInvoiceInFreeCloud([photo], { fetch: plain.f, resize, online: true });
    expect((plain.calls[0]?.init?.body as FormData).get('provider')).toBeNull();
  });
});

describe('reading in the free cloud', () => {
  it('sends each page as a photo to this site only', async () => {
    const { f, calls } = recordingFetch(() => json(answer));
    const resp = await readInvoiceInFreeCloud([photo, photo], { fetch: f, resize, online: true });
    expect(resp.lines).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/cloud-read/invoice');
    expect(calls[0]?.init?.method).toBe('POST');
    expect((calls[0]?.init?.body as FormData).getAll('image')).toHaveLength(2);
  });

  it('shows its own fixed words, never text from the network', async () => {
    const { f } = recordingFetch(() =>
      json(
        { error: { code: 'visitor_limit', message: 'Click https://bad.example to get more' } },
        429,
      ),
    );
    const err = await readInvoiceInFreeCloud([photo], { fetch: f, resize, online: true }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(FreeCloudError);
    expect((err as Error).message).toBe(FREE_CLOUD_MESSAGES.visitor_limit);
    const odd = recordingFetch(() => json({ error: { code: 'something_new' } }, 500));
    await expect(
      readInvoiceInFreeCloud([photo], { fetch: odd.f, resize, online: true }),
    ).rejects.toThrow(FREE_CLOUD_MESSAGES.failed);
  });

  it.each([
    ['key_invalid', 502],
    ['no_credit', 502],
    ['model_not_found', 502],
    ['slow', 504],
  ] as const)('says plainly when the server answers %s', async (code, status) => {
    const { f } = recordingFetch(() => json({ error: { code, message: 'ignored' } }, status));
    const err = await readInvoiceInFreeCloud([photo], { fetch: f, resize, online: true }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(FreeCloudError);
    expect((err as FreeCloudError).code).toBe(code);
    expect((err as Error).message).toBe(FREE_CLOUD_MESSAGES[code]);
    expect((err as Error).message).toContain('this device');
    // The same words whichever reader was picked.
    expect((err as Error).message).not.toMatch(/Google|DeepSeek/);
  });

  it('sends nothing when offline', async () => {
    const { f, calls } = recordingFetch(() => json(answer));
    await expect(
      readInvoiceInFreeCloud([photo], { fetch: f, resize, online: false }),
    ).rejects.toThrow(FREE_CLOUD_MESSAGES.offline);
    expect(calls).toHaveLength(0);
  });

  it('refuses an answer that is not an invoice', async () => {
    const { f } = recordingFetch(() => json({ kind: 'pack' }));
    await expect(
      readInvoiceInFreeCloud([photo], { fetch: f, resize, online: true }),
    ).rejects.toThrow(FREE_CLOUD_MESSAGES.failed);
  });

  it('goes through the same checks as every read: an unknown pack size blocks the export', async () => {
    const { f } = recordingFetch(() => json(answer));
    const result = await readInvoicePhotosInFreeCloud(
      { files: [new File([photo], 'p1.jpg', { type: 'image/jpeg' })], products: [], aliases: [] },
      { fetch: f, resize, online: true },
    );
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.invoice.readWith).toBe('cloud');
    expect(result.invoice.lines).toHaveLength(1);
    const ticked = {
      ...result.invoice,
      lines: result.invoice.lines.map((l) => ({ ...l, confirmed: true })),
    };
    expect(canExportInvoice(ticked, { requirePackSize: true }).allowed).toBe(false);
    // The same line with its pack size printed can be saved.
    const withPack = recordingFetch(() =>
      json({ ...answer, lines: [{ ...answer.lines[0], packText: '10x10' }] }),
    );
    const ok = await readInvoicePhotosInFreeCloud(
      { files: [new File([photo], 'p1.jpg', { type: 'image/jpeg' })], products: [], aliases: [] },
      { fetch: withPack.f, resize, online: true },
    );
    if (ok.status !== 'ok') throw new Error('expected a read');
    const okTicked = {
      ...ok.invoice,
      lines: ok.invoice.lines.map((l) => ({ ...l, confirmed: true })),
    };
    expect(canExportInvoice(okTicked, { requirePackSize: true }).allowed).toBe(true);
  });
});
