import {
  CLOUD_MATCH_PATH,
  CLOUD_READER_DEFAULT_URL,
  CLOUD_READER_STAGING_URL,
  matchBinding,
  requestBinding,
} from '@dawa/cloud-reading';
import { generateDeviceKeyPair, verifyDeviceProof } from '@dawa/licensing';
import { describe, expect, it, vi } from 'vitest';
import {
  cloudReaderBaseUrl,
  matchInvoiceInCloud,
  readInvoiceInCloud,
  readPackInCloud,
  readPrescriptionInCloud,
  refreshCloudMaxAvailable,
  type CloudIdentity,
} from './cloud-client.js';
import {
  cloudMaxWanted,
  getCloudMaxAvailable,
  getDeviceCloudMax,
  getDeviceCloudProvider,
  setDeviceCloudMax,
  setDeviceCloudProvider,
} from './mode.js';
import { CloudReadError } from './policy.js';

const device = generateDeviceKeyPair();
const identity: CloudIdentity = {
  licenceJson: '{"licenceId":"lic_ABCDEF123456"}',
  licenceId: 'lic_ABCDEF123456',
  deviceId: 'dev-1',
  deviceSecretKeyHex: device.secretKeyHex,
};
const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], { type: 'image/jpeg' });
const resize = vi.fn((b: Blob) => Promise.resolve(b));
const base = { baseUrl: 'https://reader.test', resize };

const packOk = {
  kind: 'pack',
  batch: { value: 'AB1', confidence: 0.95, uncertain: false },
  expiry: { value: '2028-03', confidence: 0.95, uncertain: false },
  mfg: { value: null, confidence: 0, uncertain: false },
  notes: [],
  meta: { model: 'm', latencyMs: 1, images: 1, promptVersion: 'v', allowance: { entitled: true } },
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('cloud client (ADR-022)', () => {
  it('posts the licence, the resized photos and a device proof; no cookies', async () => {
    const f = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(json(200, packOk)),
    );
    const now = Date.UTC(2026, 11, 4, 9);
    const r = await readPackInCloud([blob, blob], identity, {
      ...base,
      fetch: f as typeof fetch,
      now: () => now,
    });
    expect(r.kind).toBe('pack');
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://reader.test/v1/read/pack');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('omit');
    const form = init.body as FormData;
    expect(form.get('licence')).toBe(identity.licenceJson);
    expect(form.getAll('image')).toHaveLength(2);
    expect(resize).toHaveBeenCalledWith(blob, 1280);
    const proof = (init.headers as Record<string, string>)['x-dawa-device'] as string;
    // The Worker verifies this against the device key the vendor signed into the licence.
    const bind = await requestBinding('pack', [
      new Uint8Array(await blob.arrayBuffer()),
      new Uint8Array(await blob.arrayBuffer()),
    ]);
    expect(
      verifyDeviceProof(
        proof,
        {
          licenceId: identity.licenceId,
          devices: [
            {
              deviceId: 'dev-1',
              pubKey: device.publicKeyHex,
              fingerprintHash: 'a'.repeat(64),
              activatedAt: '2026-12-01T00:00:00Z',
            },
          ],
        },
        'cloud-read',
        now,
        bind,
      ),
    ).toMatchObject({ ok: true, deviceId: 'dev-1' });
    // The secret key is used to sign only: it is never in the request.
    expect(JSON.stringify([...form.entries()].map(([k]) => k))).not.toContain(device.secretKeyHex);
    expect(proof).not.toContain(device.secretKeyHex);
  });

  it('invoices are resized to 1600 px and carry the session id', async () => {
    const f = vi.fn(() =>
      Promise.resolve(
        json(200, {
          kind: 'invoice',
          header: {},
          lines: [],
          notes: [],
          failedPages: [],
          totalMatches: null,
          meta: {},
        }),
      ),
    );
    await readInvoiceInCloud([blob], 'rd-abc123456789', identity, {
      ...base,
      fetch: f as unknown as typeof fetch,
    });
    expect(resize).toHaveBeenLastCalledWith(blob, 1600);
    const form = (f.mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData;
    expect(form.get('session')).toBe('rd-abc123456789');
    // No pick on this computer: the server's own setting decides.
    expect(form.get('provider')).toBeNull();
  });

  it("sends this computer's cloud reader pick, or the one the caller names", async () => {
    const f = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(json(200, packOk)),
    );
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      setDeviceCloudProvider('deepseek');
      await readPackInCloud([blob], identity, { ...base, fetch: f as typeof fetch });
      await readPackInCloud([blob], identity, {
        ...base,
        fetch: f as typeof fetch,
        provider: 'gemini',
      });
      await readPackInCloud([blob], identity, {
        ...base,
        fetch: f as typeof fetch,
        provider: null,
      });
      const sent = f.mock.calls.map((c) =>
        ((c[1] as RequestInit).body as FormData).get('provider'),
      );
      expect(sent).toEqual(['deepseek', 'gemini', null]);
      setDeviceCloudProvider(null);
      expect(getDeviceCloudProvider()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('asks for cloud reading Max on invoices only when asked, and never on packs', async () => {
    const f = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(
        json(200, {
          kind: 'invoice',
          header: {},
          lines: [],
          notes: [],
          failedPages: [],
          totalMatches: null,
          meta: {},
        }),
      ),
    );
    await readInvoiceInCloud([blob], 'rd-abc123456789', identity, {
      ...base,
      fetch: f as typeof fetch,
      max: true,
      reviewer: 'other',
    });
    await readInvoiceInCloud([blob], 'rd-abc123456789', identity, {
      ...base,
      fetch: f as typeof fetch,
    });
    const forms = f.mock.calls.map((c) => (c[1] as RequestInit).body as FormData);
    expect(forms.map((x) => [x.get('mode'), x.get('reviewer')])).toEqual([
      ['max', 'other'],
      [null, null],
    ]);
    const p = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(json(200, packOk)),
    );
    await readPackInCloud([blob], identity, { ...base, fetch: p as typeof fetch, max: true });
    expect(((p.mock.calls[0]?.[1] as RequestInit).body as FormData).get('mode')).toBeNull();
  });

  it('keeps the Max choice per computer, off by default', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      expect(getDeviceCloudMax()).toBe(false);
      setDeviceCloudMax(true);
      expect(getDeviceCloudMax()).toBe(true);
      setDeviceCloudMax(false);
      expect(store.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers Max only where the reader has it on, and reads normally when the reader refuses it', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      setDeviceCloudMax(true);
      // Ticked, but the reader has not said it offers Max: not used, not shown.
      expect(getCloudMaxAvailable()).toBe(false);
      expect(cloudMaxWanted()).toBe(false);

      // /health says Max is on; an unreachable reader keeps the last answer.
      const health = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
        Promise.resolve(
          json(200, { ok: true, service: 's', promptVersion: 'v', maxReading: true }),
        ),
      );
      expect(await refreshCloudMaxAvailable({ ...base, fetch: health as typeof fetch })).toBe(true);
      expect(String(health.mock.calls[0]?.[0])).toBe('https://reader.test/health');
      expect(cloudMaxWanted()).toBe(true);
      const down = vi.fn(() => Promise.reject(new TypeError('offline')));
      expect(await refreshCloudMaxAvailable({ ...base, fetch: down as typeof fetch })).toBe(true);

      // The reader refuses Max (turned off since): read again at once with normal cloud reading.
      const invoiceOk = {
        kind: 'invoice',
        header: {},
        lines: [],
        notes: [],
        failedPages: [],
        totalMatches: null,
        meta: { allowance: { entitled: true }, maxAvailable: false },
      };
      const f = vi.fn((_u: RequestInfo | URL, i?: RequestInit) =>
        Promise.resolve(
          (i?.body as FormData).get('mode') === 'max'
            ? json(400, { error: { code: 'max_off', message: 'Cloud reading Max is turned off.' } })
            : json(200, invoiceOk),
        ),
      );
      const resp = await readInvoiceInCloud([blob], 'rd-abc123456789', identity, {
        ...base,
        fetch: f as typeof fetch,
        max: true,
      });
      expect(resp.kind).toBe('invoice');
      expect(f.mock.calls.map((c) => ((c[1] as RequestInit).body as FormData).get('mode'))).toEqual(
        ['max', null],
      );
      expect(getCloudMaxAvailable()).toBe(false);
      expect(cloudMaxWanted()).toBe(false);

      // A read from a reader with Max on shows the option again.
      const on = vi.fn(() =>
        Promise.resolve(
          json(200, { ...invoiceOk, meta: { ...invoiceOk.meta, maxAvailable: true } }),
        ),
      );
      await readInvoiceInCloud([blob], 'rd-abc123456789', identity, {
        ...base,
        fetch: on as typeof fetch,
      });
      expect(cloudMaxWanted()).toBe(true);

      // Any other refusal of a Max read is not retried.
      const busy = vi.fn(() =>
        Promise.resolve(json(429, { error: { code: 'rate_limited', message: 'slow down' } })),
      );
      await expect(
        readInvoiceInCloud([blob], 'rd-abc123456789', identity, {
          ...base,
          fetch: busy as typeof fetch,
          max: true,
        }),
      ).rejects.toMatchObject({ code: 'rate_limited' });
      expect(busy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends the product match as signed JSON with no photo, and reads the picks', async () => {
    const f = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(
        json(200, {
          kind: 'match',
          picks: [{ line: 1, pick: 'p1', reason: 'same' }],
          meta: { model: 'm', provider: 'gemini', latencyMs: 1, promptVersion: 'match1' },
        }),
      ),
    );
    const now = Date.UTC(2026, 11, 18, 10);
    const lines = [
      {
        line: 1,
        description: 'AMOXIL 500MG',
        packText: '10x10',
        candidates: [{ id: 'p1', name: 'Amoxicillin', strength: '500 mg' }],
      },
    ];
    const out = await matchInvoiceInCloud(lines, 'rd-abc123456789', identity, {
      ...base,
      now: () => now,
      provider: null,
      fetch: f as typeof fetch,
    });
    expect(out.picks[0]?.pick).toBe('p1');
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://reader.test${CLOUD_MATCH_PATH}`);
    const bytes = init.body as Uint8Array;
    const sent = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    expect(sent).toEqual({ licence: identity.licenceJson, session: 'rd-abc123456789', lines });
    const proof = (init.headers as Record<string, string>)['x-dawa-device'] as string;
    expect(
      verifyDeviceProof(
        proof,
        {
          licenceId: identity.licenceId,
          devices: [
            {
              deviceId: 'dev-1',
              pubKey: device.publicKeyHex,
              fingerprintHash: 'a'.repeat(64),
              activatedAt: '2026-12-01T00:00:00Z',
            },
          ],
        },
        'cloud-read',
        now,
        await matchBinding(bytes),
      ),
    ).toMatchObject({ ok: true });

    const refused = vi.fn(() =>
      Promise.resolve(json(429, { error: { code: 'rate_limited', message: 'already ran' } })),
    );
    await expect(
      matchInvoiceInCloud(lines, 'rd-abc123456789', identity, {
        ...base,
        fetch: refused as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('turns an allowance answer into a typed error with the allowance', async () => {
    const f = vi.fn(() =>
      Promise.resolve(
        json(402, {
          error: { code: 'allowance_exhausted', message: 'used up' },
          allowance: { entitled: false, used: 20, limit: 20, resetsOn: '2027-01-01' },
        }),
      ),
    );
    const err = await readPackInCloud([blob], identity, {
      ...base,
      fetch: f as unknown as typeof fetch,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudReadError);
    expect(err).toMatchObject({ code: 'allowance_exhausted', allowance: { used: 20, limit: 20 } });
  });

  it('maps network failure, an unreadable answer and a wrong shape', async () => {
    const down = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(
      await readPackInCloud([blob], identity, {
        ...base,
        fetch: down as unknown as typeof fetch,
      }).catch((e: unknown) => e),
    ).toMatchObject({ code: 'network' });
    const html = vi.fn(() => Promise.resolve(new Response('<html>', { status: 200 })));
    expect(
      await readPackInCloud([blob], identity, {
        ...base,
        fetch: html as unknown as typeof fetch,
      }).catch((e: unknown) => e),
    ).toMatchObject({ code: 'bad_response' });
    const wrong = vi.fn(() => Promise.resolve(json(200, { kind: 'invoice' })));
    expect(
      await readPackInCloud([blob], identity, {
        ...base,
        fetch: wrong as unknown as typeof fetch,
      }).catch((e: unknown) => e),
    ).toMatchObject({ code: 'bad_response' });
    const odd = vi.fn(() =>
      Promise.resolve(json(500, { error: { code: 'something_new', message: 'x' } })),
    );
    expect(
      await readPackInCloud([blob], identity, {
        ...base,
        fetch: odd as unknown as typeof fetch,
      }).catch((e: unknown) => e),
    ).toMatchObject({ code: 'server' });
  });

  it('gives up after 15 s for a pack and 45 s for an invoice', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The photo is read before the request starts (real I/O): wait for the call, not the clock.
    const started = async (hang: { mock: { calls: unknown[] } }, n: number) => {
      while (hang.mock.calls.length < n) await new Promise((r) => setImmediate(r));
    };
    try {
      const hang = vi.fn(
        (_u: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () =>
              rej(new DOMException('aborted', 'AbortError')),
            );
          }),
      );
      const pack = readPackInCloud([blob], identity, {
        ...base,
        fetch: hang as unknown as typeof fetch,
      }).catch((e: unknown) => e);
      await started(hang, 1);
      await vi.advanceTimersByTimeAsync(14_999);
      let settled = false;
      void pack.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(await pack).toMatchObject({ code: 'timeout' });

      const inv = readInvoiceInCloud([blob], 'rd-abc123456789', identity, {
        ...base,
        fetch: hang as unknown as typeof fetch,
      }).catch((e: unknown) => e);
      await started(hang, 2);
      await vi.advanceTimersByTimeAsync(44_999);
      let invSettled = false;
      void inv.then(() => (invSettled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(invSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(await inv).toMatchObject({ code: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cloud client: prescriptions (ADR-024)', () => {
  const field = { value: null, confidence: 0, uncertain: false };
  const granted = { patientId: 'pat-1', consentGranted: () => Promise.resolve(true) };
  const rxOk = {
    kind: 'prescription',
    prescriber: { name: field, qualification: field, address: field },
    date: field,
    patient: { name: field, age: field, address: field },
    items: [],
    signature: 'unclear',
    notes: [],
    meta: {
      model: 'm',
      latencyMs: 1,
      images: 2,
      promptVersion: 'rx',
      allowance: { entitled: true },
    },
  };

  it('posts up to three photos to the prescription address at 1600 px, with one session id', async () => {
    const f = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) => Promise.resolve(json(200, rxOk)));
    resize.mockClear();
    const r = await readPrescriptionInCloud([blob, blob], 'rd-abc12345', identity, granted, {
      ...base,
      fetch: f as typeof fetch,
    });
    expect(r.kind).toBe('prescription');
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://reader.test/v1/read/prescription');
    expect(init.credentials).toBe('omit');
    const form = init.body as FormData;
    expect(form.get('session')).toBe('rd-abc12345');
    expect(form.getAll('image')).toHaveLength(2);
    expect(resize).toHaveBeenCalledWith(blob, 1600);
    expect(JSON.stringify([...form.keys()])).not.toMatch(/patient|name|drug/i);
  });

  it('maps the Worker refusals to the same codes the other reads use', async () => {
    const f = (status: number, code: string) =>
      vi.fn(() => Promise.resolve(json(status, { error: { code, message: 'x' } })));
    await expect(
      readPrescriptionInCloud([blob], 'rd-abc12345', identity, granted, {
        ...base,
        fetch: f(402, 'not_entitled') as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'not_entitled' });
    await expect(
      readPrescriptionInCloud([blob], 'rd-abc12345', identity, granted, {
        ...base,
        fetch: f(502, 'provider_error') as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(CloudReadError);
  });

  it('makes no network call at all when the consent is not on file', async () => {
    const f = vi.fn(() => Promise.resolve(json(200, rxOk)));
    await expect(
      readPrescriptionInCloud(
        [blob],
        'rd-abc12345',
        identity,
        { patientId: 'pat-1', consentGranted: () => Promise.resolve(false) },
        { ...base, fetch: f as typeof fetch },
      ),
    ).rejects.toMatchObject({ code: 'consent_required' });
    expect(f).not.toHaveBeenCalled();
  });

  it('drops the answer when consent is withdrawn while the read is running', async () => {
    const answers = [true, false];
    const asked: string[] = [];
    const f = vi.fn(() => Promise.resolve(json(200, rxOk)));
    await expect(
      readPrescriptionInCloud(
        [blob],
        'rd-abc12345',
        identity,
        {
          patientId: 'pat-9',
          consentGranted: (id) => {
            asked.push(id);
            return Promise.resolve(answers.shift() ?? false);
          },
        },
        { ...base, fetch: f as typeof fetch },
      ),
    ).rejects.toMatchObject({ code: 'consent_withdrawn' });
    expect(f).toHaveBeenCalledTimes(1);
    expect(asked).toEqual(['pat-9', 'pat-9']);
  });

  it('picks the staging reader in test builds and honours an explicit configured URL', async () => {
    const expectedDefault = __DAWA_TEST_MODE__
      ? CLOUD_READER_STAGING_URL
      : CLOUD_READER_DEFAULT_URL;
    expect(cloudReaderBaseUrl()).toBe(expectedDefault);
    expect(cloudReaderBaseUrl({ testMode: true })).toBe(CLOUD_READER_STAGING_URL);
    expect(cloudReaderBaseUrl({ testMode: false })).toBe(CLOUD_READER_DEFAULT_URL);
    expect(
      cloudReaderBaseUrl({ testMode: true, configuredUrl: 'https://reader-override.test///' }),
    ).toBe('https://reader-override.test');

    // Without baseUrl override, readInvoiceInCloud uses apps/web's resolved build URL.
    const f = vi.fn(() =>
      Promise.resolve(
        json(200, {
          kind: 'invoice',
          header: {},
          lines: [],
          notes: [],
          failedPages: [],
          totalMatches: null,
          meta: {},
        }),
      ),
    );
    await readInvoiceInCloud([blob], 'rd-envcheck01', identity, {
      resize,
      fetch: f as unknown as typeof fetch,
    });
    const [calledUrl] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toBe(`${expectedDefault}/v1/read/invoice`);
  });
});
