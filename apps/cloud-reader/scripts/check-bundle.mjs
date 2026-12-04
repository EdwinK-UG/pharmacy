#!/usr/bin/env node
/**
 * Proves the Worker bundles the way Cloudflare will bundle it (esbuild, worker conditions): every
 * import resolves (including the built @dawa/licensing and the Anthropic SDK) and no Node-only
 * module is needed. Also proves no secret-looking key text is in the bundle.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const requireFromRoot = createRequire(resolve(here, '../../../package.json'));
const viaVite = createRequire(requireFromRoot.resolve('wrangler'));
const esbuild = viaVite('esbuild');

const result = await esbuild.build({
  entryPoints: [resolve(here, '../src/index.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  conditions: ['worker', 'browser'],
  // Cloudflare's nodejs_compat flag (wrangler.toml) provides node:* for the SDK's optional
  // credential helpers; the bundle may reference them but must not need anything else.
  external: ['node:*'],
  logLevel: 'silent',
});
const code = result.outputFiles[0].text;
const wranglerToml = readFileSync(resolve(here, '../wrangler.toml'), 'utf8');
if (!/compatibility_flags\s*=\s*\[[^\]]*"nodejs_compat"/.test(wranglerToml)) {
  console.error(
    '[cloud-reader] FAILED: wrangler.toml must set compatibility_flags = ["nodejs_compat"]',
  );
  process.exit(1);
}
// The phone link's Durable Object (ADR-023) must be declared (binding and SQLite migration) for
// production AND staging, and the class must be exported by the entry module.
for (const section of ['', 'env.staging.']) {
  const bind = new RegExp(
    `\\[\\[${section.replace('.', '\\.')}durable_objects\\.bindings\\]\\][^\\[]*name\\s*=\\s*"LINKS"[^\\[]*class_name\\s*=\\s*"LinkSession"`,
  );
  const migr = new RegExp(
    `\\[\\[${section.replace('.', '\\.')}migrations\\]\\][^\\[]*new_sqlite_classes\\s*=\\s*\\[[^\\]]*"LinkSession"`,
  );
  if (!bind.test(wranglerToml) || !migr.test(wranglerToml)) {
    console.error(
      `[cloud-reader] FAILED: wrangler.toml must declare the LINKS Durable Object binding and its new_sqlite_classes migration under [${section || 'top level'}]`,
    );
    process.exit(1);
  }
}
if (!/export\s*{[^}]*LinkSession/.test(code)) {
  console.error('[cloud-reader] FAILED: the bundle does not export the LinkSession class');
  process.exit(1);
}
if (/sk-ant-[A-Za-z0-9_-]{10,}/.test(code)) {
  console.error('[cloud-reader] FAILED: the bundle contains something that looks like an API key');
  process.exit(1);
}
if (!/export\s*{[^}]*default/.test(code)) {
  console.error('[cloud-reader] FAILED: no default export in the bundle');
  process.exit(1);
}
console.log(`[cloud-reader] OK: bundles (${String(Math.round(code.length / 1024))} KB unminified)`);
