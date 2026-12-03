#!/usr/bin/env node
/**
 * Helpers for the "Publish public installer" workflow (.github/workflows/publish-installer.yml, S3).
 *
 *   node scripts/publish-installer.mjs check-keys
 *       Prints the normalised, comma-joined key list (stdout) and fails unless LICENCE_PUBLIC_KEYS holds at least one REAL licence public key: the public
 *       installer must be activatable with real licences, so it is never the ephemeral-key smoke
 *       build and never trusts the test key.
 *   node scripts/publish-installer.mjs prepare --installer <file.exe> --commit <sha> --out <dir>
 *       Copies the installer to <dir>/DawaTill-Setup-<version>.exe and <dir>/DawaTill-Setup-latest.exe
 *       and writes <dir>/latest.json { version, file, sha256, size, builtAt, commit }. The version is
 *       the desktop app's version (tauri.conf.json) and must appear in the installer's file name.
 *
 * The files are then uploaded to R2 by the workflow (versioned file, latest file, latest.json LAST,
 * so latest.json never points at a file that is not there yet).
 *
 *   node scripts/publish-installer.mjs decide --published latest.json --version V [--republish true]
 *       Prints publish=true|false: a version that is already published is not overwritten.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Same value as TEST_PUBLIC_KEY_HEX in packages/licensing (kept literal: this script runs before any build). */
export const TEST_PUBLIC_KEY_HEX =
  '9a0b6abf5f427687c60dff8357e776e02387ec3b716f689a7754998bc6647271';

const HEX64 = /^[0-9a-f]{64}$/;

/** The licence public keys for the public installer, or throws a plain-English reason. */
export function assertRealPublicKeys(text) {
  const keys = (text ?? '')
    .split(/[\s,]+/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  if (keys.length === 0) {
    throw new Error(
      'The repository variable LICENCE_PUBLIC_KEYS is empty. The public installer must trust the REAL ' +
        'licence public key(s), otherwise nobody can activate it. Set it under Settings, Secrets and ' +
        'variables, Actions, Variables (docs/pilot/RUNBOOK.md 1.2). Refusing to publish.',
    );
  }
  for (const k of keys) {
    if (!HEX64.test(k)) {
      throw new Error(
        `A licence public key must be 64 lowercase hex characters (got "${k.slice(0, 12)}...").`,
      );
    }
    if (k === TEST_PUBLIC_KEY_HEX) {
      throw new Error(
        'LICENCE_PUBLIC_KEYS contains the TEST key. Remove it: this is a real installer.',
      );
    }
  }
  return [...new Set(keys)];
}

/**
 * Never silently replace a published version with a different build: Tauri/NSIS builds are not
 * byte-reproducible, so "0.2.0" would mean several different files over time. A version that is
 * already published is left alone unless this run asked to republish. `published` is the parsed
 * latest.json on the download address, or null when it could not be read (first publish).
 */
export function shouldPublish(published, version, republish = false) {
  if (!published || typeof published !== 'object') {
    return { publish: true, reason: 'nothing is published yet (or latest.json could not be read)' };
  }
  if (published.version !== version) {
    return {
      publish: true,
      reason: `a new version: ${String(published.version)} is published, this build is ${version}`,
    };
  }
  if (republish) {
    return {
      publish: true,
      reason: `version ${version} is already published; republishing as asked`,
    };
  }
  return {
    publish: false,
    reason:
      `version ${version} is already published. Bump the app version in all four places ` +
      '(docs/pilot/RUNBOOK.md 1.3) to publish a new build, or run the workflow with "republish" ticked.',
  };
}

export function releaseNames(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Not a plain version number: "${version}"`);
  return {
    versioned: `DawaTill-Setup-${version}.exe`,
    latest: 'DawaTill-Setup-latest.exe',
    manifest: 'latest.json',
  };
}

export function buildManifest({ version, file, sha256, size, builtAt, commit }) {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('sha256 must be 64 lowercase hex characters');
  if (!Number.isInteger(size) || size <= 0) throw new Error('size must be a positive whole number');
  if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error('commit must be a git sha');
  return { version, file, sha256, size, builtAt, commit };
}

export function sha256OfFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Copies the installer under its two public names and writes latest.json. Returns the manifest. */
export function prepare({
  installer,
  version,
  commit,
  outDir,
  builtAt = new Date().toISOString(),
}) {
  const names = releaseNames(version);
  if (!basename(installer).includes(version)) {
    throw new Error(
      `The installer "${basename(installer)}" does not carry the app version ${version}: the version ` +
        'numbers in tauri.conf.json, Cargo.toml and the build disagree (pnpm test:scripts checks them).',
    );
  }
  mkdirSync(outDir, { recursive: true });
  copyFileSync(installer, join(outDir, names.versioned));
  copyFileSync(installer, join(outDir, names.latest));
  const manifest = buildManifest({
    version,
    file: names.versioned,
    sha256: sha256OfFile(installer),
    size: statSync(installer).size,
    builtAt,
    commit,
  });
  writeFileSync(join(outDir, names.manifest), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function arg(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === 'check-keys') {
    const keys = assertRealPublicKeys(process.env['LICENCE_PUBLIC_KEYS']);
    console.error(`OK: ${String(keys.length)} real licence public key(s).`);
    // One function decides the list: the workflow uses exactly this comma-joined form.
    console.log(keys.join(','));
    return;
  }
  if (cmd === 'decide') {
    const publishedFile = arg(args, '--published');
    const version = arg(args, '--version');
    if (!version) throw new Error('usage: decide --published FILE --version V [--republish true]');
    let published = null;
    try {
      published = publishedFile ? JSON.parse(readFileSync(publishedFile, 'utf8')) : null;
    } catch {
      published = null;
    }
    const d = shouldPublish(published, version, arg(args, '--republish') === 'true');
    console.log(`publish=${String(d.publish)}`);
    console.error(d.reason);
    return;
  }
  if (cmd === 'prepare') {
    const installer = arg(args, '--installer');
    const commit = arg(args, '--commit');
    const outDir = arg(args, '--out');
    if (!installer || !commit || !outDir)
      throw new Error('usage: prepare --installer F --commit SHA --out DIR');
    const version = JSON.parse(
      readFileSync(join(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'),
    ).version;
    const m = prepare({ installer, version, commit, outDir });
    console.log(JSON.stringify(m, null, 2));
    return;
  }
  throw new Error(
    'usage: publish-installer.mjs check-keys | prepare --installer F --commit SHA --out DIR',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`[publish-installer] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
