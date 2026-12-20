import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { cpSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const dir = fileURLToPath(new URL('../apps/web/public/ocr-models/layout-v1/', import.meta.url));
const runtime = {
  'numpy-2.2.5-cp313-cp313-pyodide_2025_0_wasm32.whl':
    '3db3c4f3e0448f4d62a85c262692f1260ccd8a91335442bd2442f21ffeddb558',
  'pyodide-lock.json': 'f6e6f42f451f42affbbcddb00e8c9a3278dcbf399f57aab9f3f568839a7ff4a6',
  'opencv_python-4.11.0.86-cp313-cp313-pyodide_2025_0_wasm32.whl':
    'a92d8984ec1468e99894a24f714ed90980dd263acb8c232aa18cf9378a3fdeb8',
  'python_stdlib.zip': '71fee17f88a6260ec8c9c7c063533ee59c021fdc88a1ce76247378d3c4a35f4c',
  'pyodide.asm.js': 'b22e5831eade9ff10e6fe2c811c68688cd91f10154377b4f80debcf5bafa1e56',
  'pyodide.js': '24a458425dcb4ea9836eb5ce26701d18cb769374e2b79247602ba605bf093278',
  'pyodide.asm.wasm': '5effb6a1a6cc4a1a85bec4622701aa797c031e1de923cbbaf2ad47abdc4ab325',
};
cpSync(new URL('../packages/multilayout/', import.meta.url), dir, { recursive: true });
for (const [file, digest] of Object.entries(runtime)) {
  const bytes = gunzipSync(
    readFileSync(new URL('./vendor/pyodide/' + file + '.gz', import.meta.url)),
  );
  if (createHash('sha256').update(bytes).digest('hex') !== digest)
    throw Error('Invalid pinned runtime: ' + file);
  writeFileSync(join(dir, file), bytes);
}
// No remote package fallback or string evaluation, including unused Emscripten helpers.
for (const f of ['pyodide.asm.js', 'pyodide.js']) {
  const original = readFileSync(join(dir, f), 'utf8');
  const local = original
    .replace('https://cdn.jsdelivr.net/pyodide/v${L}/full/', './')
    .replace(/\beval\(/g, 'blockedDynamicCode(');
  writeFileSync(
    join(dir, f),
    'function blockedDynamicCode(){throw Error("Dynamic code disabled")}\n' + local,
  );
}
