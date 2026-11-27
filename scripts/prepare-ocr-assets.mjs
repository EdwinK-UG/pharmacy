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

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const modelsDir = resolve(repoRoot, 'apps/web/public/ocr-models');
const ortDir = resolve(repoRoot, 'apps/web/public/ort');

/**
 * Official PaddleOCR PP-OCRv6_tiny ONNX models (Apache-2.0 licence).
 * Fetched once at build time and verified against pinned SHA-256 checksums so
 * runtime OCR never contacts any third-party host (HANDOFF §4 rule 7, ADR-004).
 */
const MIRROR_BASE =
  process.env['DAWA_OCR_MODEL_MIRROR_BASE']?.replace(/\/$/, '') ||
  'https://github.com/EdwinK-UG/pharmacy/releases/download/ocr-models-v1';

const PINNED_MODELS = [
  {
    filename: 'PP-OCRv6_tiny_det_onnx_infer.tar',
    urls: [
      `${MIRROR_BASE}/PP-OCRv6_tiny_det_onnx_infer.tar`,
      'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv6_tiny_det_onnx_infer.tar',
    ],
    sha256: 'ff6ab415b0a6e0c488550f2fb5d5046f1719848df220b2dc21b56402a65bc05d',
  },
  {
    filename: 'PP-OCRv6_tiny_rec_onnx_infer.tar',
    urls: [
      `${MIRROR_BASE}/PP-OCRv6_tiny_rec_onnx_infer.tar`,
      'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv6_tiny_rec_onnx_infer.tar',
    ],
    sha256: '1e13b22717b1edd89d4cde4fda272b6c17d5b505c97c2baea99da1a3a2d54b29',
  },
];

function sha256Of(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function fetchModelWithFallback(model) {
  const token = process.env['GITHUB_TOKEN'] || process.env['GH_TOKEN'];
  let lastError = null;
  for (const url of model.urls) {
    try {
      const headers =
        token && url.startsWith('https://github.com/')
          ? { Authorization: `Bearer ${token}`, Accept: 'application/octet-stream' }
          : undefined;
      const resp = await fetch(url, headers ? { headers } : undefined);
      if (!resp.ok) {
        lastError = new Error(`HTTP ${resp.status} from ${url}`);
        continue;
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      const actual = sha256Of(buf);
      if (actual !== model.sha256) {
        lastError = new Error(
          `SHA-256 mismatch from ${url}: expected ${model.sha256}, got ${actual}`,
        );
        continue;
      }
      return { buf, url };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `Failed to fetch verified ${model.filename}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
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
