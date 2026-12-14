#!/usr/bin/env node
/**
 * Helpers for the in-app update feeds (UPD1), used by .github/workflows/publish-installer.yml.
 *
 * Every brand pack (brand/<name>.json) has its OWN update channel:
 *   updates/<channel>/latest.json                       the feed the app checks (Tauri static JSON)
 *   updates/<channel>/<version>/<channel>-<version>-x64-setup.exe   the signed installer it points to
 * so a client brand's till only ever finds that brand's builds that trust the real licence keys.
 * The channel is the brand name, except for a brand whose real channel is kept outside the
 * repository (scripts/brand-identity.mjs, docs/pilot/BRAND_OVERRIDE.md): `prepare` takes it from
 * the build's environment, exactly as the app was compiled, and records it in update-meta.json.
 *
 *   list-brands [--only a,b]   JSON array of the brand names to build ("default" first)
 *   prepare --brand B --installer F --out DIR [--notes-dir DIR]
 *       Copies the built installer to DIR under its public name and writes DIR/update-meta.json
 *       { brand, channel, version, file, sha256, size, notes }.
 *   decide --published FILE|none --version V [--republish true]
 *       Prints publish=true|false. A version that is already in the feed is not overwritten unless
 *       "republish" is ticked, and a feed is NEVER moved back to an OLDER version.
 *   check-key --pubkey FILE --sig FILE
 *       Fails unless the signature was made by the private key that matches the PUBLIC key the apps
 *       trust (their key ids agree), so a wrong key pasted into the secret can never publish updates
 *       that no installed app would accept.
 *   check-launch --meta FILE --check FILE
 *       Fails unless the start-up check ran on THIS installer (publish-installer.yml, "Start-up check
 *       of the exact installer"): same brand, version and SHA-256, and it passed. --meta is an
 *       update-meta.json or the public installer's latest.json.
 *   check-launch-all --dir DIR
 *       The same for EVERY brand at once, before anything is uploaded: each update-<brand>/ folder
 *       under DIR (the downloaded update artifacts) must hold a start-up check that matches its
 *       update-meta.json. Fails when there is no such folder at all.
 *   check-gate --gate FILE --commit SHA
 *       Fails unless the update and start-up test (desktop-update-test.yml, the release gate) passed
 *       for this very commit.
 *   feed --meta FILE --sig FILE --base-url URL --out FILE
 *       Writes the feed (latest.json). The signature is the content of the `.sig` file made with the
 *       PRIVATE update key, in the upload job only.
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_UPDATE_BASE_URL,
  assertChannel,
  buildLatestJson,
} from '../apps/desktop/scripts/update-config.mjs';
import { resolveBrandIdentity } from './brand-identity.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Brand names from brand/*.json (the file name is the channel), "default" always first. */
export function brandNames(files, only = '') {
  const all = files
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length))
    .filter((n) => n !== '');
  const wanted = only
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chosen = wanted.length > 0 ? all.filter((n) => wanted.includes(n)) : all;
  for (const w of wanted) {
    if (!all.includes(w))
      throw new Error(`UPDATE_BRANDS names "${w}" but brand/${w}.json does not exist.`);
  }
  const unique = [...new Set(chosen.map(assertChannel))].sort();
  if (!unique.includes('default') && (wanted.length === 0 || wanted.includes('default'))) {
    throw new Error('brand/default.json is missing.');
  }
  return unique.includes('default')
    ? ['default', ...unique.filter((n) => n !== 'default')]
    : unique;
}

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** -1, 0 or 1; null if either is not a plain x.y.z version. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/**
 * `published` is the parsed feed on the download address, or null when there is none yet.
 * Never overwrite a published version unless asked, and never go backwards (an older version in the
 * feed would be ignored by every app anyway, and would hide the newer one).
 */
export function shouldPublishUpdate(published, version, republish = false) {
  if (!published || typeof published !== 'object' || !published.version) {
    return { publish: true, reason: 'nothing is published for this brand yet' };
  }
  const cmp = compareVersions(version, published.version);
  if (cmp === null) {
    return {
      publish: false,
      reason: `cannot compare "${version}" with "${String(published.version)}"`,
    };
  }
  if (cmp < 0) {
    return {
      publish: false,
      reason: `${String(published.version)} is already published and is NEWER than this build (${version}); a feed never goes back`,
    };
  }
  if (cmp === 0) {
    return republish
      ? { publish: true, reason: `version ${version} is already published; republishing as asked` }
      : {
          publish: false,
          reason: `version ${version} is already published; tick "republish" to replace it`,
        };
  }
  return {
    publish: true,
    reason: `a new version: ${String(published.version)} is published, this build is ${version}`,
  };
}

export function updateFileName(brand, version) {
  assertChannel(brand);
  if (!parseVersion(version)) throw new Error(`Not a plain version number: "${version}"`);
  return `${brand}-${version}-x64-setup.exe`;
}

/** The release notes for a version: notes-dir/<version>.txt, else a plain default. */
export function readNotes(notesDir, version) {
  const file = notesDir ? join(notesDir, `${version}.txt`) : null;
  if (file && existsSync(file)) return readFileSync(file, 'utf8').trim();
  return 'This version has improvements and fixes.';
}

/** `channel` is the feed the app was compiled with (the brand name unless overridden). */
export function prepareUpdate({ brand, channel = brand, installer, version, outDir, notesDir }) {
  if (!basename(installer).includes(version)) {
    throw new Error(
      `The installer "${basename(installer)}" does not carry the app version ${version}: the version ` +
        'numbers disagree (pnpm test:scripts checks them).',
    );
  }
  const file = updateFileName(channel, version);
  mkdirSync(outDir, { recursive: true });
  copyFileSync(installer, join(outDir, file));
  const meta = {
    brand,
    channel,
    version,
    file,
    sha256: createHash('sha256').update(readFileSync(installer)).digest('hex'),
    size: statSync(installer).size,
    notes: readNotes(notesDir, version),
  };
  writeFileSync(join(outDir, 'update-meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  return meta;
}

/**
 * The release gate, part 2: the start-up check of the exact installer (`check`) must be for the
 * file about to be published (`meta`: update-meta.json or the public latest.json). Returns a reason
 * when it is not, or null.
 */
export function launchCheckProblem(meta, check) {
  if (!check || typeof check !== 'object')
    return 'no start-up check of this installer was recorded';
  if (check.ok !== true) return 'the start-up check of this installer did not pass';
  if (!/^[0-9a-f]{64}$/.test(String(meta?.sha256))) return 'the installer has no SHA-256';
  if (check.sha256 !== meta.sha256) {
    return 'the start-up check was made on a different installer (SHA-256 differs)';
  }
  if (check.version !== meta.version) {
    return `the start-up check was for version ${String(check.version)}, not ${String(meta.version)}`;
  }
  if (meta.brand !== undefined && check.brand !== meta.brand) {
    return `the start-up check was for brand "${String(check.brand)}", not "${String(meta.brand)}"`;
  }
  return null;
}

/**
 * The release gate, part 2, for every brand at once: each `update-<brand>/` folder under `dir` must
 * pass `launchCheckProblem`. `read` returns a file's JSON, or null when it is missing or unreadable.
 * Returns the problems, each naming its folder (none: all passed).
 */
export function launchChecksProblems(dir, read) {
  let names = [];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('update-'))
      .map((e) => e.name)
      .sort();
  } catch {
    names = [];
  }
  if (names.length === 0) return ['no in-app update files were downloaded'];
  const problems = [];
  for (const name of names) {
    const problem = launchCheckProblem(
      read(join(dir, name, 'update-meta.json')),
      read(join(dir, name, 'launch-check.json')),
    );
    if (problem) problems.push(`${name}: ${problem}`);
  }
  return problems;
}

/** The release gate, part 1: the update and start-up test passed for this commit. */
export function gateProblem(gate, commit) {
  if (!gate || typeof gate !== 'object') return 'the update and start-up test did not run';
  if (gate.passed !== true) return 'the update and start-up test did not pass';
  if (!commit || gate.commit !== commit) {
    return `the update and start-up test ran on commit ${String(gate.commit)}, not ${String(commit)}`;
  }
  return null;
}

export function feedFromMeta({ meta, signature, baseUrl, pubDate = new Date().toISOString() }) {
  const channel = assertChannel(meta.channel ?? meta.brand);
  const url = `${baseUrl.replace(/\/+$/, '')}/updates/${channel}/${meta.version}/${meta.file}`;
  return buildLatestJson({
    version: meta.version,
    notes: meta.notes,
    pubDate,
    url,
    signature,
  });
}

/** The 8-byte key id inside a minisign public key or signature (both are base64 of a 2-line text). */
export function minisignKeyId(base64Text, kind) {
  const lines = Buffer.from(String(base64Text).trim(), 'base64')
    .toString('utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const body = lines.find(
    (l) => !l.startsWith('untrusted comment:') && !l.startsWith('trusted comment:'),
  );
  if (!body) throw new Error(`The ${kind} is not a minisign file.`);
  const raw = Buffer.from(body, 'base64');
  if (raw.length < 10) throw new Error(`The ${kind} is too short.`);
  return raw.subarray(2, 10).toString('hex');
}

export function signatureMatchesKey(pubkeyText, sigText) {
  return minisignKeyId(pubkeyText, 'public key') === minisignKeyId(sigText, 'signature');
}

const arg = (args, name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === 'list-brands') {
    const names = brandNames(readdirSync(join(root, 'brand')), arg(args, '--only') ?? '');
    console.log(JSON.stringify(names));
    return;
  }
  if (cmd === 'prepare') {
    const brand = arg(args, '--brand');
    const installer = arg(args, '--installer');
    const outDir = arg(args, '--out');
    if (!brand || !installer || !outDir)
      throw new Error('usage: prepare --brand B --installer F --out DIR');
    const version = JSON.parse(
      readFileSync(join(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'),
    ).version;
    // The same channel the app was compiled with (tauri-run.mjs): fails closed as the build does.
    const pack = JSON.parse(readFileSync(join(root, 'brand', `${brand}.json`), 'utf8'));
    const { channel, overridden } = resolveBrandIdentity({
      brandName: brand,
      pack,
      env: process.env,
    });
    const meta = prepareUpdate({
      brand,
      channel,
      installer,
      version,
      outDir,
      notesDir: arg(args, '--notes-dir') ?? join(root, 'apps/desktop/updater/notes'),
    });
    // A private channel stays out of the public log (it is in update-meta.json for the upload job).
    const shown = overridden ? { ...meta, channel: '(private)', file: '(private)' } : meta;
    console.log(JSON.stringify(shown, null, 2));
    return;
  }
  if (cmd === 'decide') {
    const publishedFile = arg(args, '--published');
    const version = arg(args, '--version');
    if (!version)
      throw new Error('usage: decide --published FILE|none --version V [--republish true]');
    // A feed that exists but cannot be read is NOT "nothing published": stop instead of overwriting it.
    let published = null;
    if (publishedFile && publishedFile !== 'none') {
      try {
        published = JSON.parse(readFileSync(publishedFile, 'utf8'));
      } catch {
        throw new Error(
          'The feed that is already published could not be read; refusing to replace it.',
        );
      }
      if (!published || typeof published.version !== 'string') {
        throw new Error(
          'The feed that is already published has no version; refusing to replace it.',
        );
      }
    }
    const d = shouldPublishUpdate(published, version, arg(args, '--republish') === 'true');
    console.log(`publish=${String(d.publish)}`);
    console.error(d.reason);
    return;
  }
  if (cmd === 'check-launch-all') {
    const dir = arg(args, '--dir');
    if (!dir) throw new Error('usage: check-launch-all --dir DIR');
    const problems = launchChecksProblems(dir, (file) => {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return null; // missing or unreadable: the check names it
      }
    });
    if (problems.length > 0) {
      throw new Error(`Release gate: ${problems.join('; ')}. Nothing was published.`);
    }
    console.log('Release gate: OK for every brand');
    return;
  }
  if (cmd === 'check-launch' || cmd === 'check-gate') {
    const read = (file) => {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return null; // missing or unreadable: the check below names it
      }
    };
    const problem =
      cmd === 'check-launch'
        ? launchCheckProblem(read(arg(args, '--meta') ?? ''), read(arg(args, '--check') ?? ''))
        : gateProblem(read(arg(args, '--gate') ?? ''), arg(args, '--commit'));
    if (problem) throw new Error(`Release gate: ${problem}. Nothing was published.`);
    console.log('Release gate: OK');
    return;
  }
  if (cmd === 'check-key') {
    const pub = arg(args, '--pubkey');
    const sig = arg(args, '--sig');
    if (!pub || !sig) throw new Error('usage: check-key --pubkey FILE --sig FILE');
    if (!signatureMatchesKey(readFileSync(pub, 'utf8'), readFileSync(sig, 'utf8'))) {
      throw new Error(
        'The update signing key in the GitHub environment is NOT the key whose public half is in apps/desktop/updater/pubkey.txt. Apps would refuse these updates, so nothing was published. Check the secret.',
      );
    }
    return;
  }
  if (cmd === 'feed') {
    const metaFile = arg(args, '--meta');
    const sigFile = arg(args, '--sig');
    const out = arg(args, '--out');
    if (!metaFile || !sigFile || !out)
      throw new Error('usage: feed --meta FILE --sig FILE --base-url URL --out FILE');
    const feed = feedFromMeta({
      meta: JSON.parse(readFileSync(metaFile, 'utf8')),
      signature: readFileSync(sigFile, 'utf8'),
      baseUrl: arg(args, '--base-url') ?? DEFAULT_UPDATE_BASE_URL,
    });
    writeFileSync(out, `${JSON.stringify(feed, null, 2)}\n`);
    return;
  }
  throw new Error('usage: publish-updates.mjs list-brands | prepare | decide | feed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`[publish-updates] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
