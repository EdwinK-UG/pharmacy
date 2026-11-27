import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrandConfig } from '@dawa/licensing';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const __dirname = dirname(fileURLToPath(import.meta.url));
const brandName = process.env['DAWA_BRAND']?.trim() || 'default';
const brandPath = resolve(__dirname, '../../brand', `${brandName}.json`);
const brand = JSON.parse(readFileSync(brandPath, 'utf8')) as BrandConfig;

export default defineConfig({
  define: {
    __DAWA_BRAND__: JSON.stringify(brand),
  },
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm'],
  },
  worker: {
    format: 'es',
  },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'dawa-brand-html',
      transformIndexHtml(html) {
        return html
          .replace(/__DAWA_APP_NAME__/g, brand.appName)
          .replace(/__DAWA_THEME_COLOR__/g, brand.themeColor);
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
        background_color: brand.backgroundColor,
        theme_color: brand.themeColor,
      },
      workbox: {
        clientsClaim: true,
        skipWaiting: false,
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webmanifest}'],
        // Keep initial POS app-shell precache lean; lazy OCR runtime chunks are cached on demand.
        globIgnores: [
          '**/assets/SpikeHarness*.js',
          '**/assets/ocr-runner*.js',
          '**/assets/worker-entry-*.js',
          '**/assets/ort*.js',
        ],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        navigateFallback: 'index.html',
      },
    }),
  ],
  server: {
    port: 5173,
    strictPort: true,
  },
});
