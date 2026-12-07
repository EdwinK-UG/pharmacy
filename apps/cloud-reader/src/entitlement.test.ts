import type { CloudErrorBody } from '@dawa/cloud-reading';
import { keyIdOf, signLicence, TEST_PUBLIC_KEY_HEX, type LicenceBody } from '@dawa/licensing';
import { testSecretKeyHex } from '@dawa/licensing/test-issuer';
import { describe, expect, it } from 'vitest';
import { readSettings, type Env } from './env.js';
import { handleRequest } from './index.js';
import {
  JPEG,
  NOW,
  device,
  form,
  harness,
  licenceBody,
  ok,
  post,
  proofFor,
  signed,
  vendor,
} from './test-helpers.js';

const env = (over: Partial<Env> = {}): Env => ({
  LICENCE_PUBLIC_KEYS: `${vendor.publicKeyHex},${TEST_PUBLIC_KEY_HEX}`,
  ANTHROPIC_API_KEY: 'sk-ant-test-not-real-0000000000',
  ...over,
});
const PACK = { batch: 'AB12345', expiry: '2028-03', mfg: null };

/** What anyone can do: sign a licence with the PUBLIC test key, with any id and any features. */
function testSigned(over: Partial<LicenceBody> = {}): string {
  const body = licenceBody({
    kid: keyIdOf(TEST_PUBLIC_KEY_HEX),
    features: ['pos', 'cloud-reading'],
    ...over,
  });
  return JSON.stringify(signLicence(body, testSecretKeyHex()));
}

describe('the built-in test key on a staging Worker (C5)', () => {
  it('is trusted with only the real vendor key configured, and only where test licences are allowed', () => {
    const staging = readSettings({
      LICENCE_PUBLIC_KEYS: vendor.publicKeyHex,
      ALLOW_TEST_LICENCE: 'true',
    });
    expect(staging.licenceKeys).toEqual([vendor.publicKeyHex, TEST_PUBLIC_KEY_HEX]);
    const production = readSettings({
      LICENCE_PUBLIC_KEYS: vendor.publicKeyHex,
      ALLOW_TEST_LICENCE: 'false',
    });
    expect(production.licenceKeys).toEqual([vendor.publicKeyHex]);
    // No vendor key at all: still nothing (the Worker refuses every licence until one is set).
    expect(readSettings({ ALLOW_TEST_LICENCE: 'true' }).licenceKeys).toEqual([]);
  });

  it('the one test licence is accepted on staging with only the real key configured', async () => {
    const h = harness();
    h.script(() => ok(PACK));
    const lic = testSigned({ licenceId: 'lic_TESTBUILD0001' });
    const res = await handleRequest(
      await post('/v1/read/pack', form({ licence: lic }), await proofFor('lic_TESTBUILD0001')),
      { ...env({ ALLOW_TEST_LICENCE: 'true' }), LICENCE_PUBLIC_KEYS: vendor.publicKeyHex },
      h.deps,
    );
    expect(res.status).toBe(200);
  });
});

describe('the test key cannot mint paid or fresh licences (review MUST 1)', () => {
  it('a test-key licence with a random id and cloud-reading is refused', async () => {
    const h = harness();
    h.script(() => ok(PACK));
    const lic = testSigned({ licenceId: 'lic_MINTEDRANDOM1' });
    const res = await handleRequest(
      await post('/v1/read/pack', form({ licence: lic }), await proofFor('lic_MINTEDRANDOM1')),
      env({ ALLOW_TEST_LICENCE: 'true' }),
      h.deps,
    );
    expect(res.status).toBe(401);
    expect(h.calls).toHaveLength(0);
  });

  it('the one test licence takes the TRIAL path under the global cap even with cloud-reading', async () => {
    const h = harness();
    h.script(() => ok(PACK));
    const lic = testSigned({ licenceId: 'lic_TESTBUILD0001' });
    const e = env({
      ALLOW_TEST_LICENCE: 'true',
      TRIAL_PACKS_PER_MONTH: '2',
      TRIAL_GLOBAL_DAILY_CAP: '5',
    });
    const go = async () =>
      handleRequest(
        await post('/v1/read/pack', form({ licence: lic }), await proofFor('lic_TESTBUILD0001')),
        e,
        h.deps,
      );
    const first = await go();
    expect(first.status).toBe(200);
    const body = (await first.json()) as {
      meta: { allowance: { entitled: boolean; limit: number } };
    };
    expect(body.meta.allowance).toMatchObject({ entitled: false, limit: 2 });
    expect((await go()).status).toBe(200);
    const third = await go();
    expect(third.status).toBe(402); // its shared allowance is used up, whatever its features say
  });

  it('production never trusts the test key at all', async () => {
    const h = harness();
    const lic = testSigned({ licenceId: 'lic_TESTBUILD0001' });
    const res = await handleRequest(
      await post('/v1/read/pack', form({ licence: lic }), await proofFor('lic_TESTBUILD0001')),
      env(),
      h.deps,
    );
    expect(res.status).toBe(401);
  });
});

describe('test licences are not revision-marked', () => {
  it('a sky-high test revision does not lock other testers out', async () => {
    const h = harness();
    h.script(() => ok(PACK));
    const e = env({ ALLOW_TEST_LICENCE: 'true' });
    const read = async (revision: number) =>
      handleRequest(
        await post(
          '/v1/read/pack',
          form({ licence: testSigned({ licenceId: 'lic_TESTBUILD0001', revision }) }),
          await proofFor('lic_TESTBUILD0001'),
        ),
        e,
        h.deps,
      );
    expect((await read(1_000_000)).status).toBe(200);
    expect((await read(1)).status).toBe(200);
    expect(Object.keys(h.usage.dump()).some((k) => k.startsWith('rev:'))).toBe(false);
  });
});

describe('older licence revisions cannot be replayed (review MUST 2)', () => {
  it('a feature downgrade: the old file with cloud-reading stops working once the new one is seen', async () => {
    const h = harness();
    h.script(() => ok(PACK));
    const e = env({ TRIAL_PACKS_PER_MONTH: '0' });
    const plus = signed({ revision: 1, features: ['pos', 'cloud-reading'] });
    const dropped = signed({ revision: 2, features: ['pos'] });
    const read = async (lic: string) =>
      handleRequest(await post('/v1/read/pack', form({ licence: lic })), e, h.deps);
    expect((await read(plus)).status).toBe(200);
    // The pharmacy's till loads the new licence (no Plus): not entitled.
    expect((await read(dropped)).status).toBe(402);
    // Replaying the old file is refused outright, with a message to load the current licence.
    const replay = await read(plus);
    expect(replay.status).toBe(401);
    expect(((await replay.json()) as CloudErrorBody).error.message).toMatch(/current licence/);
  });

  it('a removed device: an old file that still lists it is refused once a newer revision was seen', async () => {
    const h = harness();
    h.script(() => ok(PACK));
    const e = env();
    const other = {
      deviceId: 'dev-2',
      pubKey: device.publicKeyHex,
      fingerprintHash: 'b'.repeat(64),
      activatedAt: '2026-12-01T08:00:00Z',
    };
    const before = signed({ revision: 1, features: ['cloud-reading'] });
    const after = signed({ revision: 2, features: ['cloud-reading'], devices: [other] });
    const read = async (lic: string, dev: string) =>
      handleRequest(
        await post(
          '/v1/read/pack',
          form({ licence: lic }),
          await proofFor('lic_PILOTONE0001', NOW, dev),
        ),
        e,
        h.deps,
      );
    expect((await read(after, 'dev-2')).status).toBe(200);
    expect((await read(before, 'dev-1')).status).toBe(401); // dev-1 was removed in revision 2
  });
});

describe('a device proof is for one request and these photos (review SHOULD 1)', () => {
  it('a proof cannot be used twice', async () => {
    const h = harness();
    h.script(() => ok(PACK));
    const proof = await proofFor(
      'lic_PILOTONE0001',
      NOW,
      'dev-1',
      [JPEG],
      'pack',
      'abcdef0123456789abcdef01',
    );
    const send = async () =>
      handleRequest(await post('/v1/read/pack', form({}), proof), env(), h.deps);
    expect((await send()).status).toBe(200);
    const again = await send();
    expect(again.status).toBe(401);
    expect(((await again.json()) as CloudErrorBody).error.message).toMatch(/already used/);
  });

  it('a proof cannot be used with other photos', async () => {
    const h = harness();
    const other = new Uint8Array([...JPEG, 9, 9, 9]);
    const proofForOther = await proofFor('lic_PILOTONE0001', NOW, 'dev-1', [other]);
    const res = await handleRequest(
      await post('/v1/read/pack', form({}), proofForOther),
      env(),
      h.deps,
    );
    expect(res.status).toBe(401);
    expect(h.calls).toHaveLength(0);
  });

  it('a proof for a pack read is not good for an invoice read', async () => {
    const h = harness();
    const packProof = await proofFor('lic_PILOTONE0001', NOW, 'dev-1', [JPEG], 'pack');
    const res = await handleRequest(
      await post('/v1/read/invoice', form({}), packProof),
      env(),
      h.deps,
    );
    expect(res.status).toBe(401);
  });
});

describe('limits count model calls, and a paid call is not refunded (review SHOULD 2)', () => {
  const page = { supplier: 's', invoice_number: '1', invoice_date: null, total: null, lines: [] };

  it('the daily ceiling counts pages, not requests', async () => {
    const h = harness();
    h.script(() => ok(page));
    const e = env({ DAILY_CEILING_PER_LICENCE: '5' });
    const three = async () =>
      handleRequest(
        await post('/v1/read/invoice', form({ images: [JPEG, JPEG, JPEG] })),
        e,
        h.deps,
      );
    expect((await three()).status).toBe(200);
    expect((await three()).status).toBe(429); // 6 pages > 5
  });

  it('the invoice session limit counts pages', async () => {
    const h = harness();
    h.script(() => ok(page));
    const lic = signed({ features: ['pos'] });
    const e = env({ TRIAL_INVOICES_PER_MONTH: '5' });
    const send = async (n: number) =>
      handleRequest(
        await post(
          '/v1/read/invoice',
          form({
            licence: lic,
            session: 'sess-pages-0001',
            images: Array<Uint8Array>(n).fill(JPEG),
          }),
        ),
        e,
        h.deps,
      );
    expect((await send(8)).status).toBe(200);
    expect((await send(4)).status).toBe(200); // 12 pages in all
    expect((await send(1)).status).toBe(402); // the 13th
  });

  it('continuation pages are under the global cap too', async () => {
    const h = harness();
    h.script(() => ok(page));
    const lic = signed({ features: ['pos'] });
    const e = env({ TRIAL_GLOBAL_DAILY_CAP: '3' });
    const send = async (n: number) =>
      handleRequest(
        await post(
          '/v1/read/invoice',
          form({
            licence: lic,
            session: 'sess-global-001',
            images: Array<Uint8Array>(n).fill(JPEG),
          }),
        ),
        e,
        h.deps,
      );
    expect((await send(2)).status).toBe(200);
    expect((await send(1)).status).toBe(200);
    expect((await send(1)).status).toBe(429);
  });

  it('an unparsable answer was still paid for: the free read stays counted; an error is handed back', async () => {
    const h = harness();
    const lic = signed({ features: ['pos'] });
    const e = env();
    h.script(() => ({ ok: true, text: 'no json at all', latencyMs: 1 }));
    expect(
      (await handleRequest(await post('/v1/read/pack', form({ licence: lic })), e, h.deps)).status,
    ).toBe(502);
    expect(h.usage.dump()['trial:lic_PILOTONE0001:202612:pack']).toBe(1);
    h.script(() => ({ ok: false, kind: 'error', message: 'x', latencyMs: 1 }));
    expect(
      (await handleRequest(await post('/v1/read/pack', form({ licence: lic })), e, h.deps)).status,
    ).toBe(502);
    expect(h.usage.dump()['trial:lic_PILOTONE0001:202612:pack']).toBe(1);
  });
});

describe('the pack model call (review SHOULD 3)', () => {
  it('turns thinking off and leaves a generous output budget', async () => {
    const h = harness();
    h.script(() => ok(PACK));
    await handleRequest(await post('/v1/read/pack', form({})), env(), h.deps);
    expect(h.calls[0]).toMatchObject({ disableThinking: true });
    expect(h.calls[0]?.maxTokens).toBeGreaterThanOrEqual(2000);
    h.script(() =>
      ok({ supplier: 's', invoice_number: '1', invoice_date: null, total: null, lines: [] }),
    );
    await handleRequest(await post('/v1/read/invoice', form({})), env(), h.deps);
    expect(h.calls[1]?.disableThinking).toBe(false);
  });
});
