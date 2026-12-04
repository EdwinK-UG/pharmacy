// Builds the pack-reader evaluation page (apps/web/pack-eval.html) with the web app's own config, so
// the OCR runtime, the model paths (/ocr-models/, /ort/) and the offline rewrites are the shipped
// ones. Only the entry page and the output folder differ. Used by scripts/pack-eval.mjs.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFromFile, mergeConfig } from 'vite';

const web = dirname(fileURLToPath(import.meta.url));
const loaded = await loadConfigFromFile(
  { command: 'build', mode: 'production' },
  resolve(web, 'vite.config.ts'),
  web,
);
if (!loaded) throw new Error('apps/web/vite.config.ts not found');
const base = loaded.config;
// No service worker or PWA manifest for an evaluation page.
const plugins = (base.plugins ?? []).flat(Infinity).filter((p) => {
  const name = p && typeof p === 'object' && 'name' in p ? String(p.name) : '';
  return !name.startsWith('vite-plugin-pwa');
});

export default mergeConfig(
  { ...base, plugins },
  {
    root: web,
    build: {
      outDir: 'dist-eval',
      emptyOutDir: true,
      rollupOptions: { input: resolve(web, 'pack-eval.html') },
    },
  },
);
