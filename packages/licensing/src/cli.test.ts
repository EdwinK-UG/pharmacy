import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from './cli-main.js';
import {
  computeFingerprintHash,
  createActivationRequestCode,
  generateDeviceKeyPair,
} from './index.js';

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
      'TITANIUM TEST LIMITED',
      '--trading-name',
      'Titanium Test',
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
    expect(
      cli([
        'remove-device',
        '--key',
        secret,
        '--licence',
        activated,
        '--device-id',
        'dev-pc-1',
        '--out',
        removed,
      ]).code,
    ).toBe(0);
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
