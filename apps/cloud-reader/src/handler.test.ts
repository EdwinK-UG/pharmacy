import type { CloudErrorBody, CloudInvoiceResponse, CloudPackResponse } from '@dawa/cloud-reading';
import { SYNC_DEVICE_HEADER, SYNC_KID_HEADER, SYNC_LICENCE_HEADER } from '@dawa/sync';
import { describe, expect, it } from 'vitest';
import { handleRequest, providerFor } from './index.js';
import { PACK_PROMPT, INVOICE_PROMPT } from './prompts.js';
import { NOW, form, harness, ok, post, proofFor, signed, vendor, JPEG } from './test-helpers.js';
import { readSettings, type Env } from './env.js';

const env = (over: Partial<Env> = {}): Env => ({
  LICENCE_PUBLIC_KEYS: vendor.publicKeyHex,
  ANTHROPIC_API_KEY: 'sk-ant-test-not-real-0000000000',
  ...over,
});

const PACK_OK = { batch: 'Batch No. AB12345', expiry: '2028-03', mfg: '2025-03' };

describe('POST /v1/read/pack', () => {
  it('reads a pack photo with the Haiku default and the tested prompt', async () => {
    const h = harness();
    h.script(() => ok(PACK_OK));
    const res = await handleRequest(await post('/v1/read/pack', form({})), env(), h.deps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as CloudPackResponse;
    expect(body.kind).toBe('pack');
    expect(body.batch).toMatchObject({ value: 'AB12345', uncertain: false });
    expect(body.expiry.value).toBe('2028-03');
    expect(body.mfg.value).toBe('2025-03');
    expect(body.meta.model).toBe('claude-haiku-5-5');
    expect(body.meta.allowance).toEqual({ entitled: true });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.model).toBe('claude-haiku-5-5');
    expect(h.calls[0]?.prompt).toBe(PACK_PROMPT);
  });

  it('model ids come from env vars', async () => {
    const h = harness();
    h.script(() => ok(PACK_OK));
    await handleRequest(
      await post('/v1/read/pack', form({})),
      env({ PACK_MODEL: 'claude-haiku-9-9' }),
      h.deps,
    );
    expect(h.calls[0]?.model).toBe('claude-haiku-9-9');
  });

  it('merges up to three photos: agreement is sure, disagreement is uncertain', async () => {
    const h = harness();
    h.script((_r, n) =>
      ok({ batch: n === 0 ? 'AB12345' : 'AB12346', expiry: '2028-03', mfg: null }),
    );
    const res = await handleRequest(
      await post('/v1/read/pack', form({ images: [JPEG, JPEG] })),
      env(),
      h.deps,
    );
    const body = (await res.json()) as CloudPackResponse;
    expect(body.batch.uncertain).toBe(true);
    expect(body.batch.confidence).toBeLessThan(0.85);
    expect(body.expiry).toMatchObject({ value: '2028-03', uncertain: false });
    expect(body.expiry.confidence).toBeGreaterThanOrEqual(0.95);
    expect(body.mfg.value).toBeNull();
    expect(body.notes.join(' ')).toMatch(/disagree on the batch/);
  });

  it('flags a serial/GTIN-like batch, an implausible expiry and mfg after expiry', async () => {
    const h = harness();
    h.script(() => ok({ batch: '08901234567890', expiry: '2031-01', mfg: '2031-06' }));
    const res = await handleRequest(await post('/v1/read/pack', form({})), env(), h.deps);
    const body = (await res.json()) as CloudPackResponse;
    expect(body.batch.uncertain).toBe(true);
    expect(body.expiry.uncertain).toBe(true);
    expect(body.mfg.uncertain).toBe(true);
  });

  it('null stays null: nothing invented', async () => {
    const h = harness();
    h.script(() => ok({ batch: null, expiry: null, mfg: null }));
    const body = (await (
      await handleRequest(await post('/v1/read/pack', form({})), env(), h.deps)
    ).json()) as CloudPackResponse;
    expect(body.batch.value).toBeNull();
    expect(body.expiry.value).toBeNull();
  });

  it('rejects a fourth photo, a non-JPEG and a missing image', async () => {
    const h = harness();
    const four = await handleRequest(
      await post('/v1/read/pack', form({ images: [JPEG, JPEG, JPEG, JPEG] })),
      env(),
      h.deps,
    );
    expect(four.status).toBe(400);
    const png = await handleRequest(
      await post(
        '/v1/read/pack',
        form({ images: [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])] }),
      ),
      env(),
      h.deps,
    );
    expect(png.status).toBe(400);
    const none = await handleRequest(
      await post('/v1/read/pack', form({ images: [] })),
      env(),
      h.deps,
    );
    expect(none.status).toBe(400);
    expect(h.calls).toHaveLength(0);
  });

  it('a refusal is 422 and a provider failure is 502; both hand the free read back', async () => {
    const h = harness();
    const noFeature = signed({ features: ['pos'] });
    h.script(() => ({ ok: false, kind: 'refusal', message: 'x', latencyMs: 1 }));
    const r1 = await handleRequest(
      await post('/v1/read/pack', form({ licence: noFeature })),
      env(),
      h.deps,
    );
    expect(r1.status).toBe(422);
    expect(((await r1.json()) as CloudErrorBody).error.code).toBe('refused');
    h.script(() => ({ ok: false, kind: 'timeout', message: 'x', latencyMs: 1 }));
    const r2 = await handleRequest(
      await post('/v1/read/pack', form({ licence: noFeature })),
      env(),
      h.deps,
    );
    expect(r2.status).toBe(502);
    expect(h.usage.dump()['trial:lic_PILOTONE0001:202612:pack']).toBe(0);
  });

  it('unparsable model text is a provider error', async () => {
    const h = harness();
    h.script(() => ({ ok: true, text: 'I cannot help', latencyMs: 1 }));
    const res = await handleRequest(await post('/v1/read/pack', form({})), env(), h.deps);
    expect(res.status).toBe(502);
  });
});

describe('POST /v1/read/invoice', () => {
  const page1 = {
    supplier: 'S1 Pharma Ltd',
    invoice_number: 'INV-0042',
    invoice_date: '2026-11-30',
    total: null,
    lines: [
      {
        description: 'AMOXICILLIN 500MG CAPS',
        pack: '10x10',
        qty: 5,
        free_qty: null,
        batch: 'AMX2409',
        expiry: '2028-09',
        unit_price: 12000,
        amount: 60000,
      },
      {
        description: 'PARACETAMOL 500MG',
        pack: '100s',
        qty: 3,
        free_qty: 1,
        batch: '12',
        expiry: '2027-13',
        unit_price: 5000,
        amount: 20000,
      },
    ],
  };
  const page2 = {
    supplier: 'S1 Pharma Ltd',
    invoice_number: 'INV-0042',
    invoice_date: null,
    total: 100000,
    lines: [
      {
        description: 'ORS SACHETS',
        pack: null,
        qty: 10,
        free_qty: null,
        batch: null,
        expiry: null,
        unit_price: 2000,
        amount: 20000,
      },
    ],
  };

  it('reads pages with the Sonnet default and merges them in order', async () => {
    const h = harness();
    h.script((_r, n) => ok(n === 0 ? page1 : page2));
    const res = await handleRequest(
      await post('/v1/read/invoice', form({ images: [JPEG, JPEG], session: 'sess-abcdef123' })),
      env(),
      h.deps,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as CloudInvoiceResponse;
    expect(body.meta.model).toBe('claude-sonnet-5-5');
    expect(h.calls.every((c) => c.prompt === INVOICE_PROMPT)).toBe(true);
    expect(body.header).toEqual({
      supplier: 'S1 Pharma Ltd',
      invoiceNo: 'INV-0042',
      invoiceDate: '2026-11-30',
      total: 100000,
    });
    expect(body.lines.map((l) => l.description)).toEqual([
      'AMOXICILLIN 500MG CAPS',
      'PARACETAMOL 500MG',
      'ORS SACHETS',
    ]);
    const [a, b, c] = body.lines;
    expect(a).toMatchObject({
      qty: 5,
      batchNo: 'AMX2409',
      expiryDate: '2028-09',
      unitCost: 12000,
      lineTotal: 60000,
      arithmetic: 'ok',
      uncertain: [],
    });
    // 3 x 5000 = 15000, not 20000; "12" is no batch; 2027-13 is no month.
    expect(b?.arithmetic).toBe('mismatch');
    expect(b?.uncertain).toEqual(
      expect.arrayContaining(['qty', 'unitCost', 'lineTotal', 'batchNo', 'expiryDate']),
    );
    expect(b?.freeQty).toBe(1);
    expect(b?.expiryDate).toBeNull();
    expect(c).toMatchObject({ batchNo: '', expiryDate: null, packText: '', uncertain: [] });
    expect(body.totalMatches).toBe(true);
    expect(body.failedPages).toEqual([]);
  });

  it('notes a total that the lines do not reach', async () => {
    const h = harness();
    h.script(() => ok({ ...page2, total: 999999 }));
    const body = (await (
      await handleRequest(await post('/v1/read/invoice', form({})), env(), h.deps)
    ).json()) as CloudInvoiceResponse;
    expect(body.totalMatches).toBe(false);
    expect(body.notes.join(' ')).toMatch(/lines add up/);
  });

  it('keeps the pages that read and names the one that failed', async () => {
    const h = harness();
    h.script((_r, n) =>
      n === 1 ? { ok: false, kind: 'timeout', message: 't', latencyMs: 1 } : ok(page1),
    );
    const body = (await (
      await handleRequest(
        await post('/v1/read/invoice', form({ images: [JPEG, JPEG] })),
        env(),
        h.deps,
      )
    ).json()) as CloudInvoiceResponse;
    expect(body.failedPages).toEqual([1]);
    expect(body.lines).toHaveLength(2);
    expect(body.notes.join(' ')).toMatch(/Page 2 could not be read/);
    // The log says which page failed and why, even though the read as a whole succeeded.
    expect(h.logs.at(-1)).toMatchObject({
      status: 200,
      failed: [{ image: 2, reason: 'timeout', ms: 1 }],
      maxTokens: 8000,
    });
  });
});

describe('who may read (ADR-022)', () => {
  const trial = () => signed({ features: ['pos'] });
  const reqPack = (licence: string, proof?: string | null) =>
    post('/v1/read/pack', form({ licence }), proof);

  it('a licence without cloud-reading gets the monthly free allowance, then a 402', async () => {
    const h = harness();
    h.script(() => ok(PACK_OK));
    const e = env({ TRIAL_PACKS_PER_MONTH: '2' });
    const r1 = await handleRequest(await reqPack(trial()), e, h.deps);
    expect(((await r1.json()) as CloudPackResponse).meta.allowance).toMatchObject({
      entitled: false,
      used: 1,
      limit: 2,
      resetsOn: '2027-01-01',
    });
    expect((await handleRequest(await reqPack(trial()), e, h.deps)).status).toBe(200);
    const r3 = await handleRequest(await reqPack(trial()), e, h.deps);
    expect(r3.status).toBe(402);
    const body = (await r3.json()) as CloudErrorBody;
    expect(body.error.code).toBe('allowance_exhausted');
    expect(body.allowance).toMatchObject({ used: 2, limit: 2 });
    expect(h.calls).toHaveLength(2);
  });

  it('allowance 0 means not entitled', async () => {
    const h = harness();
    const res = await handleRequest(
      await reqPack(trial()),
      env({ TRIAL_PACKS_PER_MONTH: '0' }),
      h.deps,
    );
    expect(res.status).toBe(402);
    expect(((await res.json()) as CloudErrorBody).error.code).toBe('not_entitled');
  });

  it('the paid feature has no monthly cap', async () => {
    const h = harness();
    h.script(() => ok(PACK_OK));
    const e = env({ TRIAL_PACKS_PER_MONTH: '1' });
    for (let i = 0; i < 4; i++) {
      expect((await handleRequest(await post('/v1/read/pack', form({})), e, h.deps)).status).toBe(
        200,
      );
    }
  });

  it('all pages of one invoice count once', async () => {
    const h = harness();
    h.script(() =>
      ok({ supplier: 's', invoice_number: '1', invoice_date: null, total: null, lines: [] }),
    );
    const e = env({ TRIAL_INVOICES_PER_MONTH: '1' });
    const page = async () =>
      post('/v1/read/invoice', form({ licence: trial(), session: 'inv-session-0001' }));
    expect((await handleRequest(await page(), e, h.deps)).status).toBe(200);
    expect((await handleRequest(await page(), e, h.deps)).status).toBe(200);
    expect(h.usage.dump()['trial:lic_PILOTONE0001:202612:invoice']).toBe(1);
    // A second invoice is over the allowance.
    const other = await post(
      '/v1/read/invoice',
      form({ licence: trial(), session: 'inv-session-0002' }),
    );
    expect((await handleRequest(other, e, h.deps)).status).toBe(402);
  });

  it('trial reads of every licence together stop at the global daily cap', async () => {
    const h = harness();
    h.script(() => ok(PACK_OK));
    const e = env({ TRIAL_GLOBAL_DAILY_CAP: '1' });
    expect((await handleRequest(await reqPack(trial()), e, h.deps)).status).toBe(200);
    const res = await handleRequest(await reqPack(trial()), e, h.deps);
    expect(res.status).toBe(429);
  });

  it('a per-minute limit applies per licence', async () => {
    const h = harness();
    h.script(() => ok(PACK_OK));
    const e = env({ RATE_LIMIT_PER_MINUTE: '2' });
    const go = async () => handleRequest(await post('/v1/read/pack', form({})), e, h.deps);
    expect((await go()).status).toBe(200);
    expect((await go()).status).toBe(200);
    expect((await go()).status).toBe(429);
  });

  it('refuses a missing, edited or foreign licence', async () => {
    const h = harness();
    const e = env();
    expect(
      (await handleRequest(await post('/v1/read/pack', form({ licence: null })), e, h.deps)).status,
    ).toBe(401);
    const edited = JSON.stringify({ ...JSON.parse(signed()), seats: 99 });
    expect(
      (await handleRequest(await post('/v1/read/pack', form({ licence: edited })), e, h.deps))
        .status,
    ).toBe(401);
    expect(
      (
        await handleRequest(
          await post('/v1/read/pack', form({})),
          env({ LICENCE_PUBLIC_KEYS: '' }),
          h.deps,
        )
      ).status,
    ).toBe(401);
    expect(h.calls).toHaveLength(0);
  });

  it('refuses a request not signed by a listed device, or signed long ago', async () => {
    const h = harness();
    const e = env();
    expect(
      (await handleRequest(await post('/v1/read/pack', form({}), null), e, h.deps)).status,
    ).toBe(401);
    expect(
      (
        await handleRequest(
          await post('/v1/read/pack', form({}), await proofFor('lic_PILOTONE0001', NOW, 'dev-9')),
          e,
          h.deps,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await handleRequest(
          await post(
            '/v1/read/pack',
            form({}),
            await proofFor('lic_PILOTONE0001', NOW - 3_600_000),
          ),
          e,
          h.deps,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await handleRequest(
          await post('/v1/read/pack', form({}), await proofFor('lic_OTHER0000001')),
          e,
          h.deps,
        )
      ).status,
    ).toBe(401);
  });

  it('refuses a lapsed subscription', async () => {
    const h = harness();
    const lapsed = signed({
      type: 'subscription',
      validUntil: '2026-01-31',
      features: ['cloud-reading'],
    });
    expect(
      (await handleRequest(await post('/v1/read/pack', form({ licence: lapsed })), env(), h.deps))
        .status,
    ).toBe(401);
  });

  it('refuses the public test licence unless this is a staging Worker', async () => {
    const { signLicence, generateKeyPair, keyIdOf } = await import('@dawa/licensing');
    // A licence that claims to be a test licence is refused by default, whatever signed it.
    const kp = generateKeyPair();
    const { licenceBody, device } = await import('./test-helpers.js');
    const body = licenceBody({
      licenceId: 'lic_TESTBUILD0001',
      kid: keyIdOf(kp.publicKeyHex),
      devices: [
        {
          deviceId: 'dev-1',
          pubKey: device.publicKeyHex,
          fingerprintHash: 'a'.repeat(64),
          activatedAt: '2026-12-01T08:00:00Z',
        },
      ],
    });
    const lic = JSON.stringify(signLicence(body, kp.secretKeyHex));
    const h = harness();
    const e = env({ LICENCE_PUBLIC_KEYS: kp.publicKeyHex });
    const res = await handleRequest(
      await post('/v1/read/pack', form({ licence: lic }), await proofFor('lic_TESTBUILD0001')),
      e,
      h.deps,
    );
    expect(res.status).toBe(401);
    expect(((await res.json()) as CloudErrorBody).error.message).toMatch(/TEST licence/);
  });
});

describe('privacy and secrets', () => {
  it('logs counts and timings only, never images, text or the key', async () => {
    const h = harness();
    h.script(() => ok(PACK_OK));
    const res = await handleRequest(await post('/v1/read/pack', form({})), env(), h.deps);
    const text = JSON.stringify(h.logs) + (await res.clone().text());
    expect(text).not.toContain('sk-ant');
    expect(h.logs.length).toBeGreaterThan(0);
    for (const l of h.logs) {
      expect(Object.keys(l).sort()).toEqual([
        'images',
        'kind',
        'model',
        'ms',
        'okImages',
        'status',
      ]);
    }
  });

  it('logs why a read failed as a short code and a time, never the text', async () => {
    const h = harness();
    h.script(() => ({
      ok: false,
      kind: 'error',
      reason: 'max_tokens',
      message: 'The answer was cut off',
      latencyMs: 41_000,
    }));
    const cut = await handleRequest(await post('/v1/read/invoice', form({})), env(), h.deps);
    expect(cut.status).toBe(502);
    expect(h.logs.at(-1)).toMatchObject({
      kind: 'invoice',
      status: 502,
      outcome: 'max_tokens',
      failed: [{ image: 1, reason: 'max_tokens', ms: 41_000 }],
      maxTokens: 8000,
    });
    h.script(() => ({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 529,
      message: 'The model service answered 529',
      latencyMs: 300,
    }));
    await handleRequest(await post('/v1/read/invoice', form({})), env(), h.deps);
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'api_529' });
    h.script(() => ({ ok: true, text: 'Patient Jane Doe, Amoxil', latencyMs: 2 }));
    await handleRequest(await post('/v1/read/invoice', form({})), env(), h.deps);
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'unparsable' });
    const text = JSON.stringify(h.logs);
    expect(text).not.toMatch(/Jane|Amoxil|cut off|answered 529/);
  });

  it("logs the model service's error type and message on an API error, never to the till", async () => {
    const h = harness();
    h.script(() => ({
      ok: false,
      kind: 'error',
      reason: 'api_status',
      status: 400,
      apiError: {
        type: 'invalid_request_error',
        message: 'Your credit balance is too low to access the Anthropic API.',
        requestId: 'req_011ABC',
      },
      message: 'The model service answered 400',
      latencyMs: 900,
    }));
    const res = await handleRequest(await post('/v1/read/invoice', form({})), env(), h.deps);
    expect(res.status).toBe(502);
    expect(h.logs.at(-1)).toMatchObject({
      status: 502,
      outcome: 'api_400',
      failed: [
        {
          image: 1,
          reason: 'api_400',
          ms: 900,
          apiError: {
            type: 'invalid_request_error',
            message: 'Your credit balance is too low to access the Anthropic API.',
            requestId: 'req_011ABC',
          },
        },
      ],
    });
    expect(await res.text()).not.toMatch(/credit|invalid_request_error|req_011ABC/);
  });

  it('answers 500 "not set up" with no provider, never anything about the key', async () => {
    const h = harness();
    h.deps.provider = null;
    const res = await handleRequest(
      await post('/v1/read/pack', form({})),
      env({ ANTHROPIC_API_KEY: '' }),
      h.deps,
    );
    expect(res.status).toBe(500);
  });

  it('answers /health, CORS preflight and unknown paths', async () => {
    const h = harness();
    expect(
      (await handleRequest(new Request('https://reader.test/health'), env(), h.deps)).status,
    ).toBe(200);
    const pre = await handleRequest(
      new Request('https://reader.test/v1/read/pack', { method: 'OPTIONS' }),
      env(),
      h.deps,
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toContain('x-dawa-device');
    // Every header the sync client sends (a browser's preflight refuses anything else: on staging
    // the test licence's kid header made every sync request look offline).
    const allowed = (pre.headers.get('access-control-allow-headers') ?? '').split(/,\s*/);
    for (const h of [SYNC_DEVICE_HEADER, SYNC_LICENCE_HEADER, SYNC_KID_HEADER, 'content-type']) {
      expect(allowed).toContain(h);
    }
    expect(
      (await handleRequest(new Request('https://reader.test/nope'), env(), h.deps)).status,
    ).toBe(400);
  });

  it('keeps NOW stable for the tests above', () => {
    expect(NOW).toBe(Date.UTC(2026, 11, 4, 9));
  });
});

describe('MODEL_PROVIDER: Anthropic by default, Amazon Bedrock when set', () => {
  it('reads the provider settings, with Anthropic and eu-west-1 as the defaults', () => {
    expect(readSettings(env())).toMatchObject({
      provider: 'anthropic',
      bedrockRegion: 'eu-west-1',
      bedrockModelPrefix: 'global.anthropic.',
    });
    const s = readSettings(
      env({
        MODEL_PROVIDER: ' Bedrock ',
        BEDROCK_REGION: 'us-east-1',
        BEDROCK_MODEL_PREFIX: 'us.anthropic.',
      }),
    );
    expect(s).toMatchObject({
      provider: 'bedrock',
      bedrockRegion: 'us-east-1',
      bedrockModelPrefix: 'us.anthropic.',
    });
    expect(readSettings(env({ MODEL_PROVIDER: 'openai' })).provider).toBe('anthropic');
  });

  it("builds the provider the setting names, from that provider's own secret", () => {
    expect(providerFor(env())?.name).toBe('anthropic');
    const bedrock = { MODEL_PROVIDER: 'bedrock', AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test-key' };
    expect(providerFor(env(bedrock))?.name).toBe('bedrock');
    // Bedrock never falls back to the Anthropic key, and a bad region is "not set up".
    expect(providerFor(env({ MODEL_PROVIDER: 'bedrock' }))).toBeNull();
    expect(providerFor(env({ ...bedrock, BEDROCK_REGION: 'evil.example' }))).toBeNull();
    expect(providerFor(env({ ...bedrock, BEDROCK_MODEL_PREFIX: 'evil.' }))).toBeNull();
    expect(providerFor(env({ ANTHROPIC_API_KEY: '' }))).toBeNull();
  });

  it('names the provider in the read log', async () => {
    const h = harness();
    h.script(() => ok(PACK_OK));
    const fake = h.deps.provider;
    if (!fake) throw new Error('the harness always has a provider');
    h.deps.provider = { name: 'bedrock', read: (req) => fake.read(req) };
    await handleRequest(await post('/v1/read/pack', form({})), env(), h.deps);
    expect(h.logs.at(-1)).toMatchObject({ kind: 'pack', status: 200, provider: 'bedrock' });
  });
});
