#!/usr/bin/env node
/**
 * Proves the Worker bundles the way Cloudflare will bundle it (esbuild, worker conditions): every
 * import resolves (including the built @dawa/licensing) and no Node-only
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
  // Cloudflare's nodejs_compat flag (wrangler.toml) provides node:*; the bundle may reference them
  // but must not need anything else.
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
// The Durable Objects (phone link ADR-023, cloud sync ADR-026) must be declared (binding and
// SQLite migration) for production AND staging, and each class must be exported by the entry module.
const OBJECTS = [
  { binding: 'LINKS', className: 'LinkSession', tag: 'v1-phone-link' },
  { binding: 'SYNC', className: 'TenantSync', tag: 'v2-tenant-sync' },
];
for (const section of ['', 'env.staging.']) {
  const esc = section.replace('.', '\\.');
  for (const o of OBJECTS) {
    const bind = new RegExp(
      `\\[\\[${esc}durable_objects\\.bindings\\]\\][^\\[]*name\\s*=\\s*"${o.binding}"[^\\[]*class_name\\s*=\\s*"${o.className}"`,
    );
    const migr = new RegExp(
      `\\[\\[${esc}migrations\\]\\][^\\[]*tag\\s*=\\s*"${o.tag}"[^\\[]*new_sqlite_classes\\s*=\\s*\\[[^\\]]*"${o.className}"`,
    );
    if (!bind.test(wranglerToml) || !migr.test(wranglerToml)) {
      console.error(
        `[cloud-reader] FAILED: wrangler.toml must declare the ${o.binding} Durable Object binding and its ${o.tag} new_sqlite_classes migration under [${section || 'top level'}]`,
      );
      process.exit(1);
    }
  }
}
for (const o of OBJECTS) {
  if (!new RegExp(`export\\s*{[^}]*${o.className}`).test(code)) {
    console.error(`[cloud-reader] FAILED: the bundle does not export the ${o.className} class`);
    process.exit(1);
  }
}
// Production must never accept the test licence; staging never binds
// production resources (the production KV namespace id appears once, outside [env.staging]).
const stagingAt = wranglerToml.indexOf('[env.staging]');
const prodPart = wranglerToml.slice(0, stagingAt);
const stagingPart = wranglerToml.slice(stagingAt);
if (!/^ALLOW_TEST_LICENCE\s*=\s*"false"/m.test(prodPart)) {
  console.error('[cloud-reader] FAILED: production must set ALLOW_TEST_LICENCE = "false"');
  process.exit(1);
}
for (const id of prodPart.match(/\bid\s*=\s*"([0-9a-f]{32})"/g) ?? []) {
  if (stagingPart.includes(id.replace(/^.*"([0-9a-f]{32})"$/, '$1'))) {
    console.error('[cloud-reader] FAILED: staging binds a production KV namespace');
    process.exit(1);
  }
}
// Cloud sync stays off in production until the separate production-switch commit (ADR-026).
if (!/^SYNC_ENABLED\s*=\s*"false"/m.test(prodPart)) {
  console.error(
    '[cloud-reader] FAILED: production must set SYNC_ENABLED = "false" until the separate production-switch commit (ADR-026)',
  );
  process.exit(1);
}
// The per-IP limit for sync calls without a licence must be the real (shared) one in both Workers:
// without the binding, only a per-isolate counter applies (routes.ts ipAllowed).
if (!/^\[\[ratelimits\]\]\s*\nname\s*=\s*"SYNC_UNAUTH_LIMIT"/m.test(prodPart)) {
  console.error('[cloud-reader] FAILED: production must declare the SYNC_UNAUTH_LIMIT rate limit');
  process.exit(1);
}
if (!/^\[\[env\.staging\.ratelimits\]\]\s*\nname\s*=\s*"SYNC_UNAUTH_LIMIT"/m.test(stagingPart)) {
  console.error('[cloud-reader] FAILED: staging must declare the SYNC_UNAUTH_LIMIT rate limit');
  process.exit(1);
}
if (/pattern\s*=\s*"reader\.dawatill\.app"/.test(stagingPart)) {
  console.error('[cloud-reader] FAILED: staging claims the production address');
  process.exit(1);
}
// Workers Logs must stay on: a deploy replaces the dashboard setting with this file, so without
// it every deploy would switch the logs off again. Staging inherits it and must not undo it.
if (!/^\[observability\]\s*\nenabled\s*=\s*true\s*$/m.test(prodPart)) {
  console.error('[cloud-reader] FAILED: wrangler.toml must set [observability] enabled = true');
  process.exit(1);
}
if (/^\[env\.staging\.observability/m.test(stagingPart) || /observability\s*=/.test(stagingPart)) {
  console.error('[cloud-reader] FAILED: staging must inherit [observability], not override it');
  process.exit(1);
}
// Each Worker names its cloud reader on purpose, so a missing or misspelt value can't quietly
// change which service is called.
const PROVIDER = /^MODEL_PROVIDER\s*=\s*"(gemini|deepseek)"/m;
for (const [where, part] of [
  ['production', prodPart],
  ['staging', stagingPart],
]) {
  if (!PROVIDER.test(part)) {
    console.error(`[cloud-reader] FAILED: ${where} must set MODEL_PROVIDER (gemini, deepseek)`);
    process.exit(1);
  }
}
// An Amazon Bedrock API key (ABSK...) is a secret too: never in the bundle or in wrangler.toml.
if (/ABSK[A-Za-z0-9+/=]{20,}/.test(code) || /ABSK[A-Za-z0-9+/=]{20,}/.test(wranglerToml)) {
  console.error('[cloud-reader] FAILED: something that looks like a Bedrock API key is committed');
  process.exit(1);
}
// Google API keys start AIza; DeepSeek and Anthropic keys start sk-. Never in the bundle or here.
const KEY = /AIza[0-9A-Za-z_-]{30,}|sk-ant-[A-Za-z0-9_-]{10,}|\bsk-[0-9a-f]{32}\b/;
if (KEY.test(code) || KEY.test(wranglerToml)) {
  console.error('[cloud-reader] FAILED: the bundle contains something that looks like an API key');
  process.exit(1);
}
if (!/export\s*{[^}]*default/.test(code)) {
  console.error('[cloud-reader] FAILED: no default export in the bundle');
  process.exit(1);
}
console.log(`[cloud-reader] OK: bundles (${String(Math.round(code.length / 1024))} KB unminified)`);
