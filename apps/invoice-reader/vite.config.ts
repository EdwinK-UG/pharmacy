import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { isPagesBuild, resolveBuildEnv } from '../../scripts/build-env.mjs';
import { opencvNoEvalPlugin } from '../../scripts/lib/opencv-no-eval-plugin.mjs';
import { ortCpuOnlyPlugin } from '../../scripts/lib/ort-cpu-only-plugin.mjs';
import { INVOICE_READER_CONFIG } from './src/config.js';

const buildEnv = resolveBuildEnv(process.env);
const appDisplayName = buildEnv.testMode
  ? `${INVOICE_READER_CONFIG.appName} TEST`
  : INVOICE_READER_CONFIG.appName;
const appShortName = buildEnv.testMode
  ? `${INVOICE_READER_CONFIG.shortName} TEST`
  : INVOICE_READER_CONFIG.shortName;

/** Rewrites hardcoded third-party CDN fallback URLs in PaddleOCR / ORT to our own origin. */
function rewriteExternalOcrUrlsPlugin(): Plugin {
  const rewrite = (code: string) =>
    code
      .replace(
        /https:\/\/paddle-model-ecology\.bj\.bcebos\.com\/paddlex\/official_inference_model\/paddle3\.0\.0\//g,
        '/ocr-models/',
      )
      .replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/onnxruntime-web@[^/]+\/dist\//g, '/ort/');

  return {
    name: 'dawa-invoice-reader-rewrite-ocr-urls',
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

/** Home-screen icons (the DawaTill ones): Chrome offers "Install" only with a 192 and a 512 icon. */
const MANIFEST_ICONS = [
  { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
];

/**
 * Writes `dawa-build.json` (environment and test-mode flag, never a key or secret), as apps/web
 * does, so `scripts/check-dist.mjs --deploy --expect <env>` can prove what was built before a
 * Cloudflare Pages deploy.
 */
function buildInfoPlugin(): Plugin {
  return {
    name: 'dawa-invoice-reader-build-info',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'dawa-build.json',
        source: `${JSON.stringify(
          {
            app: INVOICE_READER_CONFIG.appName,
            env: buildEnv.name,
            testMode: buildEnv.testMode,
            label: buildEnv.label,
            pages: isPagesBuild(process.env),
          },
          null,
          2,
        )}\n`,
      });
    },
  };
}

function ocrChunkFileNames(chunk: { name: string; moduleIds: readonly string[] }): string {
  return chunk.name === 'dist' &&
    chunk.moduleIds.some((id) => id.includes('/@techstark/opencv-js/'))
    ? 'assets/ocr-opencv-[hash].js'
    : 'assets/[name]-[hash].js';
}

export default defineConfig({
  define: {
    __DAWA_LICENCE_PUBKEYS__: JSON.stringify(buildEnv.licenceKeys),
    __DAWA_TEST_MODE__: JSON.stringify(buildEnv.testMode),
    __DAWA_BUILD_ENV__: JSON.stringify(buildEnv.name),
    __DAWA_BUILD_LABEL__: JSON.stringify(buildEnv.label),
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
    plugins: () => [opencvNoEvalPlugin(), ortCpuOnlyPlugin(), rewriteExternalOcrUrlsPlugin()],
    rollupOptions: {
      output: {
        chunkFileNames: ocrChunkFileNames,
      },
    },
  },
  plugins: [
    react(),
    tailwindcss(),
    opencvNoEvalPlugin(),
    ortCpuOnlyPlugin(),
    rewriteExternalOcrUrlsPlugin(),
    buildInfoPlugin(),
    {
      name: 'dawa-invoice-reader-html',
      transformIndexHtml(html) {
        return html.replace(/__DAWA_READER_NAME__/g, appDisplayName);
      },
    },
    VitePWA({
      strategies: 'generateSW',
      registerType: 'prompt',
      injectRegister: false,
      manifest: {
        name: appDisplayName,
        short_name: appShortName,
        description: INVOICE_READER_CONFIG.description,
        start_url: '/',
        display: 'standalone',
        background_color: INVOICE_READER_CONFIG.backgroundColor,
        theme_color: INVOICE_READER_CONFIG.themeColor,
        icons: MANIFEST_ICONS,
      },
      workbox: {
        clientsClaim: true,
        skipWaiting: false,
        globPatterns: ['**/*.{js,mjs,css,html,ico,png,svg,webmanifest}'],
        globIgnores: [
          // The free cloud reader's server part runs on Cloudflare, never in the browser.
          '_worker.js',
          '**/assets/ocr-extractor*.js',
          '**/assets/ocr.worker*.js',
          '**/assets/ocr-opencv-*.js',
          '**/assets/worker-entry-*.js',
          '**/assets/ort*.js',
          '**/assets/ort*.wasm',
          'ocr-models/**',
          'ort/**',
        ],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [
          /^\/api\//,
          /^\/assets\//,
          /^\/ocr-models\//,
          /^\/ort\//,
          /^\/sw\.js$/,
          /^\/workbox-[^/]*\.js$/,
        ],
        runtimeCaching: [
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
              cacheName: 'dawa-invoice-reader-ocr-v1',
              expiration: {
                maxEntries: 28,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
              plugins: [
                {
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
    port: 5175,
    strictPort: true,
  },
});
