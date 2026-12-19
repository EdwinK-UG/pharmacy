import { INVOICE_PROMPT, PROMPT_VERSION } from '../prompts.js';
import { describe, expect, it } from 'vitest';
import type { VisionProvider, VisionRequest, VisionResult } from '../provider.js';
import {
  FREE_CLOUD_PATHS,
  freeReaderDeepSeekReasoning,
  freeReaderThinkingLevel,
  handleFreeReader,
  kampalaDay,
  readFreeReaderSettings,
  visitorAddress,
  visitorKey,
  type FreeReaderDeps,
  type FreeReaderEnv,
} from './handler.js';
import { countsStartingWith, sqliteD1 } from './d1-sqlite.test-support.js';

/** Made-up invoice page, as the model would answer it. */
const PAGE = JSON.stringify({
  supplier: 'Sample Wholesale Ltd',
  invoice_number: 'INV-0001',
  invoice_date: '2031-02-03',
  total: 23000,
  lines: [
    {
      description: 'Examplomol Tabs 100s',
      pack: null,
      qty: 2,
      free_qty: null,
      batch: 'TB1001',
      expiry: '2033-01',
      unit_price: 4000,
      amount: 8000,
    },
    {
      description: 'Placebin Syrup 100ml',
      pack: null,
      qty: 5,
      free_qty: null,
      batch: 'SY2002',
      expiry: '2032-07',
      unit_price: 3000,
      amount: 15000,
    },
  ],
});

function fakeProvider(answer: (req: VisionRequest) => VisionResult) {
  const calls: VisionRequest[] = [];
  const provider: VisionProvider = {
    name: 'gemini',
    read: (req) => {
      calls.push(req);
      return Promise.resolve(answer(req));
    },
  };
  return { provider, calls };
}

const ok = (): VisionResult => ({
  ok: true,
  text: PAGE,
  latencyMs: 5,
  usage: { inputTokens: 1000, outputTokens: 400 },
});

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const SITE = 'https://reader.example.test';
const NOW = Date.UTC(2031, 1, 3, 9, 30);

function env(
  over: Partial<FreeReaderEnv> = {},
): FreeReaderEnv & { READER_DB: ReturnType<typeof sqliteD1> } {
  return {
    FREE_CLOUD_READER: 'on',
    GEMINI_API_KEY: 'test-key',
    READER_DB: sqliteD1(),
    ...over,
  } as FreeReaderEnv & { READER_DB: ReturnType<typeof sqliteD1> };
}

function upload(
  pages = 1,
  headers: Record<string, string> = {},
  path: string = FREE_CLOUD_PATHS.invoice,
) {
  const form = new FormData();
  for (let i = 0; i < pages; i++)
    form.append('image', new Blob([JPEG], { type: 'image/jpeg' }), `p${String(i)}.jpg`);
  return new Request(`${SITE}${path}`, {
    method: 'POST',
    body: form,
    headers: { origin: SITE, 'cf-connecting-ip': '192.0.2.10', ...headers },
  });
}

function run(
  request: Request,
  e: FreeReaderEnv,
  provider: VisionProvider | null,
  logs: Record<string, unknown>[] = [],
) {
  return handleFreeReader(request, e, {
    providers: provider ? { gemini: provider } : {},
    now: () => NOW,
    log: (x) => logs.push(x),
  });
}

describe('free cloud reader settings', () => {
  it('thinks LOW unless told otherwise, and "default" leaves it to the model', () => {
    expect(freeReaderThinkingLevel({})).toBe('LOW');
    expect(freeReaderThinkingLevel({ GEMINI_THINKING_LEVEL: ' minimal ' })).toBe('MINIMAL');
    expect(freeReaderThinkingLevel({ GEMINI_THINKING_LEVEL: 'high' })).toBe('HIGH');
    expect(freeReaderThinkingLevel({ GEMINI_THINKING_LEVEL: 'Default' })).toBeUndefined();
    expect(freeReaderThinkingLevel({ GEMINI_THINKING_LEVEL: 'lots' })).toBe('LOW');
    // Only the levels Google documents.
    expect(freeReaderThinkingLevel({ GEMINI_THINKING_LEVEL: 'xhigh' })).toBe('LOW');
  });

  it('is off unless the flag, the key and the counts store are all there', () => {
    expect(readFreeReaderSettings({}).enabled).toBe(false);
    expect(readFreeReaderSettings({ FREE_CLOUD_READER: 'on', GEMINI_API_KEY: 'k' }).enabled).toBe(
      false,
    );
    expect(
      readFreeReaderSettings({
        FREE_CLOUD_READER: 'yes',
        GEMINI_API_KEY: 'k',
        READER_DB: sqliteD1(),
      }).enabled,
    ).toBe(false);
    expect(readFreeReaderSettings(env()).enabled).toBe(true);
  });

  it('defaults to the free tier and low caps; a paid key is a setting change', () => {
    const s = readFreeReaderSettings(env());
    expect(s).toMatchObject({
      tier: 'free',
      dailyPages: 50,
      visitorDailyPages: 5,
      visitorDailyTries: 10,
      pagesPerMinute: 4,
    });
    const paid = readFreeReaderSettings(
      env({
        GEMINI_TIER: 'paid',
        FREE_CLOUD_DAILY_PAGES: '500',
        FREE_CLOUD_VISITOR_DAILY_PAGES: '20',
        FREE_CLOUD_PAGES_PER_MINUTE: '30',
        GEMINI_MODEL: 'gemini-other',
      }),
    );
    expect(paid).toMatchObject({
      tier: 'paid',
      dailyPages: 500,
      visitorDailyPages: 20,
      // Twice the daily pages unless set.
      visitorDailyTries: 40,
      pagesPerMinute: 30,
      models: { gemini: 'gemini-other', deepseek: 'deepseek-flash' },
    });
    expect(
      readFreeReaderSettings(env({ FREE_CLOUD_VISITOR_DAILY_TRIES: '7' })).visitorDailyTries,
    ).toBe(7);
    expect(readFreeReaderSettings(env({ FREE_CLOUD_DAILY_PAGES: 'lots' })).dailyPages).toBe(50);
  });

  it('counts days in Kampala time and never stores the address', async () => {
    expect(kampalaDay(Date.UTC(2031, 0, 1, 21, 30))).toBe('2031-01-02');
    const key = await visitorKey('2031-01-02', '192.0.2.10', 'secret-a');
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(key).not.toContain('192');
    expect(await visitorKey('2031-01-03', '192.0.2.10', 'secret-a')).not.toBe(key);
    // Keyed with the site's secret: without it, trying every address does not find the visitor.
    expect(await visitorKey('2031-01-02', '192.0.2.10', 'secret-b')).not.toBe(key);
  });

  it('counts an IPv6 visitor by its /64 block and IPv4 by its whole address', async () => {
    expect(visitorAddress('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(visitorAddress('2001:DB8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(visitorAddress('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(visitorAddress('[2001:db8:1:2::5]')).toBe('2001:db8:1:2::/64');
    expect(visitorAddress('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(visitorAddress('::ffff:192.0.2.10')).toBe('192.0.2.10');
    expect(visitorAddress('192.0.2.10')).toBe('192.0.2.10');
    expect(visitorAddress('2001:db8:1:3::1')).not.toBe(visitorAddress('2001:db8:1:2::1'));
    expect(visitorAddress('not-an-address')).toBe('not-an-address');
    expect(visitorAddress('1:2:3:4:5:6:7:8:9')).toBe('1:2:3:4:5:6:7:8:9');
    const day = '2031-01-02';
    expect(await visitorKey(day, '2001:db8:1:2::1', 's')).toBe(
      await visitorKey(day, '2001:db8:1:2:ffff::9', 's'),
    );
  });
});

describe('free cloud reader status', () => {
  it('says off when off, on with the tier and the per-visitor allowance when on', async () => {
    const off = await run(new Request(`${SITE}${FREE_CLOUD_PATHS.status}`), {}, null);
    expect(await off.json()).toMatchObject({ enabled: false, provider: 'google', tier: 'free' });
    const on = await run(
      new Request(`${SITE}${FREE_CLOUD_PATHS.status}`),
      env(),
      fakeProvider(ok).provider,
    );
    expect(off.headers.get('cache-control')).toBe('no-store');
    expect(await on.json()).toEqual({
      enabled: true,
      provider: 'google',
      tier: 'free',
      providers: [{ id: 'gemini', tier: 'free' }],
      visitorDailyPages: 5,
      // The smaller of the visitor's day (5) and the site's minute (4).
      maxPagesPerRead: 4,
    });
  });

  it('lists each cloud reader whose key is set, and only those', async () => {
    const status = async (over: Partial<FreeReaderEnv>, providers: FreeReaderDeps['providers']) =>
      (await (
        await handleFreeReader(new Request(`${SITE}${FREE_CLOUD_PATHS.status}`), env(over), {
          providers,
          now: () => NOW,
          log: () => undefined,
        })
      ).json()) as Record<string, unknown>;
    const gem = fakeProvider(ok).provider;
    const ds = fakeProvider(ok).provider;
    expect(
      await status({ DEEPSEEK_API_KEY: 'ds-key' }, { gemini: gem, deepseek: ds }),
    ).toMatchObject({
      enabled: true,
      providers: [{ id: 'gemini', tier: 'free' }, { id: 'deepseek' }],
    });
    // DeepSeek alone.
    expect(
      await status({ GEMINI_API_KEY: undefined, DEEPSEEK_API_KEY: 'ds-key' }, { deepseek: ds }),
    ).toMatchObject({ enabled: true, provider: 'deepseek', providers: [{ id: 'deepseek' }] });
    // Its key not set: not offered, even if a provider was built.
    expect(await status({}, { gemini: gem, deepseek: ds })).toMatchObject({
      providers: [{ id: 'gemini', tier: 'free' }],
    });
    expect(
      readFreeReaderSettings(env({ DEEPSEEK_API_KEY: 'k', DEEPSEEK_MODEL: ' other-model ' })).models
        .deepseek,
    ).toBe('other-model');
    expect(freeReaderDeepSeekReasoning({})).toBe('none');
    expect(freeReaderDeepSeekReasoning({ DEEPSEEK_REASONING: 'HIGH' })).toBe('high');
    expect(freeReaderDeepSeekReasoning({ DEEPSEEK_REASONING: 'default' })).toBeUndefined();
  });
});

describe('free cloud reader: choosing a provider', () => {
  function uploadWith(provider: string | null, pages = 1, ip = '192.0.2.10') {
    const form = new FormData();
    for (let i = 0; i < pages; i++)
      form.append('image', new Blob([JPEG], { type: 'image/jpeg' }), `p${String(i)}.jpg`);
    if (provider !== null) form.append('provider', provider);
    return new Request(`${SITE}${FREE_CLOUD_PATHS.invoice}`, {
      method: 'POST',
      body: form,
      headers: { origin: SITE, 'cf-connecting-ip': ip },
    });
  }
  function both() {
    const gem = fakeProvider(ok);
    const ds = fakeProvider(ok);
    const e = env({ DEEPSEEK_API_KEY: 'ds-key', FREE_CLOUD_PAGES_PER_MINUTE: '100' });
    const logs: Record<string, unknown>[] = [];
    const go = (req: Request) =>
      handleFreeReader(req, e, {
        providers: { gemini: gem.provider, deepseek: ds.provider },
        now: () => NOW,
        log: (x) => logs.push(x),
      });
    return { gem, ds, e, logs, go };
  }

  it('reads with the provider the person picked, and its own model', async () => {
    const { gem, ds, logs, go } = both();
    const res = await go(uploadWith('deepseek'));
    expect(res.status).toBe(200);
    expect(ds.calls).toHaveLength(1);
    expect(gem.calls).toHaveLength(0);
    expect(ds.calls[0]?.model).toBe('deepseek-flash');
    expect(((await res.json()) as { meta: { model: string } }).meta.model).toBe('deepseek-flash');
    expect(logs[0]).toMatchObject({
      provider: 'deepseek',
      model: 'deepseek-flash',
      thinking: 'none',
    });
  });

  it('uses the first provider on when none is picked', async () => {
    const { gem, ds, go } = both();
    expect((await go(uploadWith(null))).status).toBe(200);
    expect(gem.calls).toHaveLength(1);
    expect(ds.calls).toHaveLength(0);
  });

  it('refuses a provider that is not on, before counting anything', async () => {
    const gem = fakeProvider(ok);
    const e = env();
    const res = await handleFreeReader(uploadWith('deepseek'), e, {
      providers: { gemini: gem.provider },
      now: () => NOW,
      log: () => undefined,
    });
    expect(res.status).toBe(400);
    expect(gem.calls).toHaveLength(0);
    // Nothing was counted: the next page read is the visitor's first.
    const next = await handleFreeReader(uploadWith('gemini'), e, {
      providers: { gemini: gem.provider },
      now: () => NOW,
      log: () => undefined,
    });
    expect(next.status).toBe(200);
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([1]);
  });

  it('counts both providers against the same limits', async () => {
    const { gem, ds, e, go } = both();
    expect((await go(uploadWith('gemini', 3))).status).toBe(200);
    expect((await go(uploadWith('deepseek', 2))).status).toBe(200);
    // The visitor's 5 pages a day are used, whichever provider is asked next.
    const next = await go(uploadWith('deepseek', 1));
    expect(next.status).toBe(429);
    expect(await next.json()).toMatchObject({ error: { code: 'visitor_limit' } });
    expect(gem.calls).toHaveLength(3);
    expect(ds.calls).toHaveLength(2);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([5]);
  });

  it('names DeepSeek when its account has no credit, and hands the page back', async () => {
    const ds = fakeProvider(() => ({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 402,
      apiError: { type: 'unknown', message: 'Insufficient Balance' },
      message: 'no money',
      latencyMs: 1,
    }));
    const e = env({ GEMINI_API_KEY: undefined, DEEPSEEK_API_KEY: 'ds-key' });
    const res = await handleFreeReader(uploadWith(null), e, {
      providers: { deepseek: ds.provider },
      now: () => NOW,
      log: () => undefined,
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('no_credit');
    expect(body.error.message).toContain('DeepSeek');
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([0]);
  });

  it('treats DeepSeek\'s "Model Not Exist" as a model it does not know', async () => {
    const ds = fakeProvider(() => ({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 400,
      apiError: { type: 'invalid_request_error', message: 'Model Not Exist' },
      message: 'bad',
      latencyMs: 1,
    }));
    const e = env({ GEMINI_API_KEY: undefined, DEEPSEEK_API_KEY: 'ds-key' });
    const res = await handleFreeReader(uploadWith('deepseek'), e, {
      providers: { deepseek: ds.provider },
      now: () => NOW,
      log: () => undefined,
    });
    expect(await res.json()).toMatchObject({ error: { code: 'model_not_found' } });
  });
});

describe('free cloud reader: reading', () => {
  it('reads the photos into the same invoice answer as the licensed reader', async () => {
    const e = env();
    const { provider, calls } = fakeProvider(ok);
    const logs: Record<string, unknown>[] = [];
    const res = await run(upload(2), e, provider, logs);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown> & {
      lines: unknown[];
      header: Record<string, unknown>;
      meta: Record<string, unknown>;
    };
    expect(body.kind).toBe('invoice');
    expect(body.header.supplier).toBe('Sample Wholesale Ltd');
    expect(body.lines).toHaveLength(4);
    expect(body.meta).toMatchObject({
      images: 2,
      allowance: { entitled: false, used: 2, limit: 5, resetsOn: '2031-02-04' },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.prompt).toContain('pharmaceutical supplier invoice');
    // The free reader says how pack sizes are written; DawaTill's own prompt is left as measured.
    expect(calls[0]?.prompt).toContain("A number followed by 's, such as 30's, means 30 per pack.");
    expect(INVOICE_PROMPT).not.toContain('30 per pack');
    expect(body.meta.promptVersion).toBe(`${PROMPT_VERSION}+pack1`);
  });

  it('logs counts, timings and tokens, never the photo, the answer or the address', async () => {
    const logs: Record<string, unknown>[] = [];
    await run(upload(1), env(), fakeProvider(ok).provider, logs);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      route: 'free-invoice',
      status: 200,
      pages: 1,
      okPages: 1,
      inputTokens: 1000,
      outputTokens: 400,
      provider: 'gemini',
    });
    const text = JSON.stringify(logs);
    for (const secret of ['192.0.2.10', 'Examplomol', 'Sample Wholesale', 'TB1001', 'test-key']) {
      expect(text).not.toContain(secret);
    }
  });

  it('is off when not turned on, and never calls the model', async () => {
    const { provider, calls } = fakeProvider(ok);
    const res = await run(upload(1), env({ FREE_CLOUD_READER: undefined }), provider);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'not_enabled' } });
    expect(calls).toHaveLength(0);
  });

  it('refuses a request from another site or with no origin', async () => {
    const { provider, calls } = fakeProvider(ok);
    expect(
      (await run(upload(1, { origin: 'https://other.example' }), env(), provider)).status,
    ).toBe(403);
    const noOrigin = new Request(`${SITE}${FREE_CLOUD_PATHS.invoice}`, {
      method: 'POST',
      body: new FormData(),
    });
    expect((await run(noOrigin, env(), provider)).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('refuses what is not a JPEG upload, and too many pages', async () => {
    const { provider } = fakeProvider(ok);
    const png = new FormData();
    png.append('image', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0])]), 'x.png');
    const bad = new Request(`${SITE}${FREE_CLOUD_PATHS.invoice}`, {
      method: 'POST',
      body: png,
      headers: { origin: SITE },
    });
    expect((await run(bad, env(), provider)).status).toBe(400);
    expect((await run(upload(0), env(), provider)).status).toBe(400);
    expect((await run(upload(6), env(), provider)).status).toBe(400);
    const get = new Request(`${SITE}${FREE_CLOUD_PATHS.invoice}`);
    expect((await run(get, env(), provider)).status).toBe(405);
  });
});

describe('free cloud reader: limits', () => {
  it('with the default settings, a read of the most pages offered goes through', async () => {
    const e = env();
    const { provider, calls } = fakeProvider(ok);
    const status = (await (
      await run(new Request(`${SITE}${FREE_CLOUD_PATHS.status}`), e, provider)
    ).json()) as { maxPagesPerRead: number };
    const res = await run(upload(status.maxPagesPerRead), e, provider);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(status.maxPagesPerRead);
    // One page more than offered is refused before anything is counted or sent.
    const more = await run(
      upload(status.maxPagesPerRead + 1, { 'cf-connecting-ip': '198.51.100.9' }),
      e,
      provider,
    );
    expect(more.status).toBe(400);
    expect(calls).toHaveLength(status.maxPagesPerRead);
  });

  it('never offers more pages in one read than the per-minute or daily limits allow', async () => {
    const statusWith = async (over: Partial<FreeReaderEnv>) =>
      (
        (await (
          await run(new Request(`${SITE}${FREE_CLOUD_PATHS.status}`), env(over), null)
        ).json()) as { maxPagesPerRead: number }
      ).maxPagesPerRead;
    expect(await statusWith({ FREE_CLOUD_PAGES_PER_MINUTE: '2' })).toBe(2);
    expect(
      await statusWith({ FREE_CLOUD_VISITOR_DAILY_PAGES: '3', FREE_CLOUD_PAGES_PER_MINUTE: '30' }),
    ).toBe(3);
    expect(
      await statusWith({ FREE_CLOUD_VISITOR_DAILY_PAGES: '40', FREE_CLOUD_PAGES_PER_MINUTE: '30' }),
    ).toBe(8);
    expect(
      await statusWith({ FREE_CLOUD_VISITOR_DAILY_TRIES: '2', FREE_CLOUD_PAGES_PER_MINUTE: '30' }),
    ).toBe(2);
  });

  it('stops a visitor at the daily allowance, before calling the model', async () => {
    const e = env({ FREE_CLOUD_PAGES_PER_MINUTE: '100' });
    const { provider, calls } = fakeProvider(ok);
    expect((await run(upload(3), e, provider)).status).toBe(200);
    const res = await run(upload(3), e, provider);
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('visitor_limit');
    expect(body.error.message).toContain('Read on this device');
    expect(calls).toHaveLength(3);
    // Another visitor still has their own allowance.
    expect((await run(upload(2, { 'cf-connecting-ip': '198.51.100.7' }), e, provider)).status).toBe(
      200,
    );
  });

  it('stops the whole site at its daily cap', async () => {
    const e = env({ FREE_CLOUD_DAILY_PAGES: '3', FREE_CLOUD_PAGES_PER_MINUTE: '100' });
    const { provider } = fakeProvider(ok);
    expect((await run(upload(2), e, provider)).status).toBe(200);
    const res = await run(upload(2, { 'cf-connecting-ip': '198.51.100.7' }), e, provider);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { code: 'daily_limit' } });
  });

  it('keeps under the per-minute rate, saying busy', async () => {
    const e = env({ FREE_CLOUD_PAGES_PER_MINUTE: '2' });
    const { provider } = fakeProvider(ok);
    expect((await run(upload(2), e, provider)).status).toBe(200);
    const res = await run(upload(1, { 'cf-connecting-ip': '198.51.100.7' }), e, provider);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { code: 'busy' } });
  });

  it("lets only one of several reads sent at once through a visitor's daily allowance", async () => {
    const e = env({ FREE_CLOUD_PAGES_PER_MINUTE: '100' });
    const { provider, calls } = fakeProvider(ok);
    const results = await Promise.all(Array.from({ length: 6 }, () => run(upload(5), e, provider)));
    const codes = await Promise.all(
      results.map(async (r) =>
        r.status === 200 ? 'ok' : ((await r.json()) as { error: { code: string } }).error.code,
      ),
    );
    expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
    expect(codes.filter((c) => c === 'visitor_limit')).toHaveLength(5);
    expect(calls).toHaveLength(5);
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([5]);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([5]);
  });

  it("never passes the site's daily cap with reads from many visitors at once", async () => {
    const e = env({ FREE_CLOUD_DAILY_PAGES: '7', FREE_CLOUD_PAGES_PER_MINUTE: '100' });
    const { provider, calls } = fakeProvider(ok);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        run(upload(2, { 'cf-connecting-ip': `198.51.100.${String(i + 1)}` }), e, provider),
      ),
    );
    const accepted = results.filter((r) => r.status === 200).length;
    expect(accepted).toBe(3);
    for (const r of results.filter((x) => x.status !== 200)) {
      expect(await r.json()).toMatchObject({ error: { code: 'daily_limit' } });
    }
    expect(calls).toHaveLength(6);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([6]);
  });

  it('never passes the per-minute rate with reads from many visitors at once', async () => {
    const e = env({ FREE_CLOUD_PAGES_PER_MINUTE: '4' });
    const { provider, calls } = fakeProvider(ok);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        run(upload(1, { 'cf-connecting-ip': `203.0.113.${String(i + 1)}` }), e, provider),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(4);
    for (const r of results.filter((x) => x.status !== 200)) {
      expect(await r.json()).toMatchObject({ error: { code: 'busy' } });
    }
    expect(calls).toHaveLength(4);
    expect(countsStartingWith(e.READER_DB, 'minute:')).toEqual([4]);
    // A refused read takes nothing from the visitor's own allowance or the site's day.
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([4]);
  });

  it('counts the addresses of one IPv6 network as one visitor', async () => {
    const e = env({ FREE_CLOUD_PAGES_PER_MINUTE: '100' });
    const { provider } = fakeProvider(ok);
    const statuses: number[] = [];
    for (let i = 1; i <= 15; i++) {
      const address = `2001:db8:4:5:${i.toString(16)}::${(i * 7).toString(16)}`;
      statuses.push((await run(upload(1, { 'cf-connecting-ip': address }), e, provider)).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([5]);
    // The next network along has its own allowance.
    expect(
      (await run(upload(1, { 'cf-connecting-ip': '2001:db8:4:6::1' }), e, provider)).status,
    ).toBe(200);
  });

  it('passes on Google being busy, once, and hands the pages back', async () => {
    const e = env();
    const { provider, calls } = fakeProvider(() => ({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 429,
      message: 'busy',
      latencyMs: 1,
    }));
    const logs: Record<string, unknown>[] = [];
    const res = await run(upload(1), e, provider, logs);
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('busy');
    expect(body.error.message).toContain('read on this device');
    expect(calls).toHaveLength(1);
    expect(logs[0]).toMatchObject({ status: 429, failed: [{ page: 1, reason: 'api_429' }] });
    // The page was handed back, to the visitor, the site and the minute.
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([0]);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([0]);
    expect(countsStartingWith(e.READER_DB, 'minute:')).toEqual([0]);
  });

  it('gives a cut-off page back to the visitor but keeps it counted for the site', async () => {
    const e = env();
    const { provider } = fakeProvider(() => ({
      ok: false,
      kind: 'error',
      reason: 'max_tokens',
      finishReason: 'MAX_TOKENS',
      usage: { inputTokens: 1500, outputTokens: 16000 },
      message: 'cut',
      latencyMs: 1,
    }));
    const logs: Record<string, unknown>[] = [];
    expect((await run(upload(1), e, provider, logs)).status).toBe(502);
    // The visitor got nothing, so it costs them nothing.
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([0]);
    // The model ran, so the key's own allowance at Google was used: the site counts stay.
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([1]);
    expect(countsStartingWith(e.READER_DB, 'minute:')).toEqual([1]);
    expect(logs[0]).toMatchObject({
      status: 502,
      code: 'provider_error',
      outputTokens: 16000,
      failed: [{ page: 1, reason: 'max_tokens', finish: 'MAX_TOKENS', outputTokens: 16000 }],
    });
  });

  it('stops one visitor whose pages keep failing at their pages tried, not at the site day', async () => {
    const e = env();
    const empty = (): VisionResult => ({
      ok: false,
      kind: 'error',
      reason: 'no_text',
      message: 'empty',
      latencyMs: 1,
    });
    const { provider, calls } = fakeProvider(empty);
    const statuses: number[] = [];
    // 4 pages a minute (the site's per-minute limit) for 20 minutes, all from one address.
    for (let minute = 0; minute < 20; minute++) {
      const at = NOW + minute * 60_000;
      const res = await handleFreeReader(upload(4), e, {
        providers: { gemini: provider },
        now: () => at,
        log: () => undefined,
      });
      statuses.push(res.status);
    }
    // Two reads of 4 fit in the 10 pages tried; the third would pass it, and so does every later one.
    expect(calls).toHaveLength(8);
    expect(statuses.slice(0, 2)).toEqual([502, 502]);
    expect(statuses.slice(2).every((s) => s === 429)).toBe(true);
    expect(countsStartingWith(e.READER_DB, 'tried:')).toEqual([8]);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([8]);
    // The pages that gave nothing still cost the visitor none of their pages read.
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([0]);
    // Another visitor can still read (a minute on, so the per-minute limit has room).
    const other = fakeProvider(ok);
    const later = NOW + 20 * 60_000;
    expect(
      (
        await handleFreeReader(upload(1, { 'cf-connecting-ip': '198.51.100.20' }), e, {
          providers: { gemini: other.provider },
          now: () => later,
          log: () => undefined,
        })
      ).status,
    ).toBe(200);
  });

  it('hands pages tried back when Google never ran them', async () => {
    const e = env();
    const { provider } = fakeProvider(() => ({
      ok: false,
      kind: 'error',
      reason: 'unreachable',
      message: 'down',
      latencyMs: 1,
    }));
    expect((await run(upload(2), e, provider)).status).toBe(502);
    expect(countsStartingWith(e.READER_DB, 'tried:')).toEqual([0]);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([0]);
  });

  it('logs the length of an answer it could not parse, never the answer', async () => {
    const e = env();
    const secretWords = 'Examplomol not json at all';
    const { provider } = fakeProvider(() => ({ ok: true, text: secretWords, latencyMs: 2 }));
    const logs: Record<string, unknown>[] = [];
    expect((await run(upload(1), e, provider, logs)).status).toBe(502);
    expect(logs[0]).toMatchObject({
      failed: [{ page: 1, reason: 'unparsable', chars: secretWords.length }],
    });
    expect(JSON.stringify(logs)).not.toContain('Examplomol');
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([0]);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([1]);
  });

  it("says the key was not accepted, logs Google's status and reason, and hands the page back", async () => {
    const e = env();
    const { provider } = fakeProvider(() => ({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 400,
      apiError: {
        type: 'INVALID_ARGUMENT',
        message: 'API key not valid.',
        code: 'API_KEY_INVALID',
      },
      message: 'bad',
      latencyMs: 1,
    }));
    const logs: Record<string, unknown>[] = [];
    const res = await run(upload(1), e, provider, logs);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: 'key_invalid' } });
    expect(logs[0]).toMatchObject({
      code: 'key_invalid',
      failed: [
        {
          reason: 'api_400',
          httpStatus: 400,
          apiError: { type: 'INVALID_ARGUMENT', code: 'API_KEY_INVALID' },
        },
      ],
    });
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([0]);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([0]);
    expect(countsStartingWith(e.READER_DB, 'minute:')).toEqual([0]);
  });

  it.each([401, 403])('treats Google answering %i as a key it did not accept', async (status) => {
    const { provider } = fakeProvider(() => ({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status,
      message: 'no',
      latencyMs: 1,
    }));
    const res = await run(upload(1), env(), provider);
    expect(await res.json()).toMatchObject({ error: { code: 'key_invalid' } });
  });

  it('keeps an ordinary bad request apart from a bad key', async () => {
    const { provider } = fakeProvider(() => ({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 400,
      apiError: { type: 'INVALID_ARGUMENT', message: 'Bad field.' },
      message: 'bad',
      latencyMs: 1,
    }));
    const res = await run(upload(1), env(), provider);
    expect(await res.json()).toMatchObject({ error: { code: 'provider_error' } });
  });

  it('says the model was not found and hands the page back', async () => {
    const e = env({ GEMINI_MODEL: 'no-such-model' });
    const { provider, calls } = fakeProvider(() => ({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 404,
      apiError: { type: 'NOT_FOUND', message: 'models/no-such-model is not found.' },
      message: 'gone',
      latencyMs: 1,
    }));
    const logs: Record<string, unknown>[] = [];
    const res = await run(upload(1), e, provider, logs);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: 'model_not_found' } });
    expect(calls[0]?.model).toBe('no-such-model');
    expect(logs[0]).toMatchObject({ model: 'no-such-model', code: 'model_not_found' });
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([0]);
  });

  it('says the reader took too long when every page ran out of time', async () => {
    const e = env();
    const { provider } = fakeProvider(() => ({
      ok: false,
      kind: 'timeout',
      reason: 'timeout',
      message: 'slow',
      latencyMs: 42000,
    }));
    const logs: Record<string, unknown>[] = [];
    const res = await run(upload(1), e, provider, logs);
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ error: { code: 'slow' } });
    expect(logs[0]).toMatchObject({ failed: [{ reason: 'timeout', ms: 42000 }] });
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([0]);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([1]);
  });

  it('hands the visitor their pages back when reading crashes', async () => {
    const e = env();
    const provider: VisionProvider = { read: () => Promise.reject(new TypeError('boom')) };
    const logs: Record<string, unknown>[] = [];
    const res = await run(upload(1), e, provider, logs);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: 'server' } });
    expect(logs[0]).toMatchObject({ code: 'server', error: 'TypeError' });
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([0]);
  });

  it('counts only the pages that worked against the visitor', async () => {
    const e = env();
    let n = 0;
    const { provider } = fakeProvider(() =>
      ++n === 2
        ? { ok: false, kind: 'timeout', reason: 'timeout', message: 'slow', latencyMs: 1 }
        : ok(),
    );
    const res = await run(upload(2), e, provider);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { meta: { allowance: { used: number } } };
    expect(body.meta.allowance.used).toBe(1);
    expect(countsStartingWith(e.READER_DB, 'visitor:')).toEqual([1]);
    expect(countsStartingWith(e.READER_DB, 'site:')).toEqual([2]);
  });

  it('returns the pages that worked when one page fails', async () => {
    let n = 0;
    const { provider } = fakeProvider(() =>
      ++n === 2
        ? { ok: false, kind: 'timeout', reason: 'timeout', message: 'slow', latencyMs: 1 }
        : ok(),
    );
    const res = await run(upload(2), env(), provider);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { lines: unknown[]; failedPages: number[] };
    expect(body.lines).toHaveLength(2);
    // Pages are counted from 0, as the licensed reader answers.
    expect(body.failedPages).toEqual([1]);
  });

  it('says so when the model declines to read', async () => {
    const { provider } = fakeProvider(() => ({
      ok: false,
      kind: 'refusal',
      reason: 'refusal',
      message: 'no',
      latencyMs: 1,
    }));
    const res = await run(upload(1), env(), provider);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: 'refused' } });
  });
});
