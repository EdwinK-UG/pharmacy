#!/usr/bin/env node
/**
 * The Cloudflare Pages build (`pnpm cf:build`; docs/hosting/CLOUDFLARE.md). Cloudflare's own Git
 * integration runs this: no GitHub Actions minutes are used.
 *
 *   1. builds ONLY @dawa/web and the workspace packages it needs (turbo `--filter=@dawa/web...`);
 *      the OCR models and WASM are prepared by the web build (`scripts/prepare-ocr-assets.mjs`);
 *   2. works out which environment this is (production, staging or preview) from the Pages
 *      variables, exactly as vite.config.ts did, and checks the OUTPUT agrees: the right
 *      environment, every file Pages needs, no file over 25 MiB, and, for production, no test-mode
 *      code in it (ADR-016). A build that fails here is never deployed: Pages keeps the last good one.
 *
 * Output folder: apps/web/dist. Needs Node 22 and pnpm (see .node-version, package.json).
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env, DAWA_PAGES_BUILD: '1' };

function run(cmd, args) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: root, env, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`\n[cf:build] FAILED: ${cmd} ${args.join(' ')} (exit ${String(r.status)})`);
    process.exit(r.status ?? 1);
  }
}

const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(
    `[cf:build] Node ${process.versions.node} is too old: set NODE_VERSION=22 in the Pages project.`,
  );
  process.exit(1);
}

// Only the web app and what it depends on (not the desktop shell, the CLI tools or e2e).
run(process.execPath, [
  resolve(root, 'node_modules/turbo/bin/turbo'),
  'run',
  'build',
  '--filter=@dawa/web...',
]);

// The licensing package is built now, so the shared resolver can be loaded.
const { resolveBuildEnv } = await import('./build-env.mjs');
const be = resolveBuildEnv(env);
console.log(
  `\n[cf:build] environment ${be.name}${be.label ? ` (${be.label})` : ''}; ` +
    `${be.testMode ? 'TEST licence mode' : `${String(be.licenceKeys.length)} licence key(s)`}`,
);
for (const w of be.warnings) console.warn(`[cf:build] WARNING: ${w}`);

run('node', ['scripts/check-dist-no-external-urls.mjs', '--deploy', '--expect', be.name]);
console.log('\n[cf:build] OK. Deploy the folder apps/web/dist');
