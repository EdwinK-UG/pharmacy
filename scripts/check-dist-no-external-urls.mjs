import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * `pnpm check:dist`: the built web app must not reach any host that was not reviewed (offline-first,
 * no third-party runtime services, PLAN §3 and REVIEW_GUIDE §2). This is an ALLOWLIST: every
 * `http(s)://` host found in a text asset of `apps/web/dist` must be listed below, with the reason.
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
  ['wa.me', 'the "send by WhatsApp" link opened by the user; no request from the app'],
  ['127.0.0.1', 'the loopback address used as the OAuth redirect (nothing leaves the PC)'],
  ['localhost', 'loopback'],
]);

export const ALLOWED_HOSTS = new Map([...NAMESPACE_AND_DOC_HOSTS, ...RUNTIME_HOSTS]);

const TEXT_EXTS = new Set(['.js', '.mjs', '.html', '.css', '.json', '.webmanifest']);
const URL_RE = /https?:\/\/([^\s"'`)/\\<>:?#]+)(?::\d+)?([^\s"'`)]*)/gi;
const DOWNLOADABLE_RE = /\.(?:tar|onnx|wasm)(?:\?|$)/i;

/** The hosts/URLs in one text asset that are not allowed. */
export function findViolations(text, allowed = ALLOWED_HOSTS) {
  const out = [];
  for (const m of text.matchAll(URL_RE)) {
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

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (TEXT_EXTS.has(extname(entry))) out.push(full);
  }
  return out;
}

function main() {
  const __dirname = resolve(fileURLToPath(import.meta.url), '..');
  const distDir = resolve(__dirname, '../apps/web/dist');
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
  if (violations.length > 0) {
    console.error('ERROR: apps/web/dist reaches a host that is not on the reviewed allowlist:');
    for (const v of violations) console.error(`  - ${v.file}: ${v.url}\n      ${v.reason}`);
    console.error(
      '\nIf the new host is intended, a reviewer adds it to scripts/check-dist-no-external-urls.mjs with the reason.',
    );
    process.exit(1);
  }
  console.log(
    `[check-dist-no-external-urls] OK: scanned ${String(files.length)} text assets in apps/web/dist, every URL host is on the allowlist.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
