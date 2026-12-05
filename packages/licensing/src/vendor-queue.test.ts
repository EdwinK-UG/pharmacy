import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runCliAsync } from './cli-main.js';
import { generateDeviceKeyPair } from './activation.js';
import { generateKeyPair, keyIdOf, publicKeyFromSecret } from './keys.js';
import { signLicence, verifyLicence, type Licence, type LicenceBody } from './licence.js';
import {
  normaliseRemovalCode,
  removalCode,
  removalSuperseded,
  signRemovalNotice,
  type RemovalNotice,
} from './removal-notice.js';
import { testSecretKeyHex } from './test-issuer.js';
import {
  LicenceBaseError,
  PENDING_REMOVALS_PATH,
  REMOVAL_QUEUE_MS,
  checkLicenceBase,
  VENDOR_HEADER,
  fetchPendingRemovals,
  issuePendingRemoval,
  signVendorRequest,
  verifyVendorRequest,
  type PendingRemovalsResponse,
} from './vendor-queue.js';

/** Part (b) of owner removal (ADR-026): the vendor's side of the queue. Made-up pharmacy. */
const NOW = Date.UTC(2026, 11, 5, 9);
const vendor = generateKeyPair();
const pc = generateDeviceKeyPair();
const phone = generateDeviceKeyPair();
const LIC = 'lic_QUEUETEST0001';

function body(over: Partial<LicenceBody> = {}): LicenceBody {
  return {
    v: 1,
    licenceId: LIC,
    type: 'perpetual',
    tenant: {
      legalName: 'Queue Test Pharmacy Ltd',
      tradingName: 'Queue Test',
      premisesLicenceNo: 'TEST/9',
      address: 'Testville',
      tin: null,
    },
    licenceProfile: 'retail_pharmacy',
    branches: 1,
    seats: 3,
    features: ['pos', 'cloud-sync'],
    maintenanceUntil: null,
    validUntil: null,
    brandPackHash: null,
    showAttribution: true,
    devices: [
      {
        deviceId: 'pc-1',
        pubKey: pc.publicKeyHex,
        fingerprintHash: 'a'.repeat(64),
        activatedAt: '2026-10-01T08:00:00Z',
      },
      {
        deviceId: 'ph-2',
        pubKey: phone.publicKeyHex,
        fingerprintHash: 'b'.repeat(64),
        activatedAt: '2026-10-02T08:00:00Z',
      },
    ],
    issuedAt: '2026-12-02T08:00:00Z',
    revision: 4,
    kid: keyIdOf(vendor.publicKeyHex),
    ...over,
  };
}
const licenceJson = (over: Partial<LicenceBody> = {}, secret = vendor.secretKeyHex) =>
  JSON.stringify(signLicence(body({ kid: keyIdOf(publicKeyFromSecret(secret)), ...over }), secret));

const noticeOf = (over: Partial<RemovalNotice> = {}, secret = pc.secretKeyHex): RemovalNotice =>
  signRemovalNotice(
    {
      v: 1,
      licenceId: LIC,
      deviceId: 'ph-2',
      pubKey: phone.publicKeyHex,
      lastSeq: 7,
      lastHash: 'c'.repeat(64),
      reason: 'lost',
      by: 'pc-1',
      at: '2026-12-05T08:00:00.000Z',
      ...over,
    },
    secret,
  );

/** A relay in memory: the queue it serves (possibly lying) and the revisions it was handed. */
function fakeRelay(
  queue: PendingRemovalsResponse,
  revisionAnswer?: { status: number; body: unknown },
  pages: PendingRemovalsResponse[] = [],
) {
  const posted: string[] = [];
  const seenHeaders: (string | null)[] = [];
  const fetch = async (r: Request): Promise<Response> => {
    const url = new URL(r.url);
    if (url.pathname === PENDING_REMOVALS_PATH) {
      seenHeaders.push(r.headers.get(VENDOR_HEADER));
      const check = verifyVendorRequest(r.headers.get(VENDOR_HEADER), {
        method: r.method,
        host: url.host,
        pathAndQuery: url.pathname + url.search,
        nowMs: NOW,
        keys: [vendor.publicKeyHex],
      });
      if (!check.ok) return new Response('{}', { status: 401 });
      // Pages: `pages[i]` answers `after=i` (the first page is `queue`).
      const after = url.searchParams.get('after');
      const page = after === null ? queue : (pages[Number(after)] ?? { tenants: [] });
      return new Response(JSON.stringify(page), { status: 200 });
    }
    if (url.pathname === '/v1/sync/revision') {
      posted.push(await r.text());
      const a = revisionAnswer ?? { status: 200, body: {} };
      return new Response(JSON.stringify(a.body), { status: a.status });
    }
    return new Response('{}', { status: 404 });
  };
  return { fetch, posted, seenHeaders };
}

const RELAY = 'https://relay.test';

describe('removal code', () => {
  it('is eight Crockford characters, stable for a notice, different for another', () => {
    const a = noticeOf();
    const b = noticeOf({ at: '2026-12-05T08:00:01.000Z' });
    expect(removalCode(a)).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(removalCode(a)).toBe(removalCode({ sig: a.sig }));
    expect(removalCode(a)).not.toBe(removalCode(b));
  });

  it('reads a code as people type it', () => {
    const c = removalCode(noticeOf());
    expect(normaliseRemovalCode(c.toLowerCase().replace('-', ' '))).toBe(c);
    expect(normaliseRemovalCode('ABCD-EFGO')).toBe('ABCD-EFG0');
    expect(normaliseRemovalCode('abcd-efgl')).toBe('ABCD-EFG1');
    expect(normaliseRemovalCode('ABCD-EFG')).toBeNull();
    expect(normaliseRemovalCode('ABCD-EFGU')).toBeNull();
  });
});

describe('vendor-signed requests', () => {
  const sign = (o: Partial<Parameters<typeof signVendorRequest>[0]> = {}) =>
    signVendorRequest({
      method: 'GET',
      host: 'relay.test',
      pathAndQuery: PENDING_REMOVALS_PATH,
      secretKeyHex: vendor.secretKeyHex,
      nowMs: NOW,
      ...o,
    });
  const check = (
    h: string | null,
    o: { nowMs?: number; keys?: string[]; path?: string; host?: string } = {},
  ) =>
    verifyVendorRequest(h, {
      method: 'GET',
      host: o.host ?? 'relay.test',
      pathAndQuery: o.path ?? PENDING_REMOVALS_PATH,
      nowMs: o.nowMs ?? NOW,
      keys: o.keys ?? [vendor.publicKeyHex],
    });

  it('accepts the vendor key within two minutes, for that path only', () => {
    expect(check(sign())).toEqual({ ok: true, key: vendor.publicKeyHex });
    expect(check(sign(), { nowMs: NOW + 119_000 }).ok).toBe(true);
    expect(check(sign(), { nowMs: NOW + 121_000 })).toEqual({ ok: false, reason: 'stale' });
    expect(check(sign(), { path: '/v1/sync/vendor/removals?all=1' })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(check(sign({ method: 'POST' }))).toEqual({ ok: false, reason: 'bad_signature' });
    // A header made for one relay (staging) does not work on another (production).
    expect(check(sign(), { host: 'reader.example' })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(check(sign({ secretKeyHex: generateKeyPair().secretKeyHex })).ok).toBe(false);
    expect(check(null)).toEqual({ ok: false, reason: 'malformed' });
    expect(check('v1.1.zz.sig')).toEqual({ ok: false, reason: 'malformed' });
  });

  it('never accepts the public test key, even when it is listed', async () => {
    const { TEST_PUBLIC_KEY_HEX } = await import('./test-markers.js');
    const h = sign({ secretKeyHex: testSecretKeyHex() });
    expect(check(h, { keys: [TEST_PUBLIC_KEY_HEX] })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });
});

describe('the vendor checks the queue itself (a lying relay)', () => {
  const entry = (notice: unknown, removedAt = NOW - 60_000) => ({
    deviceId: 'ph-2',
    pubKey: phone.publicKeyHex,
    notice,
    removedAt,
  });

  it('lists a good entry and skips forged, rule-breaking, foreign and stale ones', async () => {
    const good = noticeOf();
    const other = generateDeviceKeyPair();
    const relay = fakeRelay({
      tenants: [
        {
          tenant: LIC,
          licence: licenceJson(),
          pending: [
            entry(good),
            // Signed by a key the licence does not list for pc-1.
            entry(noticeOf({}, other.secretKeyHex)),
            // The newer phone "removes" the older PC: against the rule.
            entry(
              noticeOf(
                { deviceId: 'pc-1', pubKey: pc.publicKeyHex, by: 'ph-2' },
                phone.secretKeyHex,
              ),
            ),
            // Older than 30 days.
            entry(noticeOf({ at: '2026-11-01T08:00:00.000Z' }), NOW - REMOVAL_QUEUE_MS - 1),
            // A changed bound under the old signature.
            entry({ ...good, lastSeq: 2 }),
          ],
        },
        // A licence the vendor did not sign (the relay made it up), and the public test licence.
        {
          tenant: 'lic_FORGED000001',
          licence: licenceJson({ licenceId: 'lic_FORGED000001' }, generateKeyPair().secretKeyHex),
          pending: [entry(good)],
        },
        { tenant: LIC, licence: licenceJson({}, testSecretKeyHex()), pending: [entry(good)] },
        // A licence of another pharmacy served under this one's name.
        { tenant: 'lic_OTHERONE0001', licence: licenceJson(), pending: [entry(good)] },
      ],
    });
    const { removals, skipped } = await fetchPendingRemovals({
      relay: RELAY,
      secretKeyHex: vendor.secretKeyHex,
      nowMs: NOW,
      fetch: relay.fetch,
    });
    expect(removals.map((r) => r.code)).toEqual([removalCode(good)]);
    expect(removals[0]).toMatchObject({ tradingName: 'Queue Test', deviceId: 'ph-2', by: 'pc-1' });
    expect(skipped.map((s) => s.why)).toEqual([
      'notice bad_signature',
      'notice signer_is_newer',
      'older than 30 days',
      'notice bad_signature',
      'its licence does not verify with this key',
      'its licence does not verify with this key',
      'the licence is for another pharmacy',
    ]);
    expect(relay.posted).toEqual([]);
  });

  it('re-signs without the device at the notice bound, and never moves the bound', async () => {
    const good = noticeOf();
    const queue = { tenants: [{ tenant: LIC, licence: licenceJson(), pending: [entry(good)] }] };
    const ok = fakeRelay(queue);
    const [r] = (
      await fetchPendingRemovals({
        relay: RELAY,
        secretKeyHex: vendor.secretKeyHex,
        nowMs: NOW,
        fetch: ok.fetch,
      })
    ).removals;
    if (!r) throw new Error('expected one');
    const next = await issuePendingRemoval({
      relay: RELAY,
      secretKeyHex: vendor.secretKeyHex,
      removal: r,
      own: r.relayLicence,
      nowMs: NOW,
      fetch: ok.fetch,
    });
    expect(next.revision).toBe(5);
    expect(next.devices.map((d) => d.deviceId)).toEqual(['pc-1']);
    expect(next.removed?.[0]).toMatchObject({
      deviceId: 'ph-2',
      lastSeq: 7,
      lastHash: 'c'.repeat(64),
    });
    expect(verifyLicence(ok.posted[0], [vendor.publicKeyHex]).ok).toBe(true);

    // A relay answering another head: refused, no second signature.
    const moved = fakeRelay(queue, {
      status: 409,
      body: { error: { code: 'removal_bound', device: 'ph-2', seq: 2, hash: 'd'.repeat(64) } },
    });
    await expect(
      issuePendingRemoval({
        relay: RELAY,
        secretKeyHex: vendor.secretKeyHex,
        removal: r,
        own: r.relayLicence,
        nowMs: NOW,
        fetch: moved.fetch,
      }),
    ).rejects.toThrow(/different last change.*Nothing was written/);
    expect(moved.posted).toHaveLength(1);

    const stale = fakeRelay(queue, {
      status: 409,
      body: { error: { code: 'stale_revision', revision: 9 } },
    });
    await expect(
      issuePendingRemoval({
        relay: RELAY,
        secretKeyHex: vendor.secretKeyHex,
        removal: r,
        own: r.relayLicence,
        nowMs: NOW,
        fetch: stale.fetch,
      }),
    ).rejects.toThrow(/run this again/);
  });

  it('refuses a plain http relay', async () => {
    await expect(
      fetchPendingRemovals({
        relay: 'http://relay.test',
        secretKeyHex: vendor.secretKeyHex,
        nowMs: NOW,
        fetch: fakeRelay({ tenants: [] }).fetch,
      }),
    ).rejects.toThrow(/https/);
  });
});

describe('dawa-licence pending-removals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dawa-queue-test-'));
  const keyFile = join(dir, 'vendor.secret.hex');
  writeFileSync(keyFile, `${vendor.secretKeyHex}\n`);
  // The vendor's own last licence of the pharmacy (the same one the relay holds).
  const ownFile = join(dir, 'own.json');
  writeFileSync(ownFile, licenceJson());
  const run = async (args: string[], fetch: (r: Request) => Promise<Response>) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCliAsync(
      ['pending-removals', '--key', keyFile, '--relay', RELAY, ...args],
      {
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        nowMs: NOW,
        fetch,
      },
    );
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const good = noticeOf();
  const queue = (): PendingRemovalsResponse => ({
    tenants: [
      {
        tenant: LIC,
        licence: licenceJson(),
        pending: [
          { deviceId: 'ph-2', pubKey: phone.publicKeyHex, notice: good, removedAt: NOW - 60_000 },
        ],
      },
    ],
  });

  it('lists the waiting removals with their codes', async () => {
    const relay = fakeRelay(queue());
    const r = await run([], relay.fetch);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `${removalCode(good)}  ${LIC}  Queue Test  ph-2  lost  by pc-1  2026-12-05`,
    );
    expect(r.out).toContain('1 waiting');
    expect(relay.posted).toEqual([]);
    expect((await run([], fakeRelay({ tenants: [] }).fetch)).out).toBe('No removals are waiting.');
  });

  it('frees one seat by its code, writes the file only once the relay took it', async () => {
    const out = join(dir, 'next.json');
    const relay = fakeRelay(queue());
    const r = await run(
      ['--code', removalCode(good).toLowerCase(), '--licence', ownFile, '--out', out],
      relay.fetch,
    );
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Freed the seat of ph-2 on lic_QUEUETEST0001 \(revision 5, 1\/3 seats\)/);
    expect(r.err).toMatch(/still holds the pharmacy's sync key/);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ revision: 5 });

    const refusedOut = join(dir, 'refused.json');
    const refused = fakeRelay(queue(), {
      status: 409,
      body: { error: { code: 'revision_conflict', revision: 5 } },
    });
    const r2 = await run(
      ['--code', removalCode(good), '--licence', ownFile, '--out', refusedOut],
      refused.fetch,
    );
    expect(r2.code).toBe(1);
    expect(existsSync(refusedOut)).toBe(false);
  });

  it('refuses an unknown or malformed code, and needs a relay and a key file', async () => {
    const relay = fakeRelay(queue());
    expect(
      (
        await run(
          ['--code', 'ZZZZ-ZZZZ', '--licence', ownFile, '--out', join(dir, 'x.json')],
          relay.fetch,
        )
      ).err,
    ).toMatch(/No waiting removal has the code ZZZZ-ZZZZ/);
    expect(
      (
        await run(
          ['--code', 'nope', '--licence', ownFile, '--out', join(dir, 'x.json')],
          relay.fetch,
        )
      ).err,
    ).toMatch(/not a removal code/);
    const noRelay = await runCliAsync(['pending-removals', '--key', keyFile], {
      out: () => undefined,
      err: () => undefined,
      nowMs: NOW,
      env: {},
    });
    expect(noRelay).toBe(1);
    // A key typed on the command line is refused (shell history).
    const typed = await runCliAsync(
      ['pending-removals', '--key', vendor.secretKeyHex, '--relay', RELAY],
      {
        out: () => undefined,
        err: () => undefined,
        nowMs: NOW,
      },
    );
    expect(typed).toBe(1);
  });
});

describe('the vendor signs only on its own last licence (#123 review M1)', () => {
  const good = noticeOf();
  const queueWith = (relayLicence: string): PendingRemovalsResponse => ({
    tenants: [
      {
        tenant: LIC,
        licence: relayLicence,
        pending: [
          { deviceId: 'ph-2', pubKey: phone.publicKeyHex, notice: good, removedAt: NOW - 60_000 },
        ],
      },
    ],
  });
  const ownOf = (over: Partial<LicenceBody>) => JSON.parse(licenceJson(over)) as Licence;
  async function attempt(relayLicence: string, own: Licence) {
    const relay = fakeRelay(queueWith(relayLicence));
    const [r] = (
      await fetchPendingRemovals({
        relay: RELAY,
        secretKeyHex: vendor.secretKeyHex,
        nowMs: NOW,
        fetch: relay.fetch,
      })
    ).removals;
    if (!r) throw new Error('expected one');
    const out = await issuePendingRemoval({
      relay: RELAY,
      secretKeyHex: vendor.secretKeyHex,
      removal: r,
      own,
      nowMs: NOW,
      fetch: relay.fetch,
    }).then(
      (l) => l,
      (e: unknown) => e,
    );
    return { out, posted: relay.posted };
  }

  it('signs when the relay holds exactly the vendor’s file', async () => {
    const { out, posted } = await attempt(licenceJson(), ownOf({}));
    expect(out).toMatchObject({ revision: 5 });
    expect(posted).toHaveLength(1);
  });

  it('a relay lagging behind a renewal: refused, nothing signed (the renewal is not lost)', async () => {
    const renewed = ownOf({ revision: 5, features: ['pos', 'cloud-sync', 'cloud-reading'] });
    const { out, posted } = await attempt(licenceJson(), renewed);
    expect(out).toBeInstanceOf(LicenceBaseError);
    expect((out as LicenceBaseError).kind).toBe('relay_older');
    expect((out as Error).message).toMatch(/relay holds revision 4.*your file is revision 5/);
    expect(posted).toEqual([]);
  });

  it('a relay lagging behind an activation: refused (the new device is not dropped)', async () => {
    const extra = generateDeviceKeyPair();
    const activated = ownOf({
      revision: 5,
      devices: [
        ...body().devices,
        {
          deviceId: 'tb-3',
          pubKey: extra.publicKeyHex,
          fingerprintHash: 'd'.repeat(64),
          activatedAt: '2026-12-05T07:00:00Z',
        },
      ],
    });
    const { out, posted } = await attempt(licenceJson(), activated);
    expect((out as LicenceBaseError).kind).toBe('relay_older');
    expect(posted).toEqual([]);
  });

  it('a relay holding a newer revision than the vendor’s file: refused', async () => {
    const { out, posted } = await attempt(licenceJson({ revision: 6 }), ownOf({}));
    expect((out as LicenceBaseError).kind).toBe('relay_newer');
    expect((out as Error).message).toMatch(/newer than your file/);
    expect(posted).toEqual([]);
  });

  it('a compromised relay serving an older signed revision with more seats: refused', async () => {
    // The vendor cut seats and cloud reading in revision 7; the relay serves revision 5.
    const old = licenceJson({
      revision: 5,
      seats: 5,
      features: ['pos', 'cloud-sync', 'cloud-reading'],
    });
    const current = ownOf({ revision: 7, seats: 3 });
    const { out, posted } = await attempt(old, current);
    expect((out as LicenceBaseError).kind).toBe('relay_older');
    expect(posted).toEqual([]);
  });

  it('a relay holding another licence with the same revision: refused', async () => {
    const { out, posted } = await attempt(licenceJson({ seats: 9 }), ownOf({}));
    expect((out as LicenceBaseError).kind).toBe('relay_different');
    expect(posted).toEqual([]);
    expect(() => checkLicenceBase(ownOf({ licenceId: 'lic_OTHERONE0001' }), ownOf({}))).toThrow(
      /--licence is for lic_OTHERONE0001/,
    );
  });

  it('the CLI needs the vendor’s file with --code, and writes nothing on a mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dawa-queue-base-'));
    const keyFile = join(dir, 'vendor.secret.hex');
    writeFileSync(keyFile, `${vendor.secretKeyHex}\n`);
    const run = async (args: string[], relay = fakeRelay(queueWith(licenceJson()))) => {
      const err: string[] = [];
      const code = await runCliAsync(
        ['pending-removals', '--key', keyFile, '--relay', RELAY, ...args],
        { out: () => undefined, err: (l) => err.push(l), nowMs: NOW, fetch: relay.fetch },
      );
      return { code, err: err.join('\n'), posted: relay.posted };
    };
    const out = join(dir, 'next.json');
    const noFile = await run(['--code', removalCode(good), '--out', out]);
    expect(noFile.code).toBe(1);
    expect(noFile.err).toMatch(/--licence is required/);
    const renewedFile = join(dir, 'renewed.json');
    writeFileSync(renewedFile, licenceJson({ revision: 5 }));
    const lag = await run(['--code', removalCode(good), '--licence', renewedFile, '--out', out]);
    expect(lag.code).toBe(1);
    expect(lag.err).toMatch(/Nothing was signed/);
    expect(lag.posted).toEqual([]);
    expect(existsSync(out)).toBe(false);
  });
});

describe('queue entries the CLI does not trust (#123 review S2, S3, N2, N3)', () => {
  const entry = (notice: unknown, removedAt = NOW - 60_000) => ({
    deviceId: 'ph-2',
    pubKey: phone.publicKeyHex,
    notice,
    removedAt,
  });
  const list = async (queue: PendingRemovalsResponse, pages: PendingRemovalsResponse[] = []) =>
    fetchPendingRemovals({
      relay: RELAY,
      secretKeyHex: vendor.secretKeyHex,
      nowMs: NOW,
      fetch: fakeRelay(queue, undefined, pages).fetch,
    });

  it('skips a notice from before the device was added back with the same key', async () => {
    // The phone was removed in November, then the vendor added it back (same key) in December.
    const earlier = noticeOf({ at: '2026-11-20T08:00:00.000Z' });
    const readded = licenceJson({
      devices: body().devices.map((d) =>
        d.deviceId === 'ph-2' ? { ...d, activatedAt: '2026-12-02T08:00:00Z' } : d,
      ),
    });
    const { removals, skipped } = await list({
      tenants: [{ tenant: LIC, licence: readded, pending: [entry(earlier)] }],
    });
    expect(removals).toEqual([]);
    expect(skipped.map((x) => x.why)).toEqual(['notice superseded']);
  });

  it('ages an entry by its signed time, not the relay’s', async () => {
    const old = noticeOf({ at: '2026-10-03T08:00:00.000Z' });
    const { removals, skipped } = await list({
      tenants: [{ tenant: LIC, licence: licenceJson(), pending: [entry(old, NOW - 60_000)] }],
    });
    expect(removals).toEqual([]);
    expect(skipped.map((x) => x.why)).toEqual(['older than 30 days']);
    const fresh = noticeOf();
    const r = await list({
      tenants: [
        { tenant: LIC, licence: licenceJson(), pending: [entry(fresh, NOW + 10 * 86_400_000)] },
      ],
    });
    // The earlier of the two times is shown.
    expect(r.removals[0]?.removedAt).toBe(Date.parse(fresh.at));
  });

  it('reads every page the relay offers', async () => {
    const a = noticeOf();
    const b = noticeOf({ at: '2026-12-05T08:30:00.000Z' });
    const { removals } = await list(
      { tenants: [{ tenant: LIC, licence: licenceJson(), pending: [entry(a)] }], next: '1' },
      [
        { tenants: [] },
        { tenants: [{ tenant: LIC, licence: licenceJson(), pending: [entry(b)] }] },
      ],
    );
    expect(removals.map((r) => r.code)).toEqual([removalCode(a), removalCode(b)]);
  });

  it('refuses a code two entries share', async () => {
    const a = noticeOf();
    const dir = mkdtempSync(join(tmpdir(), 'dawa-queue-dup-'));
    const keyFile = join(dir, 'vendor.secret.hex');
    writeFileSync(keyFile, `${vendor.secretKeyHex}\n`);
    const own = join(dir, 'own.json');
    writeFileSync(own, licenceJson());
    const relay = fakeRelay({
      tenants: [{ tenant: LIC, licence: licenceJson(), pending: [entry(a), entry(a)] }],
    });
    const err: string[] = [];
    const code = await runCliAsync(
      [
        'pending-removals',
        '--key',
        keyFile,
        '--relay',
        RELAY,
        '--code',
        removalCode(a),
        '--licence',
        own,
        '--out',
        join(dir, 'x.json'),
      ],
      { out: () => undefined, err: (l) => err.push(l), nowMs: NOW, fetch: relay.fetch },
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toMatch(/2 waiting removals have the code/);
    expect(relay.posted).toEqual([]);
  });
});

describe('a notice superseded by the device being added back (#123 review S2)', () => {
  it('only when the vendor activated that key more than a day after the notice', () => {
    const n = { deviceId: 'ph-2', pubKey: phone.publicKeyHex, at: '2026-12-01T08:00:00.000Z' };
    const at = (activatedAt: string) =>
      removalSuperseded(n, {
        devices: body().devices.map((d) => (d.deviceId === 'ph-2' ? { ...d, activatedAt } : d)),
      });
    expect(at('2026-12-02T07:00:00Z')).toBe(false);
    expect(at('2026-12-02T09:00:00Z')).toBe(true);
    // Another key under the same id is not "added back": that key is not listed at all.
    expect(removalSuperseded({ ...n, pubKey: pc.publicKeyHex }, { devices: body().devices })).toBe(
      false,
    );
  });

  it('a vendor clock running hours ahead never un-removes a stolen device (#128 review S2)', () => {
    // Activated at 08:00 true time, stamped 10:00 by a vendor clock two hours fast; stolen and
    // removed at 09:00. A later revision that still lists it must keep it removed.
    const n = { deviceId: 'ph-2', pubKey: phone.publicKeyHex, at: '2026-12-01T09:00:00.000Z' };
    const licence = {
      devices: body().devices.map((d) =>
        d.deviceId === 'ph-2' ? { ...d, activatedAt: '2026-12-01T10:00:00Z' } : d,
      ),
    };
    expect(removalSuperseded(n, licence)).toBe(false);
  });
});
