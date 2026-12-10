/**
 * Runs the photo reader (packages/ingest, the SAME module the app uses) inside headless Chromium.
 *
 * The harness page (packages/ingest/eval-web) is bundled with Vite (the app's bundler), served from
 * 127.0.0.1 together with the app's own OCR models (/ocr-models) and wasm runtime (/ort), and driven
 * with Playwright. Every request to any other host is aborted and counted: the reader and the
 * harness are offline (HANDOFF §4 rule 7), and a run with a blocked request is reported as failed.
 */
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const harnessRoot = resolve(root, 'packages/ingest/eval-web');
const publicDir = resolve(root, 'apps/web/public');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.tar': 'application/x-tar',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

/** The same rewrite the app's vite.config.ts does: no third-party URL may survive in the bundle. */
function rewriteExternalOcrUrlsPlugin() {
  const rewrite = (code) =>
    code
      .replace(
        /https:\/\/paddle-model-ecology\.bj\.bcebos\.com\/paddlex\/official_inference_model\/paddle3\.0\.0\//g,
        '/ocr-models/',
      )
      .replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/onnxruntime-web@[^/]+\/dist\//g, '/ort/')
      .replace(/https:\/\/fastly\.jsdelivr\.net\/npm\/zxing-wasm@[^/]+\/dist\//g, '/zxing/');
  return {
    name: 'dawa-reader-eval-rewrite-external-urls',
    generateBundle(_o, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk') item.code = rewrite(item.code);
        else if (item.type === 'asset' && /\.m?js$/.test(item.fileName)) {
          const src =
            typeof item.source === 'string'
              ? item.source
              : Buffer.from(item.source).toString('utf8');
          item.source = rewrite(src);
        }
      }
    },
  };
}

/**
 * The same CPU-only runtime, in the same "extern wasm" form, that the app's vite.config.ts resolves:
 * the app (and so the reader it runs) loads only `ort-wasm-simd-threaded.{wasm,mjs}` from /ort/, so
 * the harness must load exactly that.
 */
function ortCpuOnlyPlugin() {
  return {
    name: 'dawa-reader-eval-ort-cpu-only',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (source !== 'onnxruntime-web' && source !== 'onnxruntime-web/wasm') return null;
      const resolved = await this.resolve('onnxruntime-web/wasm', importer, {
        ...options,
        skipSelf: true,
      });
      if (!resolved) return null;
      if (!resolved.id.endsWith('/ort.wasm.bundle.min.mjs')) {
        this.error(`onnxruntime-web/wasm resolved to an unexpected file: ${resolved.id}`);
      }
      return {
        ...resolved,
        id: resolved.id.replace(/ort\.wasm\.bundle\.min\.mjs$/, 'ort.wasm.min.mjs'),
      };
    },
  };
}

export function assertOcrAssets() {
  const need = [
    'ocr-models/PP-OCRv6_tiny_det_onnx_infer.tar',
    'ocr-models/PP-OCRv6_tiny_rec_onnx_infer.tar',
    'ort',
  ];
  const missing = need.filter((p) => !existsSync(join(publicDir, p)));
  if (missing.length) {
    throw new Error(
      `OCR assets missing (${missing.join(', ')}). Run: node scripts/prepare-ocr-assets.mjs (pins in scripts/ocr-model-pins.mjs)`,
    );
  }
}

async function buildHarness(outDir) {
  const appRequire = createRequire(join(root, 'apps/web/package.json'));
  const vite = await import(pathToFileURL(appRequire.resolve('vite')).href);
  await vite.build({
    root: harnessRoot,
    base: './',
    logLevel: 'warn',
    configFile: false,
    publicDir: false,
    plugins: [ortCpuOnlyPlugin(), rewriteExternalOcrUrlsPlugin()],
    build: {
      outDir,
      emptyOutDir: true,
      target: 'es2022',
      minify: false,
      sourcemap: false,
      rollupOptions: { input: join(harnessRoot, 'harness.html') },
    },
    worker: { format: 'es' },
  });
}

/**
 * Playwright's own Chromium when it is installed; otherwise `--chromium`/`DAWA_CHROMIUM_PATH`, or the
 * system one at /opt/pw-browsers/chromium (cloud containers whose Playwright is newer than the repo's).
 */
async function launchChromium(chromium, explicit) {
  const args = ['--no-sandbox'];
  const candidates = [explicit, process.env.DAWA_CHROMIUM_PATH].filter(Boolean);
  if (candidates.length === 0) {
    try {
      return await chromium.launch({ headless: true, args });
    } catch (err) {
      if (!/Executable doesn't exist/.test(String(err))) throw err;
      if (existsSync('/opt/pw-browsers/chromium')) candidates.push('/opt/pw-browsers/chromium');
      else throw err;
    }
  }
  return chromium.launch({ headless: true, args, executablePath: candidates[0] });
}

/**
 * @param {{ chromiumPath?: string, files?: Map<string,string> }} [options] `files` maps `/__img/<id>` to a local image path.
 */
export async function startReaderBrowser(options = {}) {
  assertOcrAssets();
  const files = options.files ?? new Map();
  const outDir = mkdtempSync(join(tmpdir(), 'dawa-reader-harness-'));
  await buildHarness(outDir);

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    let file = null;
    if (pathname.startsWith('/__img/')) file = files.get(pathname) ?? null;
    else if (pathname.startsWith('/ocr-models/') || pathname.startsWith('/ort/')) {
      file = normalize(join(publicDir, pathname));
      if (!file.startsWith(publicDir + sep)) file = null;
    } else {
      file = normalize(join(outDir, pathname === '/' ? 'harness.html' : pathname));
      if (!file.startsWith(outDir + sep)) file = null;
    }
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': statSync(file).size,
      'Cache-Control': 'no-store',
    });
    createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${String(port)}`;

  const { chromium } = await import('@playwright/test');
  const browser = await launchChromium(chromium, options.chromiumPath);
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const blocked = [];
  await context.route(
    /^https?:\/\/(?!127\.0\.0\.1(?::|\/|$)|localhost(?::|\/|$))/i,
    async (route) => {
      blocked.push(new URL(route.request().url()).host);
      await route.abort('blockedbyclient');
    },
  );
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(`${baseUrl}/harness.html`);
  await page.waitForFunction(() => globalThis.__dawaReaderReady === true, null, {
    timeout: 60_000,
  });

  return {
    page,
    baseUrl,
    blocked,
    pageErrors,
    chromiumVersion: browser.version(),
    async close() {
      await browser.close();
      await new Promise((r) => server.close(r));
      rmSync(outDir, { recursive: true, force: true });
    },
  };
}
