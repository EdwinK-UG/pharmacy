#!/usr/bin/env node
/**
 * Builds the web app for the browser tests exactly as the Playwright web server would
 * (playwright.config.ts `webServer.command`, the part before it starts the preview server), so CI
 * builds it once and each E2E shard only serves it (DAWA_E2E_PREBUILT=1). The command is read from
 * the config, never repeated here: there is one place that says how the E2E app is built.
 *
 *   node scripts/e2e-web-build.mjs [--print]
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PREVIEW = ' && pnpm --filter @dawa/web preview';

/** The build part of the web server command in the Playwright config's source text. */
export function e2eBuildCommand(configText) {
  const literal = [...configText.matchAll(/'([^'\n]*)'/g)]
    .map((m) => m[1] ?? '')
    .find((s) => s.includes('scripts/e2e-licence-keys.mjs') && s.includes(PREVIEW));
  if (!literal) throw new Error('no web server build command found in playwright.config.ts');
  const build = literal.slice(0, literal.indexOf(PREVIEW));
  if (!build.endsWith('pnpm --filter @dawa/web build')) {
    throw new Error('the web server command does not end its build part with the web build');
  }
  return build;
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const cmd = e2eBuildCommand(readFileSync(resolve(root, 'playwright.config.ts'), 'utf8'));
  if (process.argv.includes('--print')) {
    console.log(cmd);
    return;
  }
  execSync(cmd, { cwd: root, stdio: 'inherit', shell: '/bin/bash' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
