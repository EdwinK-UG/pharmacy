import './prepare-multilayout.mjs';
import './prepare-voice.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RELEASE_REPO, PINNED_MODELS, RELEASE_TAG } from './ocr-model-pins.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const modelsDir = resolve(repoRoot, 'apps/web/public/ocr-models');
const ortDir = resolve(repoRoot, 'apps/web/public/ort');

/**
 * Official PaddleOCR PP-OCRv6_tiny ONNX models (Apache-2.0 licence).
 * Fetched once at build time and verified against pinned SHA-256 checksums so
 * runtime OCR never contacts any third-party host (HANDOFF §4 rule 7, ADR-004).
 *
 * Source order (the first that returns bytes with the pinned SHA-256 wins):
 *  1. this repository's GitHub Release `ocr-models-v1` (the primary source: builds must not depend
 *     on a third-party host being up). With a token (`GITHUB_TOKEN`, always present in CI) it goes
 *     through the API, which also works while the repository is private; without one it uses the
 *     public download URL.
 *  2. the original PaddleOCR CDN, as a fallback only.
 * `DAWA_OCR_MODEL_MIRROR_BASE` replaces the release download base (e.g. an internal mirror).
 *
 * Token (private repository, e.g. on Cloudflare Pages where GITHUB_TOKEN does not exist): set the
 * OPTIONAL build variable `DAWA_OCR_RELEASE_TOKEN` (a fine-grained GitHub token with read-only
 * "Contents" access to this one repository; stored as an encrypted Pages secret). Without any
 * token the build still works: it goes straight to the pinned SHA-256 CDN fallback. Every source
 * is tried up to `ATTEMPTS` times with a pause and a timeout, and nothing is used unless its
 * SHA-256 matches the pin, so a flaky or wrong download can never put a bad model in the app.
 */
const FETCH_TIMEOUT_MS = 120_000;
const releaseRepo = process.env['DAWA_OCR_RELEASE_REPO'] || DEFAULT_RELEASE_REPO;
const MIRROR_BASE =
  process.env['DAWA_OCR_MODEL_MIRROR_BASE']?.replace(/\/$/, '') ||
  `https://github.com/${releaseRepo}/releases/download/${RELEASE_TAG}`;

/** A release asset through the GitHub API (works for a private repository, with a token). */
async function fetchReleaseAssetViaApi(filename, token) {
  const headers = { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' };
  const rel = await fetch(
    `https://api.github.com/repos/${releaseRepo}/releases/tags/${RELEASE_TAG}`,
    {
      headers: { ...headers, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    },
  );
  if (!rel.ok) throw new Error(`HTTP ${rel.status} reading release ${RELEASE_TAG}`);
  const asset = (await rel.json()).assets?.find((a) => a.name === filename);
  if (!asset) throw new Error(`release ${RELEASE_TAG} has no asset ${filename}`);
  const resp = await fetch(asset.url, {
    headers: { ...headers, Accept: 'application/octet-stream' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} downloading ${filename} from the release`);
  return Buffer.from(await resp.arrayBuffer());
}

/** Ordered download attempts for one model. */
function sourcesFor(model) {
  const token =
    process.env['DAWA_OCR_RELEASE_TOKEN'] || process.env['GITHUB_TOKEN'] || process.env['GH_TOKEN'];
  const list = [];
  if (token && !process.env['DAWA_OCR_MODEL_MIRROR_BASE']) {
    list.push({
      label: `release ${RELEASE_TAG} (API)`,
      get: () => fetchReleaseAssetViaApi(model.filename, token),
    });
  }
  list.push({
    label: `${MIRROR_BASE}/${model.filename}`,
    get: async () => {
      const resp = await fetch(`${MIRROR_BASE}/${model.filename}`, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return Buffer.from(await resp.arrayBuffer());
    },
  });
  list.push({
    label: `PaddleOCR CDN (fallback) ${model.cdnUrl}`,
    get: async () => {
      const resp = await fetch(model.cdnUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return Buffer.from(await resp.arrayBuffer());
    },
  });
  return list;
}

function sha256Of(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

const ATTEMPTS = 3;
const RETRY_PAUSE_MS = Number(process.env['DAWA_OCR_RETRY_PAUSE_MS'] ?? 2000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A permanent answer (not found, no access): retrying the same source cannot change it. */
function isPermanent(err) {
  return /HTTP (?:401|403|404)\b/.test(err instanceof Error ? err.message : String(err));
}

async function fetchModelWithFallback(model) {
  const errors = [];
  for (const source of sourcesFor(model)) {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const buf = await source.get();
        const actual = sha256Of(buf);
        if (actual === model.sha256) return { buf, url: source.label };
        // A wrong body is not transient (a proxy page, a changed file): go to the next source.
        errors.push(`${source.label}: SHA-256 mismatch (expected ${model.sha256}, got ${actual})`);
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt === ATTEMPTS || isPermanent(err)) {
          errors.push(`${source.label}: ${msg}`);
          break;
        }
        console.warn(
          `[prepare-ocr-assets] ${source.label}: ${msg}; retry ${String(attempt)}/${String(ATTEMPTS - 1)}`,
        );
        await sleep(RETRY_PAUSE_MS * attempt);
      }
    }
  }
  throw new Error(
    `Failed to fetch verified ${model.filename}. Every source failed:\n  ${errors.join('\n  ')}\n` +
      'The pinned PaddleOCR CDN is the last resort; if it is also unreachable the build cannot ' +
      'continue (the models must ship inside the app). Re-run the build, or publish the release ' +
      '(Actions, "Mirror OCR models") and set DAWA_OCR_RELEASE_TOKEN.',
  );
}

async function ensureModels() {
  mkdirSync(modelsDir, { recursive: true });
  for (const model of PINNED_MODELS) {
    const dest = join(modelsDir, model.filename);
    if (existsSync(dest)) {
      const actual = sha256Of(readFileSync(dest));
      if (actual === model.sha256) {
        continue;
      }
      console.warn(
        `[prepare-ocr-assets] Checksum mismatch on cached ${model.filename}; re-downloading`,
      );
    }

    console.log(`[prepare-ocr-assets] Downloading ${model.filename}...`);
    const { buf, url } = await fetchModelWithFallback(model);
    writeFileSync(dest, buf);
    console.log(
      `[prepare-ocr-assets] Verified ${model.filename} (${buf.length} bytes from ${url})`,
    );
  }
}

function copyOrtWasmFiles() {
  const pnpmDir = resolve(repoRoot, 'node_modules/.pnpm');
  const ortPkgDir = readdirSync(pnpmDir).find((entry) => entry.startsWith('onnxruntime-web@'));
  if (!ortPkgDir) {
    throw new Error('Could not locate onnxruntime-web in node_modules/.pnpm');
  }
  const distDir = join(pnpmDir, ortPkgDir, 'node_modules/onnxruntime-web/dist');
  mkdirSync(ortDir, { recursive: true });
  copyFileSync(join(distDir, 'ort.wasm.min.mjs'), join(ortDir, 'ort.wasm.min.mjs'));

  const wanted = (f) =>
    f.startsWith('ort-wasm-simd-threaded') && (f.endsWith('.wasm') || f.endsWith('.mjs'));
  // Every build (desktop, Pages, CI): just `ort-wasm-simd-threaded.{wasm,mjs}`, the CPU runtime the
  // app's `wasm` backend loads (see vite.config.ts). The WebGPU / JSPI / asyncify variants are 18 to
  // 30 MB each and never loaded: about 13 MB of every desktop installer and update. Remove copies
  // left by an earlier build; `pnpm check:dist` fails if one reaches the output.
  const cpuOnly = (f) => /^ort-wasm-simd-threaded\.(?:wasm|mjs)$/.test(f);
  for (const f of readdirSync(ortDir)) {
    if (wanted(f) && !cpuOnly(f)) rmSync(join(ortDir, f));
  }
  const files = readdirSync(distDir).filter((f) => wanted(f) && cpuOnly(f));
  // Both halves or nothing: a later onnxruntime-web that renamed one would otherwise ship half a
  // runtime, and check:dist (which refuses extra files) would not notice (PR #173 review).
  const missing = ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs'].filter(
    (f) => !files.includes(f),
  );
  if (missing.length > 0) {
    throw new Error(`Missing from ${distDir}: ${missing.join(', ')}`);
  }
  for (const file of files) {
    copyFileSync(join(distDir, file), join(ortDir, file));
  }
}

function copyZxingWasmFiles() {
  const pnpmDir = join(repoRoot, 'node_modules/.pnpm');
  const zxingPkgDir = readdirSync(pnpmDir).find((entry) => entry.startsWith('zxing-wasm@'));
  if (!zxingPkgDir) {
    throw new Error('Could not locate zxing-wasm in node_modules/.pnpm');
  }
  const srcWasm = join(
    pnpmDir,
    zxingPkgDir,
    'node_modules/zxing-wasm/dist/reader/zxing_reader.wasm',
  );
  const zxingDir = join(repoRoot, 'apps/web/public/zxing/reader');
  mkdirSync(zxingDir, { recursive: true });
  copyFileSync(srcWasm, join(zxingDir, 'zxing_reader.wasm'));
}

await ensureModels();
copyOrtWasmFiles();
copyZxingWasmFiles();

// Use the same asset preparation path for Vite dev, the web PWA and Tauri.
// Python is a build dependency only. Never ship a working microphone button
// without the local speech engine and model it needs.
execFileSync(
  process.platform === 'win32' ? 'python' : 'python3',
  [join(__dirname, 'prepare-label-speech.py')],
  { stdio: 'inherit' },
);
