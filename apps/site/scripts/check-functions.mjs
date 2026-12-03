#!/usr/bin/env node
/**
 * Proves the Pages Function bundles the way Cloudflare will bundle it (esbuild, worker conditions):
 * every import resolves (including @dawa/licensing's built dist), and nothing needs a Node-only module.
 * A broken import is caught here, in CI, not after a dashboard deploy.
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const viaVite = createRequire(createRequire(import.meta.url).resolve('vite'));
const esbuild = viaVite('esbuild');

const result = await esbuild.build({
  entryPoints: [resolve(here, '../functions/api/activation-request.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  conditions: ['worker', 'browser'],
  logLevel: 'silent',
});
const code = result.outputFiles[0].text;
const nodeImports = code.match(/from\s*["']node:[a-z/]+["']/g) ?? [];
if (nodeImports.length > 0) {
  console.error(
    `[site:functions] FAILED: the Function imports Node-only modules: ${nodeImports.join(', ')}`,
  );
  process.exit(1);
}
if (!/onRequest/.test(code)) {
  console.error('[site:functions] FAILED: no onRequest export in the bundle');
  process.exit(1);
}
console.log(
  `[site:functions] OK: bundles (${String(Math.round(code.length / 1024))} KB unminified)`,
);
