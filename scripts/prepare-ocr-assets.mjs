import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
 */
const releaseRepo = process.env['DAWA_OCR_RELEASE_REPO'] || DEFAULT_RELEASE_REPO;
const MIRROR_BASE =
  process.env['DAWA_OCR_MODEL_MIRROR_BASE']?.replace(/\/$/, '') ||
  `https://github.com/${releaseRepo}/releases/download/${RELEASE_TAG}`;

/** A release asset through the GitHub API (works for a private repository, with a token). */
async function fetchReleaseAssetViaApi(filename, token) {
  const headers = { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' };
  const rel = await fetch(
    `https://api.github.com/repos/${releaseRepo}/releases/tags/${RELEASE_TAG}`,
    { headers: { ...headers, Accept: 'application/vnd.github+json' } },
  );
  if (!rel.ok) throw new Error(`HTTP ${rel.status} reading release ${RELEASE_TAG}`);
  const asset = (await rel.json()).assets?.find((a) => a.name === filename);
  if (!asset) throw new Error(`release ${RELEASE_TAG} has no asset ${filename}`);
  const resp = await fetch(asset.url, {
    headers: { ...headers, Accept: 'application/octet-stream' },
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} downloading ${filename} from the release`);
  return Buffer.from(await resp.arrayBuffer());
}

/** Ordered download attempts for one model. */
function sourcesFor(model) {
  const token = process.env['GITHUB_TOKEN'] || process.env['GH_TOKEN'];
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
      const resp = await fetch(`${MIRROR_BASE}/${model.filename}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return Buffer.from(await resp.arrayBuffer());
    },
  });
  list.push({
    label: `PaddleOCR CDN (fallback) ${model.cdnUrl}`,
    get: async () => {
      const resp = await fetch(model.cdnUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return Buffer.from(await resp.arrayBuffer());
    },
  });
  return list;
}

function sha256Of(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function fetchModelWithFallback(model) {
  const errors = [];
  for (const source of sourcesFor(model)) {
    try {
      const buf = await source.get();
      const actual = sha256Of(buf);
      if (actual !== model.sha256) {
        errors.push(`${source.label}: SHA-256 mismatch (expected ${model.sha256}, got ${actual})`);
        continue;
      }
      return { buf, url: source.label };
    } catch (err) {
      errors.push(`${source.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`Failed to fetch verified ${model.filename}:\n  ${errors.join('\n  ')}`);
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

  const files = readdirSync(distDir).filter(
    (f) => f.startsWith('ort-wasm-simd-threaded') && (f.endsWith('.wasm') || f.endsWith('.mjs')),
  );
  if (files.length === 0) {
    throw new Error(`No ort-wasm-simd-threaded files found in ${distDir}`);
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
