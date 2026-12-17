#!/usr/bin/env node
/**
 * The Cloudflare Pages build of the standalone Invoice Reader (`pnpm cf:build:reader`;
 * docs/hosting/CLOUDFLARE.md, "Invoice Reader test address"). Cloudflare's own Git integration
 * runs this in its own Pages project: no GitHub Actions minutes are used, and nothing is deployed
 * until that project exists.
 *
 *   1. works out the environment from the Pages variables (scripts/build-env.mjs, the same rules as
 *      the main app) and REFUSES production: the Invoice Reader only has a test address for now;
 *   2. builds ONLY @dawa/invoice-reader and the workspace packages it needs
 *      (turbo `--filter=@dawa/invoice-reader...`); its build fetches and checks the pinned OCR files;
 *   3. checks the output: only allowed web addresses, every file Pages needs, no file over 25 MiB,
 *      and that it is the environment asked for. A build that fails here is never deployed.
 *
 * Output folder: apps/invoice-reader/dist. Needs Node 22 and pnpm (see .node-version, package.json).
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
    console.error(
      `\n[cf:build:reader] FAILED: ${cmd} ${args.join(' ')} (exit ${String(r.status)})`,
    );
    process.exit(r.status ?? 1);
  }
}

const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(
    `[cf:build:reader] Node ${process.versions.node} is too old: set NODE_VERSION=22 in the Pages project.`,
  );
  process.exit(1);
}

// The licensing package must be built before the shared resolver can be loaded.
run(process.execPath, [
  resolve(root, 'node_modules/turbo/bin/turbo'),
  'run',
  'build',
  '--filter=@dawa/licensing...',
]);
const { resolveBuildEnv } = await import('./build-env.mjs');
const be = resolveBuildEnv(env);
console.log(
  `\n[cf:build:reader] environment ${be.name}${be.label ? ` (${be.label})` : ''}; ` +
    `${be.testMode ? 'TEST licence mode' : `${String(be.licenceKeys.length)} licence key(s)`}`,
);
for (const w of be.warnings) console.warn(`[cf:build:reader] WARNING: ${w}`);
if (be.name === 'production') {
  console.error(
    '[cf:build:reader] This resolves to a PRODUCTION build. The Invoice Reader has no live site yet: ' +
      'its Pages project must build dev/phase-1 (staging) and must not set DAWA_ENV, ' +
      'DAWA_PRODUCTION_BRANCH or LICENCE_PUBLIC_KEYS.',
  );
  process.exit(1);
}

// Only the Invoice Reader and what it depends on.
run(process.execPath, [
  resolve(root, 'node_modules/turbo/bin/turbo'),
  'run',
  'build',
  '--filter=@dawa/invoice-reader...',
]);

run('node', ['apps/invoice-reader/scripts/check-dist.mjs', '--deploy', '--expect', be.name]);
console.log('\n[cf:build:reader] OK. Deploy the folder apps/invoice-reader/dist');
