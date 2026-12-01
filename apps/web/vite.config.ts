import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brandPackHash, parseBrandPack } from '@dawa/licensing';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const __dirname = dirname(fileURLToPath(import.meta.url));
const brandName = process.env['DAWA_BRAND']?.trim() || 'default';
const brandPath = resolve(__dirname, '../../brand', `${brandName}.json`);
const brand = parseBrandPack(JSON.parse(readFileSync(brandPath, 'utf8')) as unknown);
/**
 * The licence PUBLIC keys this build trusts (comma-separated hex, `VITE_LICENCE_PUBKEYS`). They are
 * public by nature and set by the build job; the signing key never enters this repository.
 * A build with none trusts no licence, so it cannot sell (Q11).
 */
const licencePublicKeys = (process.env['VITE_LICENCE_PUBKEYS'] ?? '')
  .split(',')
  .map((k) => k.trim().toLowerCase())
  .filter((k) => /^[0-9a-f]{64}$/.test(k));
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

export default defineConfig({
  define: {
    __DAWA_BRAND__: JSON.stringify(brand),
    __DAWA_BRAND_HASH__: JSON.stringify(brandPackHash(brand)),
    __DAWA_LICENCE_PUBKEYS__: JSON.stringify(licencePublicKeys),
    /** The licence id a branded installer was built for (traceability only). */
    __DAWA_BUILD_LICENCE_ID__: JSON.stringify(process.env['DAWA_LICENCE_ID']?.trim() || null),
    __DAWA_ENABLE_SPIKES__: JSON.stringify(enableSpikes),
  },
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm'],
  },
  worker: {
    format: 'es',
    plugins: () => [rewriteExternalOcrUrlsPlugin()],
  },
  plugins: [
    react(),
    tailwindcss(),
    spikeHarnessGatePlugin(),
    rewriteExternalOcrUrlsPlugin(),
    {
      name: 'dawa-brand-html',
      transformIndexHtml(html) {
        return html
          .replace(/__DAWA_APP_NAME__/g, brand.appName)
          .replace(/__DAWA_THEME_COLOR__/g, brand.colors.primary);
      },
    },
    VitePWA({
      strategies: 'generateSW',
      registerType: 'prompt',
      injectRegister: false,
      manifest: {
        name: brand.appName,
        short_name: brand.shortName,
        description: brand.description,
        start_url: '/',
        display: 'standalone',
        background_color: brand.colors.background,
        theme_color: brand.colors.primary,
      },
      workbox: {
        clientsClaim: true,
        skipWaiting: false,
        globPatterns: ['**/*.{js,mjs,css,html,ico,png,svg,webmanifest,wasm}'],
        // Keep initial POS app-shell precache lean; lazy OCR models & ORT WASM are served from
        // our own local origin on demand (and bundled locally in Tauri).
        globIgnores: [
          '**/assets/SpikeHarness*.js',
          '**/assets/*spike-harness*.js',
          '**/assets/ocr-runner*.js',
          '**/assets/ocr-extractor*.js',
          '**/assets/dist-*.js',
          '**/assets/worker-entry-*.js',
          '**/assets/ort*.js',
          '**/assets/ort*.wasm',
          'ocr-models/**',
          'ort/**',
        ],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        navigateFallback: 'index.html',
        runtimeCaching: [
          {
            urlPattern: ({ url }) =>
              url.pathname.startsWith('/ocr-models/') ||
              url.pathname.startsWith('/ort/') ||
              url.pathname.includes('/assets/ort') ||
              url.pathname.includes('ocr-extractor') ||
              url.pathname.includes('/assets/dist-') ||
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
