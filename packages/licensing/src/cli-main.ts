import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  activateDevice,
  ActivationError,
  decodeLicenceInput,
  encodeLicenceCode,
  activationKind,
  CLOUD_SYNC_LICENCE_FEATURE,
  parseActivationRequestCode,
  pairingCheckNeeded,
  removeDevice,
  reissue,
} from './activation.js';
import { brandPackHash, parseBrandPack } from './brand.js';
import { CLOUD_READING_FEATURE, DEFAULT_FEATURES, issueLicence } from './issue.js';
import { generateKeyPair, isHex32, publicKeyFromSecret } from './keys.js';
import { LICENCE_PROFILES, verifyLicence, type Licence, type LicenceProfile } from './licence.js';
import { normaliseRemovalCode } from './removal-notice.js';
import { evaluateLicence } from './status.js';
import { fetchPendingRemovals, issuePendingRemoval } from './vendor-queue.js';

/**
 * Offline licence issuer (Phase 1; the Cloudflare licensing service is Phase 3, PLAN §14.4).
 * The SECRET signing key is read from a file outside the repository (or `DAWA_LICENCE_SECRET_KEY`
 * in CI). `keygen` refuses to write a secret key inside a git working tree so a key can never be
 * committed by accident.
 */
export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Overridable for tests. */
  nowMs?: number;
  env?: Record<string, string | undefined>;
  /** For `runCliAsync`'s relay check (default: global fetch). */
  fetch?: (request: Request) => Promise<Response>;
}

/** Set by `runCliAsync` once the relay confirmed the pairing for this request. */
const PAIRING_CHECKED = Symbol('pairingChecked');
type CheckedIo = CliIo & { [PAIRING_CHECKED]?: string };

const USAGE = `dawa-licence <command> [options]

  keygen           --out <dir>                       Create a signing key pair (keep the secret OFFLINE)
  issue            --key <secret-file> --type perpetual|subscription --legal-name <s>
                   --trading-name <s> --premises-licence-no <s> --address <s> [--tin <s>]
                   --profile <${LICENCE_PROFILES.join('|')}> --seats <n> [--branches <n>]
                   [--maintenance-until YYYY-MM-DD | --valid-until YYYY-MM-DD]
                   [--brand <brand-pack.json>] [--no-attribution]
                   [--features a,b,c] [--cloud-reading] --out <file>
  verify           --pub <public-key-or-file> <licence-file-or-code>
  sign-activation  --key <secret-file> --licence <file> --request <code-or-file> --out <file>
                   [--relay <https-url>] [--no-pairing-check] [--accept-contested-code]
                   [--replace-device-key]
                   A further device of a cloud-sync licence is signed only when the relay confirms
                   that this device, with this key, scanned a live code the owner showed
                   (--relay, or DAWA_SYNC_RELAY). --no-pairing-check skips that, for a device set up
                   without a code: only after confirming with the owner by phone. A code that other
                   devices also tried is refused unless --accept-contested-code (owner confirmed
                   by phone; then rekey). A request for a
                   device id the licence lists with ANOTHER key is refused unless
                   --replace-device-key (it hands that device's seat to the new key).
  remove-device    --key <secret-file> --licence <file> --device-id <id> --out <file>
                   [--relay <https-url>] [--no-relay-bound]
                   On a cloud-sync licence the revision records the device's last op the relay
                   holds (tills refuse its key's ops beyond it) and is posted to the relay.
  renew            --key <secret-file> --licence <file> [--maintenance-until D | --valid-until D] --out <file>
  update-details   --key <secret-file> --licence <file> --out <file>
                   [--premises-licence-no <s>] [--address <s>] [--tin <s> | --clear-tin]
                   Supply at least one detail; omitted details keep their current values.
  pending-removals --key <secret-file> [--relay <https-url>]
                   Lists the devices owners removed in the app whose seat is not freed yet (kept 30
                   days), each with the removal code the owner reads out.
  pending-removals --key <secret-file> --code <XXXX-XXXX> --licence <file> --out <file>
                   [--relay <https-url>]
                   Re-signs YOUR last licence of that pharmacy (--licence) without the device,
                   bounded at the owner's removal, only if the relay holds exactly that licence;
                   hands it to the relay and writes it. The tills install it by themselves.

The secret key comes only from a file (--key) or the DAWA_LICENCE_SECRET_KEY environment
variable; a key typed on the command line is refused (it would stay in the shell history).`;

function insideGitTree(dir: string): boolean {
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(join(cur, '.git'))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function readHexKey(spec: string | undefined, env: CliIo['env'], what: string): string {
  const fromEnv = what === 'secret' ? env?.['DAWA_LICENCE_SECRET_KEY'] : undefined;
  // A secret key is read from a FILE or from the environment, never from the command line: an
  // argument lands in the shell history and in the process list for every user on the machine.
  if (what === 'secret' && spec && !existsSync(spec)) {
    throw new Error(
      isHex32(spec.trim())
        ? 'Do not type the secret key on the command line (it stays in the shell history). Put it in a file and pass the file with --key, or set DAWA_LICENCE_SECRET_KEY'
        : `Secret key file not found: ${spec}`,
    );
  }
  const raw = spec ? (existsSync(spec) ? readFileSync(spec, 'utf8') : spec) : fromEnv;
  const hex = raw?.trim();
  if (!hex || !isHex32(hex)) {
    throw new Error(
      `Missing or invalid ${what} key (expected 64 hex characters, or a file holding it)`,
    );
  }
  return hex;
}

function readTextOrFile(spec: string): string {
  return existsSync(spec) ? readFileSync(spec, 'utf8') : spec;
}

function required(values: Record<string, unknown>, name: string): string {
  const v = values[name];
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`--${name} is required`);
  return v.trim();
}

function writeOut(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, text, mode === undefined ? undefined : { mode });
}

function loadLicenceFile(path: string, publicKeyHex: string): Licence {
  const v = verifyLicence(decodeLicenceInput(readFileSync(path, 'utf8')), [publicKeyHex]);
  if (!v.ok) throw new Error(`Licence file is not valid: ${v.detail}`);
  return v.licence;
}

export function runCli(argv: readonly string[], io: CliIo | CheckedIo): number {
  const nowMs = io.nowMs ?? Date.now();
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'keygen': {
        const { values } = parseArgs({ args: rest, options: { out: { type: 'string' } } });
        const out = required(values, 'out');
        if (insideGitTree(out)) {
          throw new Error(
            'Refusing to write a signing key inside a git working tree. Choose a folder outside the repository.',
          );
        }
        const kp = generateKeyPair();
        const secretPath = join(out, 'licence-signing.secret.hex');
        if (existsSync(secretPath))
          throw new Error(`${secretPath} already exists; not overwriting`);
        writeOut(secretPath, `${kp.secretKeyHex}\n`, 0o600);
        writeOut(join(out, 'licence-signing.public.hex'), `${kp.publicKeyHex}\n`);
        io.out(`Public key (embed in the app build as VITE_LICENCE_PUBKEYS):\n${kp.publicKeyHex}`);
        io.out(
          `Secret key written to ${secretPath}. Keep it offline and back it up. Never commit it.`,
        );
        return 0;
      }
      case 'issue': {
        const { values } = parseArgs({
          args: rest,
          options: {
            key: { type: 'string' },
            type: { type: 'string' },
            'legal-name': { type: 'string' },
            'trading-name': { type: 'string' },
            'premises-licence-no': { type: 'string' },
            address: { type: 'string' },
            tin: { type: 'string' },
            profile: { type: 'string' },
            seats: { type: 'string' },
            branches: { type: 'string' },
            'maintenance-until': { type: 'string' },
            'valid-until': { type: 'string' },
            brand: { type: 'string' },
            'no-attribution': { type: 'boolean' },
            'cloud-reading': { type: 'boolean' },
            features: { type: 'string' },
            out: { type: 'string' },
          },
        });
        if (values['no-attribution']) {
          // Owner decision 2026-12-02 (Q14): every client build shows "Powered by DawaTill" by default.
          io.err(
            'WARNING: --no-attribution hides "Powered by DawaTill" for this pharmacy only. Every client ' +
              'build shows it by default; whether removal is ever offered is an open decision (docs/QUESTIONS.md Q14).',
          );
        }
        const secret = readHexKey(values.key, io.env, 'secret');
        const type = required(values, 'type');
        if (type !== 'perpetual' && type !== 'subscription') {
          throw new Error('--type must be perpetual or subscription');
        }
        const profile = required(values, 'profile') as LicenceProfile;
        if (!LICENCE_PROFILES.includes(profile)) throw new Error('Unknown --profile');
        const brandPath = values.brand;
        // Features: the defaults, or an explicit comma list; `--cloud-reading` adds the paid
        // "DawaTill Plus" cloud reading feature on top of either (ADR-022).
        const features = (
          values.features
            ? values.features
                .split(',')
                .map((f) => f.trim())
                .filter((f) => f !== '')
            : [...DEFAULT_FEATURES]
        ).concat(values['cloud-reading'] ? [CLOUD_READING_FEATURE] : []);
        const licence = issueLicence(
          {
            type,
            tenant: {
              legalName: required(values, 'legal-name'),
              tradingName: required(values, 'trading-name'),
              premisesLicenceNo: required(values, 'premises-licence-no'),
              address: required(values, 'address'),
              // The TIN is optional: omitted means null and nothing prints (PLAN §3.1).
              tin: values.tin?.trim() ? values.tin.trim() : null,
            },
            licenceProfile: profile,
            features: [...new Set(features)],
            seats: Number(required(values, 'seats')),
            ...(values.branches ? { branches: Number(values.branches) } : {}),
            ...(values['maintenance-until']
              ? { maintenanceUntil: values['maintenance-until'] }
              : {}),
            ...(values['valid-until'] ? { validUntil: values['valid-until'] } : {}),
            ...(brandPath
              ? {
                  brandPackHash: brandPackHash(
                    parseBrandPack(JSON.parse(readFileSync(brandPath, 'utf8')) as unknown),
                  ),
                }
              : {}),
            showAttribution: !values['no-attribution'],
            nowMs,
          },
          secret,
        );
        writeOut(required(values, 'out'), `${JSON.stringify(licence, null, 2)}\n`);
        io.out(`Issued ${licence.licenceId} (${licence.type}) to ${licence.tenant.legalName}.`);
        return 0;
      }
      case 'verify': {
        const { values, positionals } = parseArgs({
          args: rest,
          options: { pub: { type: 'string' }, device: { type: 'string' } },
          allowPositionals: true,
        });
        const pub = readHexKey(values.pub, io.env, 'public');
        const input = positionals[0];
        if (!input) throw new Error('Give a licence file or DAWA-LIC code');
        const verification = verifyLicence(decodeLicenceInput(readTextOrFile(input)), [pub]);
        const status = evaluateLicence({
          verification,
          nowMs,
          ...(values.device ? { deviceId: values.device } : {}),
        });
        io.out(JSON.stringify(status, null, 2));
        return verification.ok && status.canSell ? 0 : 1;
      }
      case 'sign-activation': {
        const { values } = parseArgs({
          args: rest,
          options: {
            key: { type: 'string' },
            licence: { type: 'string' },
            request: { type: 'string' },
            out: { type: 'string' },
            relay: { type: 'string' },
            'no-pairing-check': { type: 'boolean' },
            'accept-contested-code': { type: 'boolean' },
            'replace-device-key': { type: 'boolean' },
          },
        });
        const secret = readHexKey(values.key, io.env, 'secret');
        const pub = publicKeyFromSecret(secret);
        const licence = loadLicenceFile(required(values, 'licence'), pub);
        const request = parseActivationRequestCode(readTextOrFile(required(values, 'request')));
        if (activationKind(licence, request) === 'replace') {
          // A device id is not secret (it is in every pairing code): a request with a new key for a
          // listed id would hand that device's seat, and on cloud sync its data, to the new key.
          if (!values['replace-device-key']) {
            throw new Error(
              `${request.deviceId} is already on this licence with ANOTHER key. Signing this would REPLACE its key and give its seat to whoever made this request. Only if the owner confirmed by phone that ${request.deviceId} was reinstalled, pass --replace-device-key${licence.features.includes(CLOUD_SYNC_LICENCE_FEATURE) ? ", and have the owner change the pharmacy's sync key afterwards" : ''}.`,
            );
          }
          io.err(
            `WARNING: this REPLACES the key of ${request.deviceId}. The old key stops working with the next licence. Make sure the owner confirmed it by phone.`,
          );
        } else if (pairingCheckNeeded(licence, request)) {
          if (values['no-pairing-check'] && request.join) {
            throw new Error(
              `${request.deviceId} joined with a code: it is checked with the relay, not skipped (--no-pairing-check is only for a device set up without a code).`,
            );
          }
          if (values['no-pairing-check']) {
            io.err(
              `Warning: ${request.deviceId} signed WITHOUT the pairing check. Only do this after the owner confirmed by phone that they are adding this device.`,
            );
          } else if ((io as CheckedIo)[PAIRING_CHECKED] !== request.pubKey) {
            throw new Error(
              'This device must be checked with the relay first: run `dawa-licence sign-activation` with --relay (it asks the relay before signing).',
            );
          }
        }
        const next = activateDevice(licence, request, secret, { nowMs, signerPublicKeyHex: pub });
        writeOut(required(values, 'out'), `${JSON.stringify(next, null, 2)}\n`);
        io.out(
          `Activated ${request.deviceId} on ${next.licenceId} (${String(next.devices.length)}/${String(next.seats)} seats). Send the file, or this code:`,
        );
        io.out(encodeLicenceCode(next));
        return 0;
      }
      case 'remove-device': {
        const { values } = parseArgs({
          args: rest,
          options: {
            key: { type: 'string' },
            licence: { type: 'string' },
            'device-id': { type: 'string' },
            out: { type: 'string' },
            relay: { type: 'string' },
            'no-relay-bound': { type: 'boolean' },
          },
        });
        const secret = readHexKey(values.key, io.env, 'secret');
        const licence = loadLicenceFile(required(values, 'licence'), publicKeyFromSecret(secret));
        if (licence.features.includes(CLOUD_SYNC_LICENCE_FEATURE) && !values['no-relay-bound']) {
          // The bound comes from the relay and the revision is posted there: runCliAsync does it.
          throw new Error(
            "On a cloud-sync licence, remove-device asks the relay for the device's last op and posts the revision: pass --relay <https-url> (or set DAWA_SYNC_RELAY). Without internet, --no-relay-bound signs it unbounded (the removed key then verifies its ops at any seq until a rekey).",
          );
        }
        if (values['no-relay-bound'] && licence.features.includes(CLOUD_SYNC_LICENCE_FEATURE)) {
          io.err(
            "WARNING: removed WITHOUT a bound: the tills will accept that device's ops at any seq until the owner changes the sync key.",
          );
        }
        const next = removeDevice(licence, required(values, 'device-id'), secret, nowMs);
        writeOut(required(values, 'out'), `${JSON.stringify(next, null, 2)}\n`);
        io.out(
          `Removed device; ${String(next.devices.length)}/${String(next.seats)} seats in use.`,
        );
        if (licence.features.includes(CLOUD_SYNC_LICENCE_FEATURE)) {
          // The removed device still holds the pharmacy's sync key; only the relay keeps it out
          // until a rekey (ADR-026 threat model).
          io.err(
            `WARNING: ${required(values, 'device-id')} still holds the pharmacy's sync key. Post this revision to the relay at once, and have the owner change the pharmacy's sync key (rekey) — always for a lost, stolen or replaced device.`,
          );
        }
        return 0;
      }
      case 'renew': {
        const { values } = parseArgs({
          args: rest,
          options: {
            key: { type: 'string' },
            licence: { type: 'string' },
            'maintenance-until': { type: 'string' },
            'valid-until': { type: 'string' },
            out: { type: 'string' },
          },
        });
        const secret = readHexKey(values.key, io.env, 'secret');
        const licence = loadLicenceFile(required(values, 'licence'), publicKeyFromSecret(secret));
        if (values['maintenance-until'] && licence.type !== 'perpetual') {
          throw new Error('--maintenance-until applies to perpetual licences only');
        }
        if (values['valid-until'] && licence.type !== 'subscription') {
          throw new Error('--valid-until applies to subscription licences only');
        }
        const next = reissue(
          licence,
          {
            ...(values['maintenance-until'] && licence.type === 'perpetual'
              ? { maintenanceUntil: values['maintenance-until'] }
              : {}),
            ...(values['valid-until'] && licence.type === 'subscription'
              ? { validUntil: values['valid-until'] }
              : {}),
          },
          secret,
          nowMs,
        );
        writeOut(required(values, 'out'), `${JSON.stringify(next, null, 2)}\n`);
        io.out(`Renewed ${next.licenceId} to revision ${String(next.revision)}.`);
        return 0;
      }
      case 'update-details': {
        const { values } = parseArgs({
          args: rest,
          options: {
            key: { type: 'string' },
            licence: { type: 'string' },
            'premises-licence-no': { type: 'string' },
            address: { type: 'string' },
            tin: { type: 'string' },
            'clear-tin': { type: 'boolean' },
            out: { type: 'string' },
          },
        });
        if (values.tin !== undefined && values['clear-tin']) {
          throw new Error('Use either --tin or --clear-tin');
        }
        if (
          values['premises-licence-no'] === undefined &&
          values.address === undefined &&
          values.tin === undefined &&
          !values['clear-tin']
        ) {
          throw new Error(
            'Supply at least one of --premises-licence-no, --address, --tin or --clear-tin',
          );
        }
        const secret = readHexKey(values.key, io.env, 'secret');
        const licence = loadLicenceFile(required(values, 'licence'), publicKeyFromSecret(secret));
        const out = required(values, 'out');
        const tenant = { ...licence.tenant };
        if (values['premises-licence-no'] !== undefined) {
          tenant.premisesLicenceNo = required(values, 'premises-licence-no');
        }
        if (values.address !== undefined) tenant.address = required(values, 'address');
        if (values.tin !== undefined) tenant.tin = required(values, 'tin');
        if (values['clear-tin']) tenant.tin = null;
        const next = reissue(licence, { tenant }, secret, nowMs);
        writeOut(out, `${JSON.stringify(next, null, 2)}\n`);
        io.out(`Updated details for ${next.licenceId} at revision ${String(next.revision)}.`);
        return 0;
      }
      default:
        io.err(USAGE);
        return command === undefined || command === 'help' || command === '--help' ? 0 : 2;
    }
  } catch (e) {
    io.err(
      e instanceof ActivationError || e instanceof Error ? `Error: ${e.message}` : 'Unknown error',
    );
    return 1;
  }
}

/**
 * `runCli`, plus the relay check `sign-activation` needs for a further device of a cloud-sync
 * licence (#88): the relay must confirm that this device, with this key, claimed a live pairing
 * code its activation request proves it scanned. Otherwise a photo of the code plus a made-up
 * activation request would get a stranger's device signed into the pharmacy.
 */
export async function runCliAsync(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'remove-device') return removeDeviceWithBound(argv, io);
  if (command === 'pending-removals') return pendingRemovals(argv, io);
  if (command !== 'sign-activation') return runCli(argv, io);
  let checked: string | undefined;
  try {
    const { values } = parseArgs({
      args: rest,
      options: {
        key: { type: 'string' },
        licence: { type: 'string' },
        request: { type: 'string' },
        out: { type: 'string' },
        relay: { type: 'string' },
        'no-pairing-check': { type: 'boolean' },
        'accept-contested-code': { type: 'boolean' },
        'replace-device-key': { type: 'boolean' },
      },
    });
    const secret = readHexKey(values.key, io.env, 'secret');
    const licence = loadLicenceFile(required(values, 'licence'), publicKeyFromSecret(secret));
    const request = parseActivationRequestCode(readTextOrFile(required(values, 'request')));
    // A request that carries a code is always checked with the relay; --no-pairing-check is only
    // for one without (runCli refuses the flag with a code).
    if (
      activationKind(licence, request) !== 'replace' &&
      pairingCheckNeeded(licence, request) &&
      (request.join !== undefined || !values['no-pairing-check'])
    ) {
      if (!request.join) {
        throw new Error(
          `${request.deviceId} did not join with the pharmacy's code, so nothing proves the owner is adding it. Ask the owner to show the code (More → Devices & sync → Add a phone or another computer, with internet) and scan it with this device, then send the new request. If the owner confirmed by phone that this device is theirs, pass --no-pairing-check.`,
        );
      }
      const relay = values.relay ?? io.env?.['DAWA_SYNC_RELAY'];
      if (!relay)
        throw new Error('--relay <url> (or DAWA_SYNC_RELAY) is needed for the pairing check');
      if (new URL(relay).protocol !== 'https:')
        throw new Error('--relay must be an https:// address');
      const doFetch = io.fetch ?? ((r: Request) => fetch(r));
      const res = await doFetch(
        new Request(new URL('/v1/sync/pairing/check', relay).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            licenceId: licence.licenceId,
            deviceId: request.deviceId,
            pubKey: request.pubKey,
            join: request.join,
          }),
        }),
      );
      const answer = res.ok
        ? ((await res.json()) as { claimed?: unknown; refused?: unknown })
        : null;
      if (answer?.claimed !== true) {
        throw new Error(
          res.status === 404 || res.ok
            ? `The relay has no record that ${request.deviceId}, with this key, scanned a live code of ${licence.licenceId}. Do not sign it: ask the owner to show a new code and scan it with this device.`
            : `The pairing check failed (HTTP ${String(res.status)}). Try again later.`,
        );
      }
      const refused = typeof answer.refused === 'number' ? answer.refused : 0;
      if (refused > 0) {
        // The owner's PC warned about this code too: whoever claimed it first may not be them.
        if (!values['accept-contested-code']) {
          throw new Error(
            `The code ${request.deviceId} used was contested: ${String(refused)} other device(s) tried it too, so someone else may have had it. Do not sign until the owner confirms by phone that ${request.deviceId} (shown on the new device's activation screen) is theirs; then pass --accept-contested-code, and have the owner change the pharmacy's sync key.`,
          );
        }
        io.err(
          `WARNING: signing ${request.deviceId} although its code was contested (${String(refused)} other device(s) tried it). Have the owner change the pharmacy's sync key.`,
        );
      }
      checked = request.pubKey;
    }
  } catch (e) {
    io.err(e instanceof Error ? `Error: ${e.message}` : 'Unknown error');
    return 1;
  }
  return runCli(argv, checked ? ({ ...io, [PAIRING_CHECKED]: checked } as CheckedIo) : io);
}

/** How often the CLI re-reads a removed device's head when it moved meanwhile. */
const BOUND_ATTEMPTS = 5;

/**
 * `remove-device` on a cloud-sync licence (ADR-026 threat model): the new revision records the
 * removed key with the last op the relay holds of that device (`removed: { lastSeq, lastHash }`),
 * so every till refuses that key's ops beyond it, whatever the relay does later. The CLI posts the
 * revision to the relay (`POST revision`): the relay answers 409 `removal_bound` with the device's
 * current head when the stated one is not it (and stops taking that device's pushes from then
 * on), and the CLI re-signs with that head. The file is written only once the relay took it.
 */
async function removeDeviceWithBound(argv: readonly string[], io: CliIo): Promise<number> {
  const nowMs = io.nowMs ?? Date.now();
  try {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        key: { type: 'string' },
        licence: { type: 'string' },
        'device-id': { type: 'string' },
        out: { type: 'string' },
        relay: { type: 'string' },
        'no-relay-bound': { type: 'boolean' },
      },
    });
    const secret = readHexKey(values.key, io.env, 'secret');
    const licence = loadLicenceFile(required(values, 'licence'), publicKeyFromSecret(secret));
    if (!licence.features.includes(CLOUD_SYNC_LICENCE_FEATURE) || values['no-relay-bound']) {
      return runCli(argv, io);
    }
    const deviceId = required(values, 'device-id');
    const relay = values.relay ?? io.env?.['DAWA_SYNC_RELAY'];
    if (!relay) {
      throw new Error(
        "On a cloud-sync licence, remove-device needs --relay <https-url> (or DAWA_SYNC_RELAY): the relay gives the device's last op and takes the revision. Without internet: --no-relay-bound.",
      );
    }
    if (new URL(relay).protocol !== 'https:')
      throw new Error('--relay must be an https:// address');
    const doFetch = io.fetch ?? ((r: Request) => fetch(r));
    let bound = { lastSeq: 0, lastHash: '' };
    for (let attempt = 0; attempt < BOUND_ATTEMPTS; attempt++) {
      const next = removeDevice(licence, deviceId, secret, nowMs, bound);
      const res = await doFetch(
        new Request(new URL('/v1/sync/revision', relay).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(next),
        }),
      );
      if (res.ok) {
        writeOut(required(values, 'out'), `${JSON.stringify(next, null, 2)}\n`);
        io.out(
          `Removed device ${deviceId} (its key verifies its ops up to seq ${String(bound.lastSeq)} only); ${String(next.devices.length)}/${String(next.seats)} seats in use. The relay has the new revision.`,
        );
        io.err(
          `WARNING: ${deviceId} still holds the pharmacy's sync key. Have the owner change the pharmacy's sync key (rekey) — always for a lost, stolen or replaced device.`,
        );
        io.err(
          'NOTE: this licence carries a removal bound. App builds older than the one that added it refuse such a licence (they stop syncing with "no longer on the licence"): every till must be updated before it installs this revision.',
        );
        return 0;
      }
      const body = (await res.json().catch(() => null)) as {
        error?: {
          code?: unknown;
          device?: unknown;
          seq?: unknown;
          hash?: unknown;
          revision?: unknown;
        };
      } | null;
      const e = body?.error;
      if (res.status === 409 && (e?.code === 'revision_conflict' || e?.code === 'stale_revision')) {
        throw new Error(
          `The relay already holds revision ${String(e.revision)} of this licence, newer than or different from the file given here. Start from the current licence (the owner's PC has it: Licence page), then run this again. Nothing was written.`,
        );
      }
      if (
        res.status === 409 &&
        e?.code === 'removal_bound' &&
        e.device === deviceId &&
        typeof e.seq === 'number' &&
        typeof e.hash === 'string'
      ) {
        bound = { lastSeq: e.seq, lastHash: e.hash };
        continue;
      }
      throw new Error(
        `The relay refused the revision (HTTP ${String(res.status)}). Nothing was written.${bound.lastSeq > 0 || attempt > 0 ? ` ${deviceId} stays paused on the relay for up to an hour: run this again now.` : ''}`,
      );
    }
    throw new Error(
      `${deviceId} kept moving on the relay (nothing was written). It is paused on the relay for up to an hour: run this again now. The other devices keep syncing.`,
    );
  } catch (e) {
    io.err(e instanceof Error ? `Error: ${e.message}` : 'Unknown error');
    return 1;
  }
}

/**
 * `pending-removals` (ADR-026, part b): the owners' removals the relay queued, checked here against
 * the vendor key (the relay is trusted for nothing). With `--code`, the licence of that pharmacy is
 * re-signed without the device, bounded at the owner's notice, and handed to the relay; the file is
 * written only once the relay took it. The seat is then free, and the queue entry clears.
 */
async function pendingRemovals(argv: readonly string[], io: CliIo): Promise<number> {
  const nowMs = io.nowMs ?? Date.now();
  try {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        key: { type: 'string' },
        relay: { type: 'string' },
        code: { type: 'string' },
        licence: { type: 'string' },
        out: { type: 'string' },
      },
    });
    const secret = readHexKey(values.key, io.env, 'secret');
    // The new revision is built only from the vendor's own last licence (#123 review M1).
    const own =
      values.code === undefined
        ? null
        : loadLicenceFile(required(values, 'licence'), publicKeyFromSecret(secret));
    const relay = values.relay ?? io.env?.['DAWA_SYNC_RELAY'];
    if (!relay) throw new Error('--relay <https-url> (or DAWA_SYNC_RELAY) is needed');
    if (new URL(relay).protocol !== 'https:')
      throw new Error('--relay must be an https:// address');
    const { removals, skipped } = await fetchPendingRemovals({
      relay,
      secretKeyHex: secret,
      nowMs,
      ...(io.fetch ? { fetch: io.fetch } : {}),
    });
    for (const s of skipped) {
      io.err(
        `Skipped ${s.tenant}${s.deviceId ? ` ${s.deviceId}` : ''}: ${s.why}. Not signed; check with the owner.`,
      );
    }
    if (values.code === undefined) {
      if (removals.length === 0) {
        io.out('No removals are waiting.');
        return 0;
      }
      for (const r of removals) {
        io.out(
          `${r.code}  ${r.licenceId}  ${r.tradingName}  ${r.deviceId}  ${r.reason}  by ${r.by}  ${new Date(r.removedAt).toISOString().slice(0, 10)}`,
        );
      }
      io.out(
        `${String(removals.length)} waiting. Free one: pending-removals --code <code> --out <file>`,
      );
      return 0;
    }
    const code = normaliseRemovalCode(values.code);
    if (!code) throw new Error('That is not a removal code (eight letters and digits, XXXX-XXXX)');
    const out = required(values, 'out');
    const matches = removals.filter((r) => r.code === code);
    if (matches.length > 1) {
      throw new Error(
        `${String(matches.length)} waiting removals have the code ${code}. Nothing was signed: free these with remove-device, with the owner on the phone.`,
      );
    }
    const match = matches[0];
    if (!match || !own) {
      throw new Error(
        `No waiting removal has the code ${code}. It may be freed already, older than 30 days, or mistyped: list them without --code.`,
      );
    }
    const next = await issuePendingRemoval({
      relay,
      secretKeyHex: secret,
      removal: match,
      own,
      nowMs,
      ...(io.fetch ? { fetch: io.fetch } : {}),
    });
    writeOut(out, `${JSON.stringify(next, null, 2)}\n`);
    io.out(
      `Freed the seat of ${match.deviceId} on ${next.licenceId} (revision ${String(next.revision)}, ${String(next.devices.length)}/${String(next.seats)} seats). The relay has it; the tills install it by themselves.`,
    );
    if (match.reason === 'lost') {
      io.err(
        `NOTE: ${match.deviceId} was lost or stolen and still holds the pharmacy's sync key: make sure the owner changed it.`,
      );
    }
    return 0;
  } catch (e) {
    io.err(e instanceof Error ? `Error: ${e.message}` : 'Unknown error');
    return 1;
  }
}
