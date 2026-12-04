import { describe, expect, it } from 'vitest';
import { GOOD_FORM, makeRealRequestCode } from '../../src/shared/test-helpers.js';
import {
  MAX_BODY_BYTES,
  defaultDeps,
  handleActivationRequest,
  makeReference,
  type HandlerDeps,
} from './handler.js';
import type { D1DatabaseLike, Env } from './types.js';

interface Row {
  sql: string;
  values: unknown[];
}

function mockDb(opts: { failInsert?: string; uniqueFirst?: boolean } = {}) {
  const rows: Row[] = [];
  let clashes = opts.uniqueFirst ? 1 : 0;
  const db: D1DatabaseLike = {
    prepare(sql) {
      let values: unknown[] = [];
      const stmt = {
        bind(...v: unknown[]) {
          values = v;
          return stmt;
        },
        run() {
          if (sql.startsWith('INSERT')) {
            if (opts.failInsert) return Promise.reject(new Error(opts.failInsert));
            if (clashes > 0) {
              clashes--;
              return Promise.reject(
                new Error('D1_ERROR: UNIQUE constraint failed: activation_requests.reference'),
              );
            }
          }
          rows.push({ sql, values });
          return Promise.resolve({});
        },
      };
      return stmt;
    },
  };
  return { db, rows };
}

function deps(extra: Partial<HandlerDeps> = {}) {
  const pending: Promise<unknown>[] = [];
  const d: HandlerDeps = {
    ...defaultDeps((p) => pending.push(p)),
    now: () => new Date(Date.UTC(2026, 11, 2, 9, 30)),
    random: () => new Uint8Array([0, 1, 2, 3]),
    ...extra,
  };
  return { d, settle: () => Promise.all(pending) };
}

const code = makeRealRequestCode('lic_demo');
const post = (body: unknown, headers: Record<string, string> = {}, raw?: string) =>
  new Request('https://dawatill.app/api/activation-request', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: raw ?? JSON.stringify(body),
  });

describe('POST /api/activation-request', () => {
  it('stores a valid request in D1 with the verified code details and returns a reference', async () => {
    const { db, rows } = mockDb();
    const { d } = deps();
    const res = await handleActivationRequest(post(GOOD_FORM(code)), { DB: db }, d);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; reference: string };
    expect(body.ok).toBe(true);
    expect(body.reference).toBe('DT-261202-ABCD');
    expect(rows).toHaveLength(1);
    const v = rows[0]?.values ?? [];
    expect(v[0]).toBe(body.reference);
    expect(v[2]).toBe(code);
    expect(v[3]).toBe('dev-test-1');
    expect(v[4]).toBe('lic_demo');
    expect(v[5]).toBe('Sunrise Pharmacy');
    expect(v[11]).toBeNull(); // no NDA number given
  });

  it('returns field errors for a bad form and stores nothing', async () => {
    const { db, rows } = mockDb();
    const res = await handleActivationRequest(
      post({ ...GOOD_FORM(code), email: 'nope' }),
      { DB: db },
      deps().d,
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { errors: Record<string, string> };
    expect(body.errors).toHaveProperty('email');
    expect(rows).toHaveLength(0);
  });

  it('rejects a code that has the right shape but a forged signature', async () => {
    const { db, rows } = mockDb();
    const body = code.slice('DAWA-REQ-'.length);
    const json = JSON.parse(Buffer.from(body, 'base64url').toString()) as {
      r: { nonce: string };
      s: string;
    };
    json.r.nonce = 'ffffffffffffffff';
    const forged = `DAWA-REQ-${Buffer.from(JSON.stringify(json)).toString('base64url')}`;
    const res = await handleActivationRequest(post(GOOD_FORM(forged)), { DB: db }, deps().d);
    expect(res.status).toBe(422);
    expect(rows).toHaveLength(0);
  });

  it('rejects an oversize payload, by header and by actual size', async () => {
    const { db } = mockDb();
    const big = 'x'.repeat(MAX_BODY_BYTES + 10);
    const a = await handleActivationRequest(
      post({}, { 'content-length': String(MAX_BODY_BYTES + 10) }, big),
      { DB: db },
      deps().d,
    );
    expect(a.status).toBe(413);
    const b = await handleActivationRequest(post({}, {}, big), { DB: db }, deps().d);
    expect(b.status).toBe(413);
  });

  it('rejects wrong methods, content types and broken JSON', async () => {
    const { db } = mockDb();
    const get = await handleActivationRequest(
      new Request('https://x.test/api/activation-request'),
      { DB: db },
      deps().d,
    );
    expect(get.status).toBe(405);
    const ct = await handleActivationRequest(
      post({}, { 'content-type': 'text/plain' }),
      { DB: db },
      deps().d,
    );
    expect(ct.status).toBe(415);
    const bad = await handleActivationRequest(post(null, {}, '{nope'), { DB: db }, deps().d);
    expect(bad.status).toBe(400);
    const arr = await handleActivationRequest(post(null, {}, '[1]'), { DB: db }, deps().d);
    expect(arr.status).toBe(400);
  });

  it('never lets any response be cached (errors, redirects and successes)', async () => {
    const { db } = mockDb();
    const responses = [
      await handleActivationRequest(
        new Request('https://x.test/api/activation-request'),
        { DB: db },
        deps().d,
      ),
      await handleActivationRequest(
        post({}, { 'content-type': 'text/plain' }),
        { DB: db },
        deps().d,
      ),
      await handleActivationRequest(post(null, {}, '{nope'), { DB: db }, deps().d),
      await handleActivationRequest(post({}), { DB: db }, deps().d),
      await handleActivationRequest(
        post({ ...GOOD_FORM(code), website: 'x' }),
        { DB: db },
        deps().d,
      ),
      await handleActivationRequest(
        post(GOOD_FORM(code), { accept: 'text/html' }),
        { DB: db },
        deps().d,
      ),
      await handleActivationRequest(post(GOOD_FORM(code)), { DB: db }, deps().d),
    ];
    for (const r of responses) expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('honeypot: looks successful but stores and e-mails nothing', async () => {
    const { db, rows } = mockDb();
    let notified = 0;
    const env: Env = {
      DB: db,
      NOTIFIER: {
        fetch: () => {
          notified++;
          return Promise.resolve({ ok: true, status: 200 });
        },
      },
    };
    const { d, settle } = deps();
    const res = await handleActivationRequest(
      post({ ...GOOD_FORM(code), website: 'http://spam' }),
      env,
      d,
    );
    expect(res.status).toBe(200);
    await settle();
    expect(rows).toHaveLength(0);
    expect(notified).toBe(0);
  });

  it('Turnstile is checked only when TURNSTILE_SECRET exists', async () => {
    const { db, rows } = mockDb();
    const calls: string[] = [];
    const fakeFetch = ((url: string, init: { body: URLSearchParams }) => {
      calls.push(`${url} ${init.body.get('response') ?? ''}`);
      return Promise.resolve(
        new Response(JSON.stringify({ success: init.body.get('response') === 'good' })),
      );
    }) as unknown as typeof fetch;
    const { d } = deps({ fetch: fakeFetch });

    // No secret: no check at all.
    expect((await handleActivationRequest(post(GOOD_FORM(code)), { DB: db }, d)).status).toBe(200);
    expect(calls).toHaveLength(0);

    const env: Env = { DB: db, TURNSTILE_SECRET: 's' };
    expect((await handleActivationRequest(post(GOOD_FORM(code)), env, d)).status).toBe(403);
    expect(
      (
        await handleActivationRequest(
          post({ ...GOOD_FORM(code), 'cf-turnstile-response': 'bad' }),
          env,
          d,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handleActivationRequest(
          post({ ...GOOD_FORM(code), 'cf-turnstile-response': 'good' }),
          env,
          d,
        )
      ).status,
    ).toBe(200);
    expect(rows.filter((r) => r.sql.startsWith('INSERT'))).toHaveLength(2);
  });

  it('retries a reference clash, then reports failure when D1 is down (and says so kindly)', async () => {
    const clash = mockDb({ uniqueFirst: true });
    expect(
      (await handleActivationRequest(post(GOOD_FORM(code)), { DB: clash.db }, deps().d)).status,
    ).toBe(200);
    const down = mockDb({ failInsert: 'D1 is down' });
    const res = await handleActivationRequest(post(GOOD_FORM(code)), { DB: down.db }, deps().d);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { message: string }).message).toMatch(/WhatsApp/);
    const none = await handleActivationRequest(post(GOOD_FORM(code)), {}, deps().d);
    expect(none.status).toBe(503);
  });

  it('e-mails the owner after storing, and records the outcome; a failing e-mail loses nothing', async () => {
    const ok = mockDb();
    const sent: { subject: string; text: string; replyTo: string }[] = [];
    const env: Env = {
      DB: ok.db,
      NOTIFIER: {
        fetch: (_u, init) => {
          sent.push(JSON.parse(init?.body ?? '{}'));
          return Promise.resolve({ ok: true, status: 200 });
        },
      },
    };
    const a = deps();
    expect((await handleActivationRequest(post(GOOD_FORM(code)), env, a.d)).status).toBe(200);
    await a.settle();
    expect(sent[0]?.subject).toContain('Sunrise Pharmacy');
    expect(sent[0]?.text).toContain(code);
    expect(sent[0]?.replyTo).toBe('jane@example.com');
    const update = ok.rows.find((r) => r.sql.startsWith('UPDATE'));
    expect(update?.values.slice(0, 2)).toEqual([1, null]);

    const bad = mockDb();
    const failing: Env = {
      DB: bad.db,
      NOTIFIER: { fetch: () => Promise.reject(new Error('worker down')) },
    };
    const b = deps();
    const res = await handleActivationRequest(post(GOOD_FORM(code)), failing, b.d);
    expect(res.status).toBe(200); // the person still gets their reference
    await b.settle();
    expect(bad.rows.some((r) => r.sql.startsWith('INSERT'))).toBe(true);
    expect(bad.rows.find((r) => r.sql.startsWith('UPDATE'))?.values.slice(0, 2)).toEqual([
      0,
      'worker down',
    ]);
  });

  it('a form posted without JavaScript is redirected to the thank-you page (or an HTML error)', async () => {
    const { db } = mockDb();
    const form = (fields: Record<string, unknown>) =>
      new Request('https://dawatill.app/api/activation-request', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(
          Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])),
        ).toString(),
      });
    const ok = await handleActivationRequest(
      form({ ...GOOD_FORM(code), consent: 'on' }),
      { DB: db },
      deps().d,
    );
    expect(ok.status).toBe(303);
    expect(ok.headers.get('location')).toBe(
      'https://dawatill.app/activate/received/?ref=DT-261202-ABCD',
    );
    const bad = await handleActivationRequest(
      form({ pharmacyName: '<b>x</b>' }),
      { DB: db },
      deps().d,
    );
    expect(bad.status).toBe(422);
    expect(bad.headers.get('content-type')).toContain('text/html');
  });
});

describe('makeReference', () => {
  it('is DT-YYMMDD-XXXX with no look-alike characters', () => {
    const r = makeReference(
      new Date(Date.UTC(2027, 0, 5)),
      () => new Uint8Array([200, 7, 99, 255]),
    );
    expect(r).toMatch(/^DT-270105-[A-HJ-NP-Z2-9]{4}$/);
  });
});

// ---- optional pharmacy logo ------------------------------------------------------------------

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);

function multipart(
  file: { bytes: Uint8Array; name: string; type: string } | null,
  extra: Record<string, unknown> = {},
) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ ...GOOD_FORM(code), ...extra })) fd.append(k, String(v));
  if (file) fd.append('logo', new File([file.bytes as BlobPart], file.name, { type: file.type }));
  return new Request('https://dawatill.app/api/activation-request', {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: fd,
  });
}

function mockBucket(fail = false) {
  const puts: { key: string; size: number; type?: string }[] = [];
  return {
    puts,
    bucket: {
      put: (key: string, value: Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) => {
        if (fail) return Promise.reject(new Error('r2 down'));
        puts.push({ key, size: value.byteLength, type: opts?.httpMetadata?.contentType });
        return Promise.resolve({});
      },
    },
  };
}

describe('logo upload', () => {
  it('stores PNG, JPEG and WebP in the private bucket under the request reference', async () => {
    for (const [bytes, type, name] of [
      [PNG, 'image/png', 'logo.png'],
      [JPEG, 'image/jpeg', 'logo.jpg'],
      [WEBP, 'image/webp', 'logo.webp'],
    ] as const) {
      const { db, rows } = mockDb();
      const r2 = mockBucket();
      const res = await handleActivationRequest(
        multipart({ bytes, name, type }),
        { DB: db, LOGOS: r2.bucket },
        deps().d,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { reference: string; logoSaved: boolean };
      expect(body.logoSaved).toBe(true);
      expect(r2.puts).toEqual([{ key: body.reference, size: bytes.length, type }]);
      const insert = rows.find((r) => r.sql.startsWith('INSERT'));
      expect(insert?.values.slice(15)).toEqual([type, bytes.length]);
      expect(rows.some((r) => r.sql.includes('logo_stored = 1'))).toBe(true);
    }
  });

  it('checks the real bytes, not the name or the declared type', async () => {
    const { db, rows } = mockDb();
    const r2 = mockBucket();
    const env: Env = { DB: db, LOGOS: r2.bucket };
    const text = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    for (const f of [
      { bytes: text, name: 'logo.png', type: 'image/png' }, // a renamed SVG
      { bytes: text, name: 'logo.svg', type: 'image/svg+xml' },
      { bytes: new TextEncoder().encode('MZ-not-an-image'), name: 'logo.webp', type: 'image/webp' },
    ]) {
      const res = await handleActivationRequest(multipart(f), env, deps().d);
      expect(res.status).toBe(422);
      expect(((await res.json()) as { errors: { logo: string } }).errors.logo).toMatch(
        /PNG, JPEG or WebP/,
      );
    }
    expect(rows).toHaveLength(0);
    expect(r2.puts).toHaveLength(0);
  });

  it('refuses a logo over 2 MB (by size check, and by body limit when far bigger)', async () => {
    const { db, rows } = mockDb();
    const env: Env = { DB: db, LOGOS: mockBucket().bucket };
    const just = new Uint8Array(2 * 1024 * 1024 + 1);
    just.set(PNG);
    const a = await handleActivationRequest(
      multipart({ bytes: just, name: 'a.png', type: 'image/png' }),
      env,
      deps().d,
    );
    expect(a.status).toBe(422);
    const huge = new Uint8Array(3 * 1024 * 1024);
    huge.set(PNG);
    const b = await handleActivationRequest(
      multipart({ bytes: huge, name: 'a.png', type: 'image/png' }),
      env,
      deps().d,
    );
    expect(b.status).toBe(413);
    expect(rows).toHaveLength(0);
  });

  it('a request with no logo still works (no file, or an empty file input)', async () => {
    const { db } = mockDb();
    const res = await handleActivationRequest(multipart(null), { DB: db }, deps().d);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { logoSaved?: boolean }).logoSaved).toBeUndefined();
    const empty = await handleActivationRequest(
      multipart({ bytes: new Uint8Array(0), name: '', type: 'application/octet-stream' }),
      { DB: db },
      deps().d,
    );
    expect(empty.status).toBe(200);
  });

  it('keeps the request when the bucket is missing or failing, and says so', async () => {
    for (const env of [
      { DB: mockDb().db },
      { DB: mockDb().db, LOGOS: mockBucket(true).bucket },
    ] as Env[]) {
      const res = await handleActivationRequest(
        multipart({ bytes: PNG, name: 'l.png', type: 'image/png' }),
        env,
        deps().d,
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { logoSaved: boolean }).logoSaved).toBe(false);
    }
  });

  it('attaches a small logo to the e-mail, and for a big one only names the reference', async () => {
    const sent: {
      text: string;
      attachment?: { filename: string; type: string; content: string };
    }[] = [];
    const notifier = {
      fetch: (_u: string, init?: { body?: string }) => {
        sent.push(JSON.parse(init?.body ?? '{}'));
        return Promise.resolve({ ok: true, status: 200 });
      },
    };
    const a = deps();
    const small = await handleActivationRequest(
      multipart({ bytes: PNG, name: 'l.png', type: 'image/png' }),
      { DB: mockDb().db, LOGOS: mockBucket().bucket, NOTIFIER: notifier },
      a.d,
    );
    const ref = ((await small.json()) as { reference: string }).reference;
    await a.settle();
    expect(sent[0]?.attachment?.filename).toBe(`logo-${ref}.png`);
    expect(Buffer.from(sent[0]?.attachment?.content ?? '', 'base64')).toEqual(Buffer.from(PNG));
    expect(sent[0]?.text).toContain('attached');

    const big = new Uint8Array(1024 * 1024 + 10);
    big.set(PNG);
    const b = deps();
    const res = await handleActivationRequest(
      multipart({ bytes: big, name: 'big.png', type: 'image/png' }),
      { DB: mockDb().db, LOGOS: mockBucket().bucket, NOTIFIER: notifier },
      b.d,
    );
    const ref2 = ((await res.json()) as { reference: string }).reference;
    await b.settle();
    expect(sent[1]?.attachment).toBeUndefined();
    expect(sent[1]?.text).toContain(`object key ${ref2}`);
  });
});
