import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brandPackHash, parseBrandPack } from '@dawa/licensing';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin, type Rollup } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { isPagesBuild, resolveBuildEnv } from '../../scripts/build-env.mjs';
import { opencvNoEvalPlugin } from '../../scripts/lib/opencv-no-eval-plugin.mjs';
import { whisperRuntime } from '../../scripts/lib/whisper-runtime.mjs';
import { ortCpuOnlyPlugin } from '../../scripts/lib/ort-cpu-only-plugin.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const brandName = process.env['DAWA_BRAND']?.trim() || 'default';
const brandPath = resolve(__dirname, '../../brand', `${brandName}.json`);
const brand = parseBrandPack(JSON.parse(readFileSync(brandPath, 'utf8')) as unknown);
/**
 * Which environment is this build for (ADR-016)? Production unless the build runs on Cloudflare
 * Pages from another branch, or `DAWA_ENV` says otherwise. A TEST build (staging, preview) trusts
 * only the built-in test licence key; a production build trusts only `LICENCE_PUBLIC_KEYS`
 * (or `VITE_LICENCE_PUBKEYS`), which are public by nature and set by the build job; the signing
 * key never enters this repository. A build with no keys trusts no licence, so it cannot sell (Q11).
 */
const buildEnv = resolveBuildEnv(process.env);
for (const w of buildEnv.warnings) console.warn(`[dawa-build] WARNING: ${w}`);
console.log(
  `[dawa-build] environment: ${buildEnv.name}${buildEnv.label ? ` (${buildEnv.label})` : ''}` +
    `${buildEnv.testMode ? ', TEST licence mode' : ''}${buildEnv.demo ? ', DEMO' : ''}`,
);
const licencePublicKeys = buildEnv.licenceKeys;
/** Built for Cloudflare Pages (its 25 MiB per-file limit applies). */
const pagesBuild = isPagesBuild(process.env);
/** Test builds label themselves in the app name, so an installed test PWA is never mistaken for the real one. */
const marker = buildEnv.demo ? 'DEMO' : 'TEST';
const appDisplayName = buildEnv.testMode ? `${brand.appName} ${marker}` : brand.appName;
const appShortName = buildEnv.testMode ? `${brand.shortName} ${marker}` : brand.shortName;
const enableSpikes = process.env['VITE_ENABLE_SPIKES'] === 'true';

/**
 * Rewrites hardcoded third-party CDN fallback URLs embedded inside @paddleocr/paddleocr-js
 * and onnxruntime-web (including binary Uint8Array worker assets) so built artifacts
 * reference only our own local origin (/ocr-models/, /ort/).
 */
function rewriteExternalOcrUrlsPlugin(): Plugin {
  const rewrite = (code: string) =>
    code
      // Transformers' unused Hub default and external help links in its error messages.
      .replaceAll(
        'https://huggingface.co/docs/transformers/main/en/chat_templating',
        'the Transformers chat template guide',
      )
      .replaceAll('https://huggingface.co/', '/whisper-model/')
      .replaceAll('https://developer.mozilla.org/en-US/docs/Web/API/Cache', 'MDN Cache API')
      .replaceAll(
        'https://gist.github.com/hollance/42e32852f24243b748ae6bc1f985b13a',
        'the Whisper alignment heads guide',
      )
      .replace(
        /https:\/\/paddle-model-ecology\.bj\.bcebos\.com\/paddlex\/official_inference_model\/paddle3\.0\.0\//g,
        '/ocr-models/',
      )
      .replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/onnxruntime-web@[^/]+\/dist\//g, '/ort/')
      .replace(/https:\/\/fastly\.jsdelivr\.net\/npm\/zxing-wasm@[^/]+\/dist\//g, '/zxing/');

  return {
    name: 'dawa-rewrite-external-ocr-urls',
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk') {
          item.code = rewrite(item.code);
        } else if (
          item.type === 'asset' &&
          (item.fileName.endsWith('.js') || item.fileName.endsWith('.mjs'))
        ) {
          if (typeof item.source === 'string') {
            item.source = rewrite(item.source);
          } else {
            const text = Buffer.from(item.source).toString('utf8');
            const rewritten = rewrite(text);
            if (rewritten !== text) {
              item.source = Buffer.from(rewritten, 'utf8');
            }
          }
        }
      }
    },
  };
}

/**
 * The default `onnxruntime-web` bundle includes the WebGPU runtime, whose WASM is 29.5 MB; the app
 * only ever uses the CPU `wasm` backend (`pack-ocr.ts`, `photo-reader.ts`), so every build swaps in
 * the package's own CPU-only build (`onnxruntime-web/wasm`, 14.8 MB WASM, same kernels). That keeps
 * each file under the Cloudflare Pages limit (25 MiB) and about 13 MB out of every desktop
 * installer and update.
 *
 * And its "extern wasm" form (`ort.wasm.min.mjs`, what the package's `onnxruntime-web-use-extern-
 * wasm` condition selects), not the default `ort.wasm.bundle.min.mjs`: the bundle form references
 * its WASM by URL, so Vite emits a second 14.8 MB copy into assets/ that is never loaded, because
 * the app always loads `ort-wasm-simd-threaded.{mjs,wasm}` from `/ort/` (`wasmPaths`; copied there
 * by prepare-ocr-assets.mjs and cached for offline use by the service worker). `pnpm check:dist`
 * fails if any other ONNX Runtime file reaches the output. The plugin is shared with the reader
 * gate's harness (scripts/lib/ort-cpu-only-plugin.mjs).
 */
/** OpenCV's chunk gets its own name, so the service worker leaves it out of the precache. */
function ocrChunkFileNames(chunk: { name: string; moduleIds: readonly string[] }): string {
  return chunk.name === 'dist' &&
    chunk.moduleIds.some((id) => id.includes('/@techstark/opencv-js/'))
    ? 'assets/ocr-opencv-[hash].js'
    : 'assets/[name]-[hash].js';
}

/** Icons for both manifests: Chrome needs 192 and 512 px (and a maskable one) to install the page as an app. */
const MANIFEST_ICONS = [
  { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
];

/**
 * The home-screen icon of the phone counting mode (P1d). Chrome on Android installs from the page's
 * manifest, whose `start_url` is `/` (the whole app). The counting page swaps in this manifest, so the
 * icon it adds opens `/?count=phone`, with its own id so it is a separate app from the POS.
 */
function countManifestPlugin(): Plugin {
  return {
    name: 'dawa-count-manifest',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'count.webmanifest',
        source: `${JSON.stringify(
          {
            name: `${appDisplayName} Count`,
            short_name: `${appShortName} Count`,
            description: 'Count stock with a phone. It cannot sell or change prices.',
            id: '/?count=phone',
            start_url: '/?count=phone',
            scope: '/',
            display: 'standalone',
            background_color: brand.colors.background,
            theme_color: brand.colors.primary,
            icons: MANIFEST_ICONS,
          },
          null,
          2,
        )}\n`,
      });
    },
  };
}

/**
 * The home-screen icon of the phone link page (ADR-023). Like the counting page, it swaps in its own
 * manifest so "Add to Home screen" installs a small camera/scanner app, not the whole till. Its
 * start address carries no session (that secret lives only in the QR code), so a reopened icon says
 * "scan the QR code on the computer again".
 */
function linkManifestPlugin(): Plugin {
  return {
    name: 'dawa-link-manifest',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'link.webmanifest',
        source: `${JSON.stringify(
          {
            name: `${appDisplayName} Phone link`,
            short_name: `${appShortName} Link`,
            description:
              'Use this phone as the camera and barcode scanner for your pharmacy computer.',
            id: '/?link=start',
            start_url: '/?link=start',
            scope: '/',
            display: 'standalone',
            background_color: brand.colors.background,
            theme_color: brand.colors.primary,
            icons: MANIFEST_ICONS,
          },
          null,
          2,
        )}\n`,
      });
    },
  };
}

/**
 * Writes `dawa-build.json` (environment and test-mode flag, never a key or secret) into the build,
 * so `scripts/check-dist-no-external-urls.mjs --expect <env>` can prove WHAT was built before it is
 * deployed: a production build must not contain the test licence issuer or the sample-data loader.
 */
function buildInfoPlugin(): Plugin {
  return {
    name: 'dawa-build-info',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'dawa-build.json',
        source: `${JSON.stringify(
          {
            app: brand.appName,
            env: buildEnv.name,
            testMode: buildEnv.testMode,
            demo: buildEnv.demo,
            label: buildEnv.label,
            pages: pagesBuild,
          },
          null,
          2,
        )}\n`,
      });
    },
  };
}

/**
 * Test-only pages (ADR-027's LAN probe): emitted into staging and preview builds only, never into
 * production (they are TEST tools; a production build must not carry them).
 */
function testPagesPlugin(): Plugin {
  return {
    name: 'dawa-test-pages',
    generateBundle() {
      if (!buildEnv.testMode) return;
      this.emitFile({
        type: 'asset',
        fileName: 'lan-probe.html',
        source: readFileSync(resolve(__dirname, 'test-pages/lan-probe.html'), 'utf8'),
      });
    },
  };
}

/**
 * Excludes the Phase 0 spike harness and its workers from production/pilot builds unless
 * VITE_ENABLE_SPIKES=true is set (used only in CI/E2E spike runs).
 */
function spikeHarnessGatePlugin(): Plugin {
  const virtualId = 'virtual:dawa-spike-harness';
  const resolvedId = '\0virtual:dawa-spike-harness';
  const realHarnessPath = resolve(__dirname, 'src/spikes/SpikeHarness.tsx').replace(/\\/g, '/');

  return {
    name: 'dawa-spike-harness-gate',
    resolveId(id) {
      if (id === virtualId) return resolvedId;
      return null;
    },
    load(id) {
      if (id !== resolvedId) return null;
      if (enableSpikes) {
        return `export { default } from '${realHarnessPath}';`;
      }
      return 'export default function SpikeHarnessStub() { return null; }';
    },
  };
}

/**
 * The app's code (App, the database client and their imports) is fetched by a dynamic import that
 * runs only once the entry script has loaded and run. A `modulepreload` hint for each of those files
 * lets the browser fetch and compile them alongside the entry instead of after it (review R3-P7).
 */
function appModulePreloadPlugin(): Plugin {
  let base = '/';
  const startModules = ['/src/App.tsx', '/src/db/client.ts'];
  return {
    name: 'dawa-app-modulepreload',
    apply: 'build',
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, ctx) {
        const bundle = ctx.bundle;
        if (!bundle) return;
        const chunks = Object.values(bundle).filter(
          (o): o is Rollup.OutputChunk => o.type === 'chunk',
        );
        const byFile = new Map(chunks.map((c) => [c.fileName, c]));
        const closure = (roots: Rollup.OutputChunk[]): Set<string> => {
          const seen = new Set<string>();
          const walk = (c: Rollup.OutputChunk | undefined) => {
            if (!c || seen.has(c.fileName)) return;
            seen.add(c.fileName);
            for (const f of c.imports) walk(byFile.get(f));
          };
          roots.forEach(walk);
          return seen;
        };
        const entry = closure(chunks.filter((c) => c.isEntry));
        const roots = startModules.map((m) =>
          chunks.find((c) => c.moduleIds.some((id) => id.replace(/\\/g, '/').endsWith(m))),
        );
        if (roots.some((c) => !c)) {
          throw new Error(`dawa-app-modulepreload: no chunk holds ${startModules.join(' or ')}`);
        }
        return [...closure(roots as Rollup.OutputChunk[])]
          .filter((f) => !entry.has(f))
          .map((f) => ({
            tag: 'link',
            attrs: { rel: 'modulepreload', crossorigin: true, href: `${base}${f}` },
            injectTo: 'head' as const,
          }));
      },
    },
  };
}

export default defineConfig({
  define: {
    __DAWA_BRAND__: JSON.stringify(brand),
    __DAWA_BRAND_HASH__: JSON.stringify(brandPackHash(brand)),
    __DAWA_LICENCE_PUBKEYS__: JSON.stringify(licencePublicKeys),
    /** True ONLY in staging and preview builds: the test licence, TEST banner and stamps (ADR-016). */
    __DAWA_TEST_MODE__: JSON.stringify(buildEnv.testMode),
    /** True ONLY in the public demo build (DAWA_ENV=demo). */
    __DAWA_DEMO__: JSON.stringify(buildEnv.demo),
    /** `production`, `staging` or `preview`. */
    __DAWA_BUILD_ENV__: JSON.stringify(buildEnv.name),
    /** Test builds only: "staging · dev/phase-1 · abc1234" (shown in the banner). */
    __DAWA_BUILD_LABEL__: JSON.stringify(buildEnv.label),
    /** The licence id a branded installer was built for (traceability only). */
    __DAWA_BUILD_LICENCE_ID__: JSON.stringify(process.env['DAWA_LICENCE_ID']?.trim() || null),
    __DAWA_ENABLE_SPIKES__: JSON.stringify(enableSpikes),
  },
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm'],
  },
  build: {
    rollupOptions: {
      output: {
        chunkFileNames: ocrChunkFileNames,
      },
    },
  },
  worker: {
    format: 'es',
    // The invoice photo reader runs in a worker (ocr.worker.ts): its bundle needs the same CPU-only
    // ONNX Runtime and the same OpenCV chunk name as the page's, so neither is precached.
    plugins: () => [opencvNoEvalPlugin(), ortCpuOnlyPlugin(), rewriteExternalOcrUrlsPlugin()],
    rollupOptions: {
      output: {
        chunkFileNames: ocrChunkFileNames,
      },
    },
  },
  plugins: [
    whisperRuntime(),
    react(),
    tailwindcss(),
    spikeHarnessGatePlugin(),
    opencvNoEvalPlugin(),
    ortCpuOnlyPlugin(),
    buildInfoPlugin(),
    testPagesPlugin(),
    countManifestPlugin(),
    linkManifestPlugin(),
    rewriteExternalOcrUrlsPlugin(),
    appModulePreloadPlugin(),
    {
      name: 'dawa-brand-html',
      transformIndexHtml(html) {
        return html
          .replace(/__DAWA_APP_NAME__/g, appDisplayName)
          .replace(/__DAWA_THEME_COLOR__/g, brand.colors.primary);
      },
    },
    VitePWA({
      strategies: 'generateSW',
      registerType: 'prompt',
      injectRegister: false,
      manifest: {
        name: appDisplayName,
        short_name: appShortName,
        description: brand.description,
        start_url: '/',
        display: 'standalone',
        background_color: brand.colors.background,
        theme_color: brand.colors.primary,
        icons: MANIFEST_ICONS,
      },
      workbox: {
        clientsClaim: true,
        skipWaiting: false,
        globPatterns: ['**/*.{js,mjs,css,html,ico,png,svg,webmanifest,wasm}'],
        // Keep initial POS app-shell precache lean; lazy OCR models & ORT WASM are served from
        // our own local origin on demand (and bundled locally in Tauri). Exclude OpenCV by its
        // dedicated filename since other packages emit dist-* chunks needed by the offline shell.
        globIgnores: [
          '**/assets/SpikeHarness*.js',
          '**/assets/*spike-harness*.js',
          '**/assets/ocr-runner*.js',
          '**/assets/ocr-extractor*.js',
          '**/assets/whisper.worker*.js',
          '**/assets/whisper-gpu-*',
          '**/assets/ocr.worker*.js',
          '**/assets/ocr-opencv-*.js',
          '**/assets/worker-entry-*.js',
          '**/assets/ort*.js',
          '**/assets/ort*.wasm',
          'ocr-models/**',
          'ort/**',
          // Never loaded: the app opens SQLite through oo1 on the SAH pool, not through Worker1, and
          // without COOP/COEP the "opfs" VFS (and its proxy worker) is never installed (review R3-P8).
          '**/assets/sqlite3-worker1-*.js',
          '**/assets/sqlite3-opfs-async-proxy-*.js',
        ],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        navigateFallback: 'index.html',
        // Only the app's own pages get the app shell. A file address (a script, a model, the
        // worker itself) is never answered with index.html: a missing file stays a plain 404, so
        // it reads as missing (and the app's recovery can act) instead of as a broken page.
        navigateFallbackDenylist: [
          /^\/assets\//,
          /^\/ocr-models\//,
          /^\/ort\//,
          /^\/zxing\//,
          /^\/sw\.js$/,
          /^\/workbox-[^/]*\.js$/,
        ],
        runtimeCaching: [
          {
            urlPattern: /\/assets\/whisper(?:\.worker-|-gpu-)/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'dawa-whisper-runtime',
              expiration: { maxEntries: 6 },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            urlPattern: ({ url }) =>
              url.pathname.startsWith('/ocr-models/') ||
              url.pathname.startsWith('/ort/') ||
              url.pathname.includes('/assets/ort') ||
              url.pathname.includes('ocr-extractor') ||
              url.pathname.includes('/assets/ocr.worker') ||
              url.pathname.includes('/assets/ocr-opencv-') ||
              url.pathname.includes('worker-entry-'),
            handler: 'CacheFirst',
            options: {
              cacheName: 'dawa-ocr-pack-v1',
              expiration: {
                maxEntries: 28,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
              plugins: [
                {
                  // Never keep a web page under a reader file's address: a script answered with
                  // HTML can never run, and CacheFirst would serve that copy for a year.
                  cacheWillUpdate: async ({ response }) =>
                    (response.headers.get('content-type') ?? '').includes('text/html')
                      ? null
                      : response,
                },
              ],
            },
          },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    strictPort: true,
  },
});
