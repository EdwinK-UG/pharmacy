import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Preserve the worker's relative imports under the app's own CSP, including Tauri.
const web = fileURLToPath(new URL('../apps/web/', import.meta.url));
const target = resolve(web, 'public/voice-v1');
mkdirSync(resolve(target, 'wasm'), { recursive: true });
for (const file of ['index.js', 'worker.js', 'wasm/whisper-node.js', 'wasm/whisper-node.wasm']) {
  copyFileSync(resolve(web, 'node_modules/@fugood/node-whisper-wasm', file), resolve(target, file));
}
