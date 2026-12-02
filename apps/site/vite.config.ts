import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { sitePlugin } from './plugins/site-plugin.js';

const root = dirname(fileURLToPath(import.meta.url));

/** A static multi-page site: no framework, no runtime dependency, one small script per page. */
export default defineConfig({
  root,
  plugins: [tailwindcss(), sitePlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    rollupOptions: {
      input: {
        home: resolve(root, 'index.html'),
        activate: resolve(root, 'activate/index.html'),
        received: resolve(root, 'activate/received/index.html'),
        download: resolve(root, 'download/index.html'),
        privacy: resolve(root, 'privacy/index.html'),
        notFound: resolve(root, '404.html'),
      },
    },
  },
});
