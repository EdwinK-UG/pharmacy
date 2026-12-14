import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RULES, findNames, isText, maskPath } from './check-names.mjs';

/**
 * `pnpm check:dist`: the built web app must not reach any host that was not reviewed (offline-first,
 * no third-party runtime services, PLAN §3 and REVIEW_GUIDE §2). This is an ALLOWLIST: every host
 * of an `http(s)://`, `ws(s)://` or protocol-relative `//host` address found in a text asset of
 * `apps/web/dist` must be listed below, with the reason.
 * A new host (a CDN, a font service, a model download, an analytics call) fails the build until a
 * reviewer has read it and added it here on purpose. A blocklist cannot do that: it only knows
 * yesterday's bad hosts.
 *
 * Two things are refused even on an allowed host: a downloadable model or WASM file (`.tar`,
 * `.onnx`, `.wasm`), because those must be served from the app itself (ADR-004).
 */

/** Hosts that appear only as XML / JSON-schema namespaces or in comments and documentation links. */
const NAMESPACE_AND_DOC_HOSTS = new Map([
  ['www.w3.org', 'XML / SVG / MathML namespaces'],
  ['schemas.openxmlformats.org', 'spreadsheet (xlsx) XML namespaces'],
  ['schemas.microsoft.com', 'spreadsheet (xlsx) XML namespaces'],
  ['purl.oclc.org', 'spreadsheet (xlsx) XML namespaces'],
  ['purl.org', 'Dublin Core namespaces in xlsx metadata'],
  ['sheetjs.openxmlformats.org', 'xlsx relationship namespace'],
  ['sheetjs.com', 'xlsx writer credit string'],
  ['macvmlschemauri', 'spreadsheet (xlsx) VML XML namespace constant in SheetJS'],
  ['docs.oasis-open.org', 'spreadsheet (ODS/xlsx) XML namespace constant in SheetJS'],
  ['openoffice.org', 'spreadsheet (ODS/xlsx) XML namespace constant in SheetJS'],
  ['ns.adobe.com', 'PDF XMP / XFA namespaces'],
  ['www.xfa.org', 'PDF XFA namespaces'],
  ['json-schema.org', 'JSON-schema $schema identifiers (zod)'],
  ['www.apache.org', 'licence header in bundled libraries'],
  ['github.com', 'repository links in library comments'],
  ['react.dev', 'React error-message documentation link'],
  ['kysely.dev', 'documentation link in a Kysely error message'],
  ['emscripten.org', 'sqlite wasm glue comments'],
  ['sqlite.org', 'sqlite wasm glue comments'],
  ['web.dev', 'documentation link in onnxruntime comments'],
  ['developer.chrome.com', 'documentation link in the sqlite OPFS proxy'],
  ['bit.ly', 'workbox documentation link'],
  ['tailwindcss.com', 'Tailwind licence comment'],
  ['example.com', 'placeholder in the PDF library'],
  ['foo.bar', 'placeholder in the PDF library'],
]);

/** Hosts the app really contacts at run time, each on the user's explicit action. */
const RUNTIME_HOSTS = new Map([
  ['accounts.google.com', 'Google Drive backup: OAuth sign-in page (owner turned Drive backup on)'],
  ['oauth2.googleapis.com', 'Google Drive backup: OAuth token exchange'],
  ['www.googleapis.com', 'Google Drive backup: Drive API (drive.file scope only)'],
  [
    'reader.dawatill.app',
    'cloud reading (ADR-022): the app sends a resized invoice or pack photo, the licence and a device signature to the DawaTill cloud reader, only when the shop chose cloud reading and the person pressed a read button',
  ],
  [
    'reader-staging.dawatill.app',
    'cloud reading in test builds (ADR-022): the same call, to the staging reader that accepts the test licence',
  ],
  [
    'dawatill.app',
    'the "Send activation request" button opens the marketing site activation page in the user\'s own browser; the app sends nothing',
  ],
  [
    'app.dawatill.app',
    'the "Count with phones" screen shows this address as text and a QR code for a staff phone to open (used only when the desktop app makes the pack); the app requests nothing from it',
  ],
  [
    'staging.dawatill.app',
    'phone link in desktop TEST builds (ADR-023): the address shown as a QR code for a phone to open (the staging app); the app requests nothing from it',
  ],
  ['wa.me', 'the "send by WhatsApp" link opened by the user; no request from the app'],
  ['127.0.0.1', 'the loopback address used as the OAuth redirect (nothing leaves the PC)'],
  ['localhost', 'loopback'],
]);

export const ALLOWED_HOSTS = new Map([...NAMESPACE_AND_DOC_HOSTS, ...RUNTIME_HOSTS]);

const TEXT_EXTS = new Set(['.js', '.mjs', '.html', '.css', '.json', '.webmanifest']);
// http, https and the WebSocket schemes (a socket reaches a host just as a fetch does). The scheme
// starts a word, so `news://` is not read as `ws://`.
const URL_RE = /\b(?:https?|wss?):\/\/([^\s"'`)/\\<>:?#]+)(?::\d+)?([^\s"'`)]*)/gi;
// A protocol-relative address (`src="//cdn.example.net/x.js"`, `url(//host/font)`, a `srcset`
// entry after a comma): it takes the page's scheme, so it reaches the host too. Only right after a
// quote, `(`, `=`, a comma or a space, and only a dotted host name or localhost, so `// a comment`
// and `"//"` are not taken for one.
const PROTOCOL_RELATIVE_RE =
  /(?<=["'`(=,\s])\/\/((?:[a-z0-9-]+\.)+[a-z]{2,}|localhost)(?::\d+)?((?:[/?#][^\s"'`)]*)?)/gi;
const DOWNLOADABLE_RE = /\.(?:tar|onnx|wasm)(?:\?|$)/i;

/** The hosts/URLs in one text asset that are not allowed. */
export function findViolations(text, allowed = ALLOWED_HOSTS) {
  const out = [];
  for (const m of [...text.matchAll(URL_RE), ...text.matchAll(PROTOCOL_RELATIVE_RE)]) {
    const host = (m[1] ?? '').toLowerCase().replace(/\.$/, '');
    // `http://${host}` and `http://[${ip}]` are built at run time from user input (library code).
    if (host === '' || /[${}[\]]/.test(host)) continue;
    const url = m[0];
    if (DOWNLOADABLE_RE.test(m[2] ?? '')) {
      out.push({ url, reason: 'a model or WASM file must be served from the app, not downloaded' });
    } else if (!allowed.has(host)) {
      out.push({ url, reason: `host "${host}" is not in the reviewed allowlist` });
    }
  }
  return out;
}

/**
 * Things that must NEVER be in a PRODUCTION build (ADR-016). Each is a string that exists only in
 * the test-licence issuer, the sample-data loader or the test-build UI; a production bundle that
 * contains one means the test mode leaked past its build flag, so the deploy must not go out.
 */
export const PRODUCTION_FORBIDDEN = [
  ['DawaTill TEST BUILD signing key', 'the public seed of the test licence key (test-issuer)'],
  ['dev-sample-data', 'the sample-data loader'],
  ['test-build-banner', 'the TEST BUILD banner'],
  ['sample-data-panel', 'the "Load sample data" button'],
  ['erase-practice-data', 'the "Erase practice data and start again" button'],
  ['dawa.test.erase.pending', 'the erase-practice-data loader'],
  ['demo-banner', 'the DEMO banner'],
  ['DEMO, NOT A REAL RECEIPT', 'the DEMO stamp'],
  ['Demo Pharmacy, Kampala', 'the demo licence identity'],
  ['dawa-demo-reset', 'the "Reset demo" machinery'],
];

/** The forbidden markers found in one text asset of a production build. */
export function findProductionLeaks(text) {
  return PRODUCTION_FORBIDDEN.filter(([needle]) => text.includes(needle)).map(([needle, what]) => ({
    needle,
    what,
  }));
}

/**
 * The app runs OCR on ONNX Runtime's CPU `wasm` backend only (pack-ocr.ts, photo-reader.ts), and
 * loads it from `/ort/` (`wasmPaths`). So every build ships exactly `ort/ort-wasm-simd-threaded.
 * {wasm,mjs}` (vite.config.ts, prepare-ocr-assets.mjs). Any other ONNX Runtime file is never
 * loaded: the WebGPU (`jsep`), JSPI and asyncify runtimes (18 to 30 MB each), or a second copy of
 * the CPU one that the bundler emitted into assets/. One in the output means that rule was lost:
 * a runtime is about 13 MB more in every compressed installer and update; a second copy of the CPU
 * one is 14.8 MB more in the web (Pages) output (the installer stores identical files once, so it
 * gains only about 74 KB there).
 */
const ORT_RUNTIME_FILE = /(?:^|\/)ort-wasm[^/]*\.(?:wasm|mjs)$/i;
const SHIPPED_ORT_RUNTIME = /^ort\/ort-wasm-simd-threaded\.(?:wasm|mjs)$/;

/** The paths (relative to dist) of ONNX Runtime files that must not be shipped. */
export function findUnusedOrtRuntimes(paths) {
  return paths.filter((p) => ORT_RUNTIME_FILE.test(p) && !SHIPPED_ORT_RUNTIME.test(p));
}

/** Cloudflare Pages limits (free plan): 20,000 files per site, 25 MiB per file. */
export const PAGES_MAX_FILES = 20_000;
export const PAGES_MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Every file under `dir`, with its size, relative to `dir`. */
export function listFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) listFiles(full, base, out);
    else
      out.push({
        path: full
          .slice(base.length + 1)
          .split('\\')
          .join('/'),
        size: st.size,
      });
  }
  return out;
}

/**
 * Problems with a Cloudflare Pages deployment folder: the files Pages reads must be there, nothing
 * may exceed the free-plan limits, and the build must be the environment that was asked for.
 * `info` is the parsed `dawa-build.json`.
 */
export function checkDeployment({ files, info, expectEnv }) {
  const problems = [];
  const names = new Set(files.map((f) => f.path));
  for (const required of ['index.html', '_headers', '_redirects', '404.html', 'dawa-build.json']) {
    if (!names.has(required)) problems.push(`missing ${required} in the build output`);
  }
  if (files.length > PAGES_MAX_FILES) {
    problems.push(
      `${String(files.length)} files exceeds the Pages limit of ${String(PAGES_MAX_FILES)}`,
    );
  }
  for (const f of files) {
    if (f.size > PAGES_MAX_FILE_BYTES) {
      problems.push(`${f.path} is ${String(f.size)} bytes: Pages allows at most 25 MiB per file`);
    }
  }
  const infoProblem = buildInfoProblem(info);
  if (info && expectEnv && info.env !== expectEnv) {
    problems.push(`this build is "${String(info.env)}" but "${expectEnv}" was expected`);
  } else if (infoProblem) {
    problems.push(infoProblem);
  }
  return problems;
}

/**
 * `dawa-build.json` decides whether the production checks run, so it must be there and agree with
 * itself, in every mode: without it a production build would skip the test-mode scan and pass.
 * Returns the problem, or null.
 */
export function buildInfoProblem(info) {
  if (!info || typeof info !== 'object') {
    return 'dawa-build.json is missing or unreadable: the build cannot show it is not a production build, so its test-mode scan cannot be skipped';
  }
  if (typeof info.testMode !== 'boolean' || info.testMode !== (info.env !== 'production')) {
    return `dawa-build.json is inconsistent (env ${String(info.env)}, testMode ${String(info.testMode)})`;
  }
  return null;
}

/** The scan for test-mode code runs unless the build says, consistently, that it is a test build. */
export function needsProductionScan(info) {
  return buildInfoProblem(info) !== null || info.testMode !== true;
}

/**
 * Neutral brand naming (scripts/check-names.mjs): the built app must not name a client pharmacy.
 * The one exception is a build that carries a client's OWN app name on purpose, from the build
 * settings (DAWA_APP_NAME / DAWA_SHORT_NAME / DAWA_UPDATE_CHANNEL, docs/pilot/BRAND_OVERRIDE.md):
 * hits of the same kind as those values are allowed in that build, nothing else is.
 * `files` is [{ file, text }]; returns [{ file, line, what }].
 */
export function clientNameLeaks(files, env = process.env, rules = RULES) {
  const own = ['DAWA_APP_NAME', 'DAWA_SHORT_NAME', 'DAWA_UPDATE_CHANNEL']
    .map((k) => env[k]?.trim() ?? '')
    .filter(Boolean)
    .join('\n');
  const allowed = new Set(findNames(own, rules).map((h) => h.what));
  const leaks = [];
  for (const { file, text } of files) {
    for (const h of findNames(text, rules)) if (!allowed.has(h.what)) leaks.push({ file, ...h });
  }
  return leaks;
}

/** Every file under `dir` (the client-name scan reads all of them, not only `TEXT_EXTS`). */
function walkAll(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkAll(full, out);
    else out.push(full);
  }
  return out;
}

/** What the client-name scan reads: each file's path, and its text when it is a text file. */
export function nameScanInputs(dir) {
  return walkAll(dir).flatMap((full) => {
    const file = relative(dir, full);
    const buf = readFileSync(full);
    return [{ file, text: file }, ...(isText(buf) ? [{ file, text: buf.toString('utf8') }] : [])];
  });
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (TEXT_EXTS.has(extname(entry))) out.push(full);
  }
  return out;
}

/**
 *   node scripts/check-dist-no-external-urls.mjs                    the allowlist check (CI); also fails a
 *       PRODUCTION build (dawa-build.json testMode false) that contains test-mode code, and any
 *       build whose dawa-build.json is missing or inconsistent (it would skip that scan)
 *   node scripts/check-dist-no-external-urls.mjs --deploy [--expect production|staging|preview]
 *       also checks the Cloudflare Pages output (`cf:build` runs this): required files, size and
 *       file-count limits, that dawa-build.json says the expected environment, and, for a
 *       production build, that no test-mode code or marker is in it (ADR-016).
 *   --dir <path>  checks that folder instead of apps/web/dist (the script's own tests).
 */
function main() {
  const __dirname = resolve(fileURLToPath(import.meta.url), '..');
  const args = process.argv.slice(2);
  const dirIdx = args.indexOf('--dir');
  const distDir =
    dirIdx >= 0 ? resolve(String(args[dirIdx + 1])) : resolve(__dirname, '../apps/web/dist');
  const deploy = args.includes('--deploy');
  const expectIdx = args.indexOf('--expect');
  const expectEnv = expectIdx >= 0 ? args[expectIdx + 1] : null;
  const files = walk(distDir);
  const violations = [];
  for (const file of files) {
    const seen = new Set();
    for (const v of findViolations(readFileSync(file, 'utf8'))) {
      if (seen.has(v.url)) continue;
      seen.add(v.url);
      violations.push({ file, ...v });
    }
  }
  // dawa-build.json says which environment this output is. A PRODUCTION build (testMode false)
  // must contain no test-mode code: CI and the Windows installer workflow both run this check,
  // as does `pnpm cf:build` on Cloudflare. A missing or inconsistent file fails (it cannot be
  // trusted to skip the scan), and the scan runs too.
  let info = null;
  try {
    info = JSON.parse(readFileSync(join(distDir, 'dawa-build.json'), 'utf8'));
  } catch {
    info = null;
  }
  const infoProblem = buildInfoProblem(info);
  if (!deploy && infoProblem) {
    console.error(`ERROR: ${infoProblem}.`);
    console.error('  The web build writes it (apps/web/vite.config.ts, buildInfoPlugin).');
  }
  const leaks = [];
  if (needsProductionScan(info)) {
    for (const file of files) {
      for (const leak of findProductionLeaks(readFileSync(file, 'utf8'))) {
        leaks.push(`${file}: a PRODUCTION build contains "${leak.needle}" (${leak.what})`);
      }
    }
  }
  const unusedOrt = findUnusedOrtRuntimes(listFiles(distDir).map((f) => f.path));
  if (unusedOrt.length > 0) {
    console.error(
      'ERROR: apps/web/dist ships ONNX Runtime files the app never loads (only ort/ort-wasm-simd-threaded.{wasm,mjs} is used):',
    );
    for (const f of unusedOrt) console.error(`  - ${f}`);
    process.exit(1);
  }
  if (!deploy && leaks.length > 0) {
    console.error('ERROR: a production build contains test-mode code (ADR-016):');
    for (const l of leaks) console.error(`  - ${l}`);
  }
  if (!deploy && (infoProblem || leaks.length > 0)) process.exit(1);
  if (deploy) {
    const problems = [...checkDeployment({ files: listFiles(distDir), info, expectEnv }), ...leaks];
    if (problems.length > 0) {
      console.error('ERROR: the Cloudflare Pages build output is not deployable:');
      for (const p of problems) console.error(`  - ${p}`);
      process.exit(1);
    }
    console.log(
      `[check-dist] deployment OK: environment ${String(info?.env)}, ${String(listFiles(distDir).length)} files.`,
    );
  }
  const names = clientNameLeaks(nameScanInputs(distDir), process.env);
  if (names.length > 0) {
    console.error('ERROR: apps/web/dist names a client pharmacy (neutral brand naming):');
    for (const n of names) console.error(`  - ${maskPath(n.file)}:${String(n.line)}: ${n.what}`);
    console.error(
      '\nThe built app may carry a client name only from the build settings (docs/pilot/BRAND_OVERRIDE.md).',
    );
    process.exit(1);
  }
  if (violations.length > 0) {
    console.error('ERROR: apps/web/dist reaches a host that is not on the reviewed allowlist:');
    for (const v of violations) console.error(`  - ${v.file}: ${v.url}\n      ${v.reason}`);
    console.error(
      '\nIf the new host is intended, a reviewer adds it to scripts/check-dist-no-external-urls.mjs with the reason.',
    );
    process.exit(1);
  }
  console.log(
    `[check-dist-no-external-urls] OK: scanned ${String(files.length)} text assets in apps/web/dist, every URL host is on the allowlist, no client name.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
