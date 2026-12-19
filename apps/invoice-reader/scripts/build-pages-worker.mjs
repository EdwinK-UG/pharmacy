#!/usr/bin/env node
/**
 * Adds the free cloud reader's server part to the Invoice Reader's build output (ADR-036):
 *
 *   dist/_worker.js    the Pages Function (Pages "advanced mode"), bundled from
 *                      apps/cloud-reader/src/free-reader/pages-entry.ts: the same invoice prompt,
 *                      parsing and reply as the licensed cloud reader, with Gemini as the model;
 *   dist/_routes.json  sends ONLY /api/cloud-read/* to it; every other file is served by Pages as
 *                      before, without running any code.
 *
 * The code runs only on Cloudflare's servers: the browser never downloads it, and the Gemini key
 * is a Pages secret it reads at run time, never part of any file. With FREE_CLOUD_READER unset (the
 * default) it answers "not available" and the app shows no cloud button.
 *
 * esbuild comes through wrangler, as in apps/cloud-reader/scripts/check-bundle.mjs.
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, '../dist');
const requireFromRoot = createRequire(resolve(here, '../../../package.json'));
const viaWrangler = createRequire(requireFromRoot.resolve('wrangler'));
const esbuild = viaWrangler('esbuild');

const result = await esbuild.build({
  entryPoints: [resolve(here, '../../cloud-reader/src/free-reader/pages-entry.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  mainFields: ['module', 'main'],
  conditions: ['worker', 'browser'],
  legalComments: 'none',
  logLevel: 'silent',
});
const code = result.outputFiles[0].text;

const problems = [];
if (/\bfrom\s*["']node:|require\(["']node:/.test(code)) {
  problems.push('it needs a Node module (Pages Functions here run without nodejs_compat)');
}
if (/@anthropic-ai|anthropic\.com/.test(code)) {
  problems.push('it includes the Anthropic SDK or address (the free reader only talks to Google)');
}
if (/AIza[0-9A-Za-z_-]{20,}/.test(code)) {
  problems.push('it contains text shaped like a Google API key');
}
if (problems.length > 0) {
  console.error('[invoice-reader] FAILED: the free cloud reader bundle is wrong:');
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}

writeFileSync(resolve(dist, '_worker.js'), code);
writeFileSync(
  resolve(dist, '_routes.json'),
  `${JSON.stringify({ version: 1, include: ['/api/cloud-read/*'], exclude: [] }, null, 2)}\n`,
);
console.log(
  `[invoice-reader] free cloud reader: _worker.js ${(code.length / 1024).toFixed(1)} KB, _routes.json /api/cloud-read/* only`,
);
