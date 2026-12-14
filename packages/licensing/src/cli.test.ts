import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, runCliAsync } from './cli-main.js';
import {
  computeFingerprintHash,
  createActivationRequestCode,
  evaluateLicence,
  generateDeviceKeyPair,
  generateKeyPair,
  issueLicence,
  reissue,
  verifyLicence,
} from './index.js';
import { TENANT } from './testing.js';

const NOW = Date.UTC(2026, 1, 1, 9);

function cli(args: string[], env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(args, { out: (l) => out.push(l), err: (l) => err.push(l), nowMs: NOW, env });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('licence issuer CLI (offline)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dawa-licence-test-'));
  const secret = join(dir, 'keys', 'licence-signing.secret.hex');
  const pub = join(dir, 'keys', 'licence-signing.public.hex');
  const issued = join(dir, 'licence.json');

  it('keygen writes a private (0600) secret and refuses to write inside a git tree', () => {
    const r = cli(['keygen', '--out', join(dir, 'keys')]);
    expect(r.code).toBe(0);
    expect(existsSync(secret)).toBe(true);
    expect(existsSync(pub)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(secret).mode & 0o077).toBe(0);
    expect(cli(['keygen', '--out', join(dir, 'keys')]).code).toBe(1); // never overwrites

    // The repository itself is a git working tree: a key must not be written here.
    const inRepo = cli(['keygen', '--out', join(process.cwd(), 'tmp-keys-should-not-exist')]);
    expect(inRepo.code).toBe(1);
    expect(inRepo.err).toMatch(/git working tree/);
    expect(existsSync(join(process.cwd(), 'tmp-keys-should-not-exist'))).toBe(false);
  });

  it('warns that --no-attribution hides the credit for that pharmacy only (Q14)', () => {
    const r = cli([
      'issue',
      '--key',
      secret,
      '--type',
      'perpetual',
      '--legal-name',
      'X LTD',
      '--trading-name',
      'X',
      '--premises-licence-no',
      'NDA/1',
      '--address',
      'Kampala',
      '--profile',
      'retail_only',
      '--no-attribution',
      '--out',
      join(dir, 'noattr.json'),
    ]);
    expect(r.err).toMatch(/hides "Powered by DawaTill" for this pharmacy only/);
  });

  it('adds the cloud-reading feature only on request, never by default (ADR-022)', () => {
    const hex = readFileSync(secret, 'utf8').trim();
    const base = [
      'issue',
      '--type',
      'perpetual',
      '--legal-name',
      'A',
      '--trading-name',
      'A',
      '--premises-licence-no',
      'N',
      '--address',
      'K',
      '--profile',
      'drug_shop',
      '--seats',
      '1',
    ];
    const plain = join(dir, 'plain.json');
    const plus = join(dir, 'plus.json');
    expect(cli([...base, '--out', plain], { DAWA_LICENCE_SECRET_KEY: hex }).code).toBe(0);
    expect(
      cli([...base, '--cloud-reading', '--out', plus], { DAWA_LICENCE_SECRET_KEY: hex }).code,
    ).toBe(0);
    const features = (f: string) =>
      (JSON.parse(readFileSync(f, 'utf8')) as { features: string[] }).features;
    expect(features(plain)).toEqual(['pos', 'receiving', 'wholesale', 'alerts']);
    expect(features(plus)).toEqual(['pos', 'receiving', 'wholesale', 'alerts', 'cloud-reading']);
  });

  it('issues a licence without a TIN, verifies it, and activates a device offline', () => {
    const issue = cli([
      'issue',
      '--key',
      secret,
      '--type',
      'perpetual',
      '--legal-name',
      'SAMPLE RIDGE TEST LIMITED',
      '--trading-name',
      'Sample Ridge Test',
      '--premises-licence-no',
      'NDA/PRE/TEST/0020',
      '--address',
      'Kampala',
      '--profile',
      'wholesale_and_retail',
      '--seats',
      '2',
      '--maintenance-until',
      '2027-12-01',
      '--out',
      issued,
    ]);
    expect(issue.code).toBe(0);
    const licence = JSON.parse(readFileSync(issued, 'utf8')) as {
      tenant: { tin: unknown };
      licenceId: string;
    };
    expect(licence.tenant.tin).toBeNull();

    const ok = cli(['verify', '--pub', pub, issued]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({ state: 'active', canSell: true });

    // The pharmacy's device builds a request; the vendor signs it; the app can verify the result.
    const device = generateDeviceKeyPair();
    const request = createActivationRequestCode(
      {
        deviceId: 'dev-pc-1',
        secretKeyHex: device.secretKeyHex,
        fingerprintHash: computeFingerprintHash(['pc']),
      },
      { licenceId: licence.licenceId, nowMs: NOW, nonceHex: '1111111111111111' },
    );
    const activated = join(dir, 'licence.activated.json');
    const act = cli([
      'sign-activation',
      '--key',
      secret,
      '--licence',
      issued,
      '--request',
      request,
      '--out',
      activated,
    ]);
    expect(act.code).toBe(0);
    expect(act.out).toMatch(/1\/2 seats/);
    expect(act.out).toMatch(/DAWA-LIC-/);
    const verified = cli(['verify', '--pub', pub, '--device', 'dev-pc-1', activated]);
    expect(JSON.parse(verified.out)).toMatchObject({ state: 'active', canSell: true });
    // A device that was not activated is blocked.
    const other = cli(['verify', '--pub', pub, '--device', 'dev-other', activated]);
    expect(other.code).toBe(1);
    expect(JSON.parse(other.out).state).toBe('unactivated');

    const removed = join(dir, 'licence.removed.json');
    const removal = cli([
      'remove-device',
      '--key',
      secret,
      '--licence',
      activated,
      '--device-id',
      'dev-pc-1',
      '--out',
      removed,
    ]);
    expect(removal.code).toBe(0);
    // No cloud sync on this licence: no sync key to change, so no rekey warning and no bound.
    expect(removal.err).toBe('');
    expect((JSON.parse(readFileSync(removed, 'utf8')) as { removed?: unknown }).removed).toBe(
      undefined,
    );
    const renewed = join(dir, 'licence.renewed.json');
    expect(
      cli([
        'renew',
        '--key',
        secret,
        '--licence',
        removed,
        '--maintenance-until',
        '2028-12-01',
        '--out',
        renewed,
      ]).code,
    ).toBe(0);
    expect((JSON.parse(readFileSync(renewed, 'utf8')) as { revision: number }).revision).toBe(4);
  });

  it('refuses a secret key typed on the command line, but accepts it from a file or the environment', () => {
    const hex = readFileSync(secret, 'utf8').trim();
    const args = (key: string[]) => [
      'remove-device',
      ...key,
      '--licence',
      issued,
      '--device-id',
      'dev-none',
      '--out',
      join(dir, 'never.json'),
    ];
    const typed = cli(args(['--key', hex]));
    expect(typed.code).not.toBe(0);
    expect(typed.err).toMatch(/Do not type the secret key on the command line/);
    expect(typed.err).not.toContain(hex);
    expect(cli(args(['--key', join(dir, 'missing.hex')])).err).toMatch(/Secret key file not found/);
    // From a file or the environment the key is read (the command then fails later: no such device).
    expect(cli(args(['--key', secret])).err).not.toMatch(/secret key/i);
    expect(cli(args([]), { DAWA_LICENCE_SECRET_KEY: hex }).err).not.toMatch(/secret key/i);
    expect(existsSync(join(dir, 'never.json'))).toBe(false);
  });

  it('verify exits non-zero on an edited licence and reports tampering', () => {
    const edited = join(dir, 'licence.edited.json');
    const body = JSON.parse(readFileSync(issued, 'utf8')) as { tenant: { legalName: string } };
    body.tenant.legalName = 'SOMEONE ELSE LIMITED';
    writeFileSync(edited, JSON.stringify(body));
    const r = cli(['verify', '--pub', pub, edited]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ state: 'invalid', tampered: true, canSell: false });
  });

  it('reads the secret key from DAWA_LICENCE_SECRET_KEY (CI) and reports usage errors', () => {
    const hex = readFileSync(secret, 'utf8').trim();
    const viaEnv = cli(
      [
        'issue',
        '--type',
        'subscription',
        '--legal-name',
        'A',
        '--trading-name',
        'A',
        '--premises-licence-no',
        'N',
        '--address',
        'K',
        '--profile',
        'drug_shop',
        '--seats',
        '1',
        '--valid-until',
        '2027-01-31',
        '--out',
        join(dir, 'sub.json'),
      ],
      { DAWA_LICENCE_SECRET_KEY: hex },
    );
    expect(viaEnv.code).toBe(0);
    expect(cli(['issue', '--type', 'perpetual']).code).toBe(1);
    expect(cli(['nonsense']).code).toBe(2);
  });
});

describe('update-details', () => {
  const issuer = generateKeyPair();
  const deviceKey = generateDeviceKeyPair();
  const issuedAt = '2026-01-01T09:00:00.000Z';
  const issued = issueLicence(
    {
      type: 'subscription',
      tenant: { ...TENANT, tin: 'TIN-EXAMPLE-001' },
      licenceProfile: 'wholesale_and_retail',
      branches: 2,
      seats: 3,
      features: ['pos', 'cloud-sync', 'cloud-reading'],
      validUntil: '2026-12-01',
      brandPackHash: `sha256:${'ab'.repeat(32)}`,
      showAttribution: false,
      nowMs: Date.parse(issuedAt),
    },
    issuer.secretKeyHex,
  );
  const licence = reissue(
    issued,
    {
      devices: [
        {
          deviceId: 'dev-example',
          pubKey: deviceKey.publicKeyHex,
          fingerprintHash: computeFingerprintHash(['example-device']),
          activatedAt: issuedAt,
        },
      ],
      removed: [
        {
          deviceId: 'dev-retired-example',
          pubKey: generateDeviceKeyPair().publicKeyHex,
          lastSeq: 1,
          lastHash: 'cd'.repeat(32),
          removedAt: issuedAt,
        },
      ],
    },
    issuer.secretKeyHex,
    Date.parse(issuedAt),
  );
  let dir: string;
  let source: string;
  let output: string;
  let secret: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dawa-licence-update-'));
    source = join(dir, 'current.json');
    output = join(dir, 'updated.json');
    secret = join(dir, 'secret.hex');
    writeFileSync(source, JSON.stringify(licence));
    writeFileSync(secret, issuer.secretKeyHex, { mode: 0o600 });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function update(flags: string[]) {
    return cli(['update-details', '--key', secret, '--licence', source, '--out', output, ...flags]);
  }

  function readUpdated() {
    const verification = verifyLicence(readFileSync(output, 'utf8'), [issuer.publicKeyHex]);
    expect(verification.ok).toBe(true);
    if (!verification.ok) throw new Error(verification.detail);
    return verification;
  }

  it('keeps the existing activation and all other signed fields when premises details change', () => {
    const result = update([
      '--premises-licence-no',
      'NDA/PRE/TEST/0002',
      '--address',
      '  2 Example Road  ',
    ]);
    expect(result).toMatchObject({ code: 0, err: '' });
    const verification = readUpdated();
    const { sig, ...body } = verification.licence;
    const { sig: oldSig, ...oldBody } = licence;
    expect(sig).not.toBe(oldSig);
    expect(body).toEqual({
      ...oldBody,
      tenant: {
        ...licence.tenant,
        premisesLicenceNo: 'NDA/PRE/TEST/0002',
        address: '2 Example Road',
      },
      revision: licence.revision + 1,
      issuedAt: new Date(NOW).toISOString(),
    });
    expect(readFileSync(source, 'utf8')).toBe(JSON.stringify(licence));
    expect(
      evaluateLicence({
        verification,
        nowMs: NOW,
        deviceId: 'dev-example',
        devicePublicKey: deviceKey.publicKeyHex,
      }),
    ).toMatchObject({ state: 'active', canSell: true, identity: body.tenant });
  });

  it.each([
    { flags: ['--tin', 'TIN-EXAMPLE-002'], tin: 'TIN-EXAMPLE-002' },
    { flags: ['--clear-tin'], tin: null },
  ])('can set the TIN to $tin independently', ({ flags, tin }) => {
    expect(update(flags)).toMatchObject({ code: 0, err: '' });
    expect(readUpdated().licence.tenant).toEqual({ ...licence.tenant, tin });
  });

  it.each([
    { flags: [], error: /Supply at least one of/ },
    { flags: ['--premises-licence-no', ' '], error: /--premises-licence-no is required/ },
    { flags: ['--address='], error: /--address is required/ },
    { flags: ['--tin', ' '], error: /--tin is required/ },
    { flags: ['--tin', 'X'.repeat(41)], error: /Too big/ },
    { flags: ['--tin', 'TIN-EXAMPLE-002', '--clear-tin'], error: /Use either/ },
    { flags: ['--legal-name', 'Different Pharmacy'], error: /Unknown option/ },
  ])('rejects invalid flags $flags without writing a licence', ({ flags, error }) => {
    expect(update(flags)).toMatchObject({ code: 1, err: expect.stringMatching(error) });
    expect(existsSync(output)).toBe(false);
  });

  it('refuses to reissue a licence with the wrong signing key', () => {
    writeFileSync(secret, generateKeyPair().secretKeyHex, { mode: 0o600 });
    const result = update(['--address', '2 Example Road']);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/Licence file is not valid/);
    expect(existsSync(output)).toBe(false);
  });

  it('refuses to reissue a licence whose signed contents were edited', () => {
    writeFileSync(source, JSON.stringify({ ...licence, seats: licence.seats + 1 }));
    const result = update(['--address', '2 Example Road']);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/The licence has been changed or its signature is wrong/);
    expect(existsSync(output)).toBe(false);
  });
});

describe('sign-activation for a further device of a cloud-sync licence (#88)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dawa-licence-pair-'));
  const kp = generateDeviceKeyPair(); // the vendor's signing key (test only)
  const secret = join(dir, 'secret.hex');
  writeFileSync(secret, kp.secretKeyHex);
  const issued = join(dir, 'licence.json');
  const one = join(dir, 'licence.1.json');

  const requestFor = (deviceId: string, key: { secretKeyHex: string }, joinProof?: string) =>
    createActivationRequestCode(
      {
        deviceId,
        secretKeyHex: key.secretKeyHex,
        fingerprintHash: computeFingerprintHash([deviceId]),
      },
      {
        licenceId: (JSON.parse(readFileSync(issued, 'utf8')) as { licenceId: string }).licenceId,
        nowMs: NOW,
        nonceHex: '2222222222222222',
        ...(joinProof ? { joinProof } : {}),
      },
    );
  const run = async (args: string[], relay?: (body: unknown) => Response) => {
    const out: string[] = [];
    const err: string[] = [];
    const asked: unknown[] = [];
    const code = await runCliAsync(args, {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      nowMs: NOW,
      env: {},
      fetch: async (r) => {
        const body: unknown = await r.json();
        asked.push(body);
        return relay ? relay(body) : new Response('{}', { status: 404 });
      },
    });
    return { code, out: out.join('\n'), err: err.join('\n'), asked };
  };

  it('signs only a device the relay saw claim a code; the first PC needs no code', async () => {
    expect(
      cli([
        'issue',
        '--key',
        secret,
        '--type',
        'perpetual',
        '--legal-name',
        'SIM TEST LTD',
        '--trading-name',
        'Sim Test',
        '--premises-licence-no',
        'NDA/SIM/1',
        '--address',
        'Kampala',
        '--profile',
        'drug_shop',
        '--seats',
        '3',
        '--features',
        'pos,cloud-sync',
        '--out',
        issued,
      ]).err,
    ).toBe('');
    // The pharmacy's first computer: no code, no check.
    const pc = generateDeviceKeyPair();
    const first = await run([
      'sign-activation',
      '--key',
      secret,
      '--licence',
      issued,
      '--request',
      requestFor('dev-pc', pc),
      '--out',
      one,
    ]);
    expect(first.code).toBe(0);
    expect(first.asked).toEqual([]);

    const phone = generateDeviceKeyPair();
    const proof = 'ab'.repeat(32);
    const signPhone = (request: string, extra: string[] = []) => [
      'sign-activation',
      '--key',
      secret,
      '--licence',
      one,
      '--request',
      request,
      '--out',
      join(dir, 'licence.2.json'),
      ...extra,
    ];

    // No proof in the request: refused, with what to do.
    const bare = await run(signPhone(requestFor('dev-phone', phone)));
    expect(bare.code).toBe(1);
    expect(bare.err).toMatch(/did not join with the pharmacy's code/);
    // A proof, but the relay has no such claim (a photo + a made-up request): refused.
    const unclaimed = await run(
      signPhone(requestFor('dev-phone', phone, proof), ['--relay', 'https://relay.test']),
    );
    expect(unclaimed.code).toBe(1);
    expect(unclaimed.err).toMatch(/Do not sign it/);
    expect(unclaimed.asked).toEqual([
      {
        licenceId: expect.any(String),
        deviceId: 'dev-phone',
        pubKey: expect.stringMatching(/^[0-9a-f]{64}$/),
        join: proof,
      },
    ]);
    // The sync form (no relay check at all) refuses rather than skipping it.
    expect(cli(signPhone(requestFor('dev-phone', phone, proof))).code).toBe(1);
    // The relay confirms: signed.
    const ok = await run(
      signPhone(requestFor('dev-phone', phone, proof), ['--relay', 'https://relay.test']),
      () => new Response(JSON.stringify({ claimed: true, used: false }), { status: 200 }),
    );
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/Activated dev-phone/);
    // The owner confirmed by phone (a device set up without a code): signed, with a warning.
    const other = generateDeviceKeyPair();
    const confirmed = await run(signPhone(requestFor('dev-pc-2', other), ['--no-pairing-check']));
    expect(confirmed.code).toBe(0);
    expect(confirmed.err).toMatch(/WITHOUT the pairing check/);
  });

  it('a request with a new key for a listed device is refused unless --replace-device-key (MUST-B)', async () => {
    // The licence lists only dev-pc (the moment the owner adds a first phone). The PC's device id is
    // in every pairing code: a photo of it plus a request signed by another key must not take the
    // PC's seat.
    const thief = generateDeviceKeyPair();
    const swap = (extra: string[] = []) => [
      'sign-activation',
      '--key',
      secret,
      '--licence',
      one,
      '--request',
      requestFor('dev-pc', thief),
      '--out',
      join(dir, 'licence.swap.json'),
      ...extra,
    ];
    const refused = await run(swap());
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/ANOTHER key.*REPLACE its key/);
    expect(refused.asked).toEqual([]);
    expect(existsSync(join(dir, 'licence.swap.json'))).toBe(false);
    // Neither the pairing override nor the sync form gets around it.
    expect((await run(swap(['--no-pairing-check']))).code).toBe(1);
    expect(cli(swap()).code).toBe(1);
    // Explicitly, after the owner confirmed a reinstall: signed, with a loud warning.
    const replaced = await run(swap(['--replace-device-key']));
    expect(replaced.code).toBe(0);
    expect(replaced.err).toMatch(/REPLACES the key of dev-pc/);
  });

  it('a code someone else also tried is not signed without the owner (MUST-C), and the relay must be https', async () => {
    const phone = generateDeviceKeyPair();
    const args = (relay: string, extra: string[] = []) => [
      'sign-activation',
      '--key',
      secret,
      '--licence',
      one,
      '--request',
      requestFor('dev-phone-2', phone, 'cd'.repeat(32)),
      '--relay',
      relay,
      '--out',
      join(dir, 'licence.contested.json'),
      ...extra,
    ];
    const contested = await run(
      args('https://relay.test'),
      () =>
        new Response(JSON.stringify({ claimed: true, used: false, refused: 2 }), { status: 200 }),
    );
    expect(contested.code).toBe(1);
    expect(contested.err).toMatch(/contested: 2 other device\(s\) tried it/);
    expect(contested.err).toMatch(/dev-phone-2/);
    expect(contested.err).toMatch(/change the pharmacy's sync key/);
    const contestedAnswer = () =>
      new Response(JSON.stringify({ claimed: true, used: false, refused: 2 }), { status: 200 });
    // --no-pairing-check is only for a device without a code: it does not skip this check.
    const skipped = await run(args('https://relay.test', ['--no-pairing-check']), contestedAnswer);
    expect(skipped.code).toBe(1);
    expect(skipped.err).toMatch(/joined with a code|contested/);
    // The owner confirmed by phone: the explicit override, with a warning.
    const accepted = await run(
      args('https://relay.test', ['--accept-contested-code']),
      contestedAnswer,
    );
    expect(accepted.code).toBe(0);
    expect(accepted.err).toMatch(/WARNING: signing dev-phone-2 although its code was contested/);
    // A plain-http relay is refused before anything is sent.
    const http = await run(args('http://relay.test'));
    expect(http.code).toBe(1);
    expect(http.err).toMatch(/https/);
    expect(http.asked).toEqual([]);
  });

  it("removing a device from a cloud-sync licence binds its key to the relay's last op, and says to rekey", async () => {
    const out = join(dir, 'licence.removed.json');
    const head = { seq: 7, hash: 'ab'.repeat(32) };
    let posts = 0;
    const r = await run(
      [
        'remove-device',
        '--key',
        secret,
        '--licence',
        one,
        '--device-id',
        'dev-pc',
        '--relay',
        'https://relay.test',
        '--out',
        out,
      ],
      (body) => {
        posts += 1;
        const removed = (body as { removed?: Array<{ lastSeq: number; lastHash: string }> })
          .removed;
        const stated = removed?.[0];
        // The relay holds dev-pc up to seq 7: anything else is answered with its head.
        return stated && stated.lastSeq === head.seq && stated.lastHash === head.hash
          ? new Response(JSON.stringify({ revision: 3 }), { status: 200 })
          : new Response(
              JSON.stringify({ error: { code: 'removal_bound', device: 'dev-pc', ...head } }),
              { status: 409 },
            );
      },
    );
    expect(r.code).toBe(0);
    expect(posts).toBe(2);
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      devices: unknown[];
      removed: Array<{ deviceId: string; lastSeq: number; lastHash: string }>;
    };
    expect(written.devices).toEqual([]);
    expect(written.removed).toMatchObject([
      { deviceId: 'dev-pc', lastSeq: 7, lastHash: head.hash },
    ]);
    expect(r.err).toMatch(/dev-pc still holds the pharmacy's sync key/);
    expect(r.err).toMatch(/change the pharmacy's sync key \(rekey\)/);
  });

  it('a relay holding another licence of that revision: nothing written, start from the current one', async () => {
    const out = join(dir, 'licence.conflict.json');
    for (const code of ['revision_conflict', 'stale_revision']) {
      const r = await run(
        [
          'remove-device',
          '--key',
          secret,
          '--licence',
          one,
          '--device-id',
          'dev-pc',
          '--relay',
          'https://relay.test',
          '--out',
          out,
        ],
        () => new Response(JSON.stringify({ error: { code, revision: 4 } }), { status: 409 }),
      );
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/already holds revision 4/);
      expect(r.err).toMatch(/Start from the current licence/);
      expect(existsSync(out)).toBe(false);
    }
  });

  it('without a relay a cloud-sync removal is refused, unless --no-relay-bound (warned, unbounded)', async () => {
    const out = join(dir, 'licence.removed2.json');
    const args = [
      'remove-device',
      '--key',
      secret,
      '--licence',
      one,
      '--device-id',
      'dev-pc',
      '--out',
      out,
    ];
    const refused = await run(args);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/--relay/);
    expect(existsSync(out)).toBe(false);
    const offline = await run([...args, '--no-relay-bound']);
    expect(offline.code).toBe(0);
    expect(offline.err).toMatch(/WITHOUT a bound/);
    expect(offline.err).toMatch(/rekey/);
    expect(
      (JSON.parse(readFileSync(out, 'utf8')) as { removed?: unknown }).removed,
    ).toBeUndefined();
  });
});
