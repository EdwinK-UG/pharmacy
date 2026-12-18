import {
  CLOUD_MATCH_PATH,
  DEVICE_PROOF_PURPOSE,
  matchBinding,
  type CloudErrorBody,
  type CloudHealth,
  type CloudInvoiceResponse,
  type CloudMatchResponse,
} from '@dawa/cloud-reading';
import { createDeviceProof } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import type { Env } from './env.js';
import { handleRequest } from './index.js';
import { MATCH_PROMPT_VERSION, REVIEW_PROMPT_VERSION } from './max.js';
import {
  device,
  form,
  harness,
  NOW,
  ok,
  post,
  signed,
  vendor,
  type Harness,
} from './test-helpers.js';

const env = (over: Partial<Env> = {}): Env => ({
  LICENCE_PUBLIC_KEYS: vendor.publicKeyHex,
  MAX_READING: 'on',
  ...over,
});

const line = (over: Record<string, unknown> = {}) => ({
  description: 'AMOXICILLIN 500MG CAPS',
  pack: '10x10',
  qty: 5,
  free_qty: null,
  batch: 'AMX2409',
  expiry: '2028-09',
  unit_price: 12000,
  amount: 60000,
  ...over,
});
const page = (lines: Record<string, unknown>[]) => ({
  supplier: 'S1 Pharma Ltd',
  invoice_number: 'INV-1',
  invoice_date: '2026-11-30',
  total: null,
  lines,
});
const SESSION = 'sess-abcdef123';

/** First call per page reads; the calls whose prompt carries the first read are the check. */
function scriptMax(
  h: Harness,
  reviewed: Record<string, unknown> | 'bad' = page([line({ qty: 50, amount: 600000 })]),
) {
  h.script((req) => {
    if (req.prompt.includes('First reading:')) {
      return reviewed === 'bad'
        ? ok({ nothing: true })
        : ok({ page: reviewed, changes: [{ line: 1, field: 'qty', reason: 'photo says 50' }] });
    }
    return ok(page([line()]));
  });
}

const maxRead = async (h: Harness, e: Env, over: Parameters<typeof form>[0] = {}) =>
  handleRequest(
    await post('/v1/read/invoice', form({ session: SESSION, mode: 'max', ...over })),
    e,
    h.deps,
  );

describe('cloud reading Max: read and check', () => {
  it('is refused before anything is counted while MAX_READING is off', async () => {
    const h = harness();
    const res = await maxRead(h, env({ MAX_READING: undefined }));
    expect(res.status).toBe(400);
    const err = (await res.json()) as CloudErrorBody;
    // Its own code, so the app reads again with normal cloud reading.
    expect(err.error.code).toBe('max_off');
    expect(err.error.message).toContain('Max is turned off');
    expect(h.calls).toHaveLength(0);
  });

  it('tells the app whether Max is on, on /health and on every invoice read', async () => {
    const health = async (e: Env) =>
      (await (
        await handleRequest(new Request('https://reader.test/health'), e, harness().deps)
      ).json()) as CloudHealth;
    expect((await health(env())).maxReading).toBe(true);
    expect((await health(env({ MAX_READING: undefined }))).maxReading).toBe(false);

    const h = harness();
    const normal = await handleRequest(
      await post('/v1/read/invoice', form({ session: SESSION })),
      env({ MAX_READING: undefined }),
      h.deps,
    );
    expect(((await normal.json()) as CloudInvoiceResponse).meta.maxAvailable).toBe(false);
  });

  it('reads, then checks with the photo and the first read, and marks what changed', async () => {
    const h = harness();
    scriptMax(h);
    const res = await maxRead(h, env());
    expect(res.status).toBe(200);
    const body = (await res.json()) as CloudInvoiceResponse;
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.imageBase64).toBeTruthy();
    expect(h.calls[1]?.prompt).toContain('AMOXICILLIN 500MG CAPS');
    expect(body.meta.mode).toBe('max');
    expect(body.meta.promptVersion).toContain(`+${REVIEW_PROMPT_VERSION}`);
    expect(body.lines[0]?.qty).toBe(50);
    expect(body.lines[0]?.uncertain).toContain('qty');
    expect(body.lines[0]?.reviewNotes?.[0]).toContain('photo says 50');
    const entry = h.logs.at(-1) as Record<string, unknown>;
    expect(entry).toMatchObject({
      mode: 'max',
      reviewer: 'gemini',
      review: { changed: 2, failed: 0 },
    });
    expect(JSON.stringify(h.logs)).not.toContain('AMOXICILLIN');
  });

  it('counts as three pages against the daily limit', async () => {
    const h = harness();
    scriptMax(h);
    await maxRead(h, env());
    const day = [...(await Promise.all([h.usage.get(`day:lic_PILOTONE0001:20261204`)]))][0];
    expect(day).toBe(3);
  });

  it('keeps the first read and says so when the check gives nothing usable', async () => {
    const h = harness();
    scriptMax(h, 'bad');
    const body = (await (await maxRead(h, env())).json()) as CloudInvoiceResponse;
    expect(body.lines[0]?.qty).toBe(5);
    expect(body.notes.join(' ')).toContain('The check could not run on page 1');
  });

  it('the other reader checks when the app may ask, and the same one when its key is missing', async () => {
    const h = harness();
    scriptMax(h);
    await maxRead(h, env({ PROVIDER_CHOICE: 'on' }), { reviewer: 'other' });
    // Without PROVIDER_CHOICE the app's ask is ignored (MAX_REVIEWER decides).
    expect(h.providersCalled).toEqual(['gemini', 'deepseek']);

    const h2 = harness();
    scriptMax(h2);
    delete h2.deps.providers.deepseek;
    await maxRead(h2, env({ MAX_REVIEWER: 'other' }));
    expect(h2.providersCalled).toEqual(['gemini', 'gemini']);
  });
});

async function matchRequest(
  body: Record<string, unknown>,
  proof?: string | null,
): Promise<Request> {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const given =
    proof === undefined
      ? await createDeviceProof({
          deviceId: 'dev-1',
          secretKeyHex: device.secretKeyHex,
          licenceId: 'lic_PILOTONE0001',
          purpose: DEVICE_PROOF_PURPOSE,
          nowMs: NOW,
          bind: await matchBinding(bytes),
        })
      : proof;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (given) headers['x-dawa-device'] = given;
  return new Request(`https://reader.test${CLOUD_MATCH_PATH}`, {
    method: 'POST',
    body: bytes,
    headers,
  });
}

const MATCH_BODY = {
  licence: signed({ features: ['pos', 'cloud-reading'] }),
  session: SESSION,
  lines: [
    {
      line: 1,
      description: 'AMOXIL 500MG CAPS',
      packText: '10x10',
      candidates: [
        { id: 'p1', name: 'Amoxicillin', strength: '500 mg', form: 'capsule' },
        { id: 'p2', name: 'Amoxicillin', strength: '250 mg', form: 'capsule' },
      ],
    },
  ],
};

describe('cloud reading Max: product match', () => {
  it('needs a Max read in the same session first', async () => {
    const h = harness();
    const res = await handleRequest(await matchRequest(MATCH_BODY), env(), h.deps);
    expect(res.status).toBe(429);
    expect(h.calls).toHaveLength(0);
  });

  it('picks from the candidates only, text only, once per Max page', async () => {
    const h = harness();
    scriptMax(h);
    await maxRead(h, env());
    h.script(() => ok({ picks: [{ line: 1, pick: 'p1', reason: 'same strength and form' }] }));
    const res = await handleRequest(await matchRequest(MATCH_BODY), env(), h.deps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as CloudMatchResponse;
    expect(body.picks).toEqual([{ line: 1, pick: 'p1', reason: 'same strength and form' }]);
    expect(body.meta.promptVersion).toBe(MATCH_PROMPT_VERSION);
    const call = h.calls.at(-1);
    expect(call?.imageBase64).toBeUndefined();
    expect(call?.prompt).toContain('"p2"');
    const entry = h.logs.at(-1) as Record<string, unknown>;
    expect(entry).toMatchObject({ kind: 'match', status: 200, lines: 1, picked: 1 });
    expect(JSON.stringify(h.logs)).not.toContain('Amoxicillin');

    const again = await handleRequest(await matchRequest(MATCH_BODY), env(), h.deps);
    expect(again.status).toBe(429);
  });

  it('refuses a request whose signature is for other lines, or has none', async () => {
    const h = harness();
    scriptMax(h);
    await maxRead(h, env());
    const other = await matchRequest({ ...MATCH_BODY, session: 'sess-zzzzzzzz9' });
    const proof = other.headers.get('x-dawa-device');
    expect((await handleRequest(await matchRequest(MATCH_BODY, proof), env(), h.deps)).status).toBe(
      401,
    );
    expect((await handleRequest(await matchRequest(MATCH_BODY, null), env(), h.deps)).status).toBe(
      401,
    );
  });

  it('gives the match back when the model never answered', async () => {
    const h = harness();
    scriptMax(h);
    await maxRead(h, env());
    h.script(() => ({ ok: false, kind: 'timeout', message: 'timed out', latencyMs: 5 }));
    expect((await handleRequest(await matchRequest(MATCH_BODY), env(), h.deps)).status).toBe(502);
    h.script(() => ok({ picks: [{ line: 1, pick: null, reason: 'none fits' }] }));
    const res = await handleRequest(await matchRequest(MATCH_BODY), env(), h.deps);
    expect(res.status).toBe(200);
    expect(((await res.json()) as CloudMatchResponse).picks[0]?.pick).toBeNull();
  });

  it('is off with MAX_READING off', async () => {
    const h = harness();
    const res = await handleRequest(
      await matchRequest(MATCH_BODY),
      env({ MAX_READING: undefined }),
      h.deps,
    );
    expect(res.status).toBe(400);
  });
});
