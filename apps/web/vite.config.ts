import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brandPackHash, parseBrandPack } from '@dawa/licensing';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin, type Rollup } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { isPagesBuild, resolveBuildEnv } from '../../scripts/build-env.mjs';
import { oldWebviewCss } from '../../scripts/lib/old-webview-css.mjs';
import { opencvNoEvalPlugin } from '../../scripts/lib/opencv-no-eval-plugin.mjs';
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

/**
 * The phone app runs in the phone's own Android System WebView, which can be years older than the
 * WebView2 or Chrome of a computer. Tauri names the platform while it builds the page for the APK, and
 * only then: the script is written for Chrome 80, src/old-webview.ts adds what else is missing before
 * the app and at the top of each worker, and the stylesheet is rewritten (old-webview-css.mjs). The
 * oldest version that may open is in PhonePlugin.kt. Every other build is unchanged.
 *
 * The ordinary build of the PDF reader needs a browser newer than most phones have, so the phone gets
 * the package's own build for older ones, with its worker made like the app's other workers.
 */
const androidBuild = process.env['TAURI_ENV_PLATFORM'] === 'android';
const OLDEST_WEBVIEW = 83;

function oldWebviewPlugin(where: 'page' | 'worker'): Plugin {
  const patch = resolve(__dirname, 'src/old-webview.ts').replace(/\\/g, '/');
  const entries = new Set<string>();
  let patched = false;
  return {
    name: 'dawa-old-webview',
    apply: 'build',
    enforce: 'post',
    buildStart() {
      if (where === 'page') {
        this.emitFile({ type: 'chunk', id: patch, name: 'old-webview' });
      }
    },
    resolveId: {
      order: 'pre',
      handler(source, _importer, { isEntry }) {
        if (isEntry && where === 'worker') entries.add(source.replace(/[?#].*$/, ''));
        return null;
      },
    },
    transform(code, id) {
      if (!entries.has(id.replace(/[?#].*$/, ''))) return null;
      patched = true;
      return { code: `import ${JSON.stringify(patch)};\n${code}`, map: null };
    },
    buildEnd(error) {
      if (!error && where === 'worker' && !patched)
        throw new Error(`dawa-old-webview: not in the worker ${[...entries].join(', ')}`);
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, { bundle = {} }) {
        const own = Object.values(bundle).find(
          (o) => o.type === 'chunk' && o.facadeModuleId?.replace(/\\/g, '/') === patch,
        );
        if (!own) throw new Error('dawa-old-webview: its chunk is missing');
        // Its own script, in front: module scripts run in the order of the page.
        return [
          {
            tag: 'script',
            attrs: { type: 'module', crossorigin: true, src: `/${own.fileName}` },
            injectTo: 'head-prepend',
          },
        ];
      },
    },
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type === 'asset' && item.fileName.endsWith('.css')) {
          item.source = oldWebviewCss(
            typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString(),
            OLDEST_WEBVIEW,
          );
        }
      }
    },
  };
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
  ...(androidBuild && {
    resolve: {
      alias: [
        { find: /^pdfjs-dist$/, replacement: 'pdfjs-dist/legacy/build/pdf.mjs' },
        {
          find: /^pdfjs-dist\/build\/pdf\.worker\.min\.mjs\?url$/,
          replacement: 'pdfjs-dist/legacy/build/pdf.worker.mjs?worker&url',
        },
      ],
    },
  }),
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm'],
  },
  build: {
    ...(androidBuild && {
      target: 'chrome80',
      cssTarget: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
    }),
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
    plugins: () => [
      opencvNoEvalPlugin(),
      ortCpuOnlyPlugin(),
      rewriteExternalOcrUrlsPlugin(),
      ...(androidBuild ? [oldWebviewPlugin('worker')] : []),
    ],
    rollupOptions: {
      output: {
        chunkFileNames: ocrChunkFileNames,
      },
    },
  },
  plugins: [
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
    // The full demo till can exercise the same readers without granting camera
    // or microphone access. No samples are shipped in real till builds.
    buildEnv.demo && {
      name: 'dawa-demo-labels',
      generateBundle() {
        for (const file of [
          'receive.png',
          'receive-batch.pcm',
          'receive-expiry.pcm',
          'count.png',
          'count-batch.pcm',
          'count-expiry.pcm',
          'quantity.pcm',
          'delivery-quantity.pcm',
          'stock-line.pcm',
        ]) {
          this.emitFile({
            type: 'asset',
            fileName: 'label-examples/' + file,
            source: readFileSync(resolve(__dirname, 'label-fixtures', file)),
          });
        }
      },
    },
    ...(androidBuild ? [oldWebviewPlugin('page')] : []),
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
        globPatterns: [
          '**/*.{js,mjs,css,html,ico,png,svg,webmanifest,wasm}',
          'label-examples/*.pcm',
        ],
        // Keep initial POS app-shell precache lean; lazy OCR models & ORT WASM are served from
        // our own local origin on demand (and bundled locally in Tauri). Exclude OpenCV by its
        // dedicated filename since other packages emit dist-* chunks needed by the offline shell.
        globIgnores: [
          '**/assets/SpikeHarness*.js',
          '**/assets/*spike-harness*.js',
          '**/assets/ocr-runner*.js',
          // The small invoice extractor is also imported through the preloaded app shell.
          // Cache it up front so an offline phone reload never has to request it.
          '**/assets/ocr.worker*.js',
          '**/assets/ocr-opencv-*.js',
          '**/assets/worker-entry-*.js',
          '**/assets/ort*.js',
          '**/assets/ort*.wasm',
          'label-speech/**',
          'ocr-models/**',
          'ort/**',
          // Never loaded: the app opens SQLite through oo1 on the SAH pool, not through Worker1, and
          // without COOP/COEP the "opfs" VFS (and its proxy worker) is never installed (review R3-P8).
          '**/assets/sqlite3-worker1-*.js',
          '**/assets/sqlite3-opfs-async-proxy-*.js',
        ],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        navigateFallback: 'index.html',
        // Only the app's own pages get the app shell. A file address (a script, a model, the
        // worker itself) is never answered with index.html: a missing file stays a plain 404, so
        // it reads as missing (and the app's recovery can act) instead of as a broken page.
        navigateFallbackDenylist: [
          /^\/assets\//,
          /^\/label-speech\//,
          /^\/ocr-models\//,
          /^\/ort\//,
          /^\/zxing\//,
          /^\/sw\.js$/,
          /^\/workbox-[^/]*\.js$/,
        ],
        runtimeCaching: [
          {
            urlPattern: ({ url }) =>
              url.pathname.startsWith('/label-speech/') ||
              url.pathname.startsWith('/ocr-models/') ||
              url.pathname.startsWith('/ort/') ||
              url.pathname.includes('/assets/ort') ||
              url.pathname.includes('/assets/ocr.worker') ||
              url.pathname.includes('/assets/ocr-opencv-') ||
              url.pathname.includes('worker-entry-'),
            handler: 'CacheFirst',
            options: {
              cacheName: 'dawa-ocr-pack-v1',
              expiration: {
                maxEntries: 80,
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
