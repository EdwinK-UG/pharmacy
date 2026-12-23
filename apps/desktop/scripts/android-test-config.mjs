import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolveBuildEnv } from '../../../scripts/build-env.mjs';
import { CLOUD_READER_STAGING_URL } from '../../../packages/cloud-reading/dist/index.js';

// An explicit CLI override for the debug APK. Nothing is written to Tauri's auto-loaded configs.
export function androidTestConfig(env) {
  const build = resolveBuildEnv(env);
  if (!build.testMode || build.demo || env.DAWA_ENV !== 'staging') {
    throw new Error('The Android test APK requires DAWA_ENV=staging');
  }
  const base = JSON.parse(
    readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'),
  );
  const directives = base.app.security.csp.split(';');
  const connect = directives.filter((rule) => rule.trimStart().startsWith('connect-src '));
  if (connect.length !== 1) throw new Error('Expected one connect-src in the shell policy');
  const local = env.VITE_CLOUD_READER_URL === 'http://127.0.0.1:8788';
  const origin = local ? env.VITE_CLOUD_READER_URL : new URL(CLOUD_READER_STAGING_URL).origin;
  const csp = directives
    .map((rule) =>
      rule === connect[0] ? `${rule} ${origin} ${origin.replace(/^http/, 'ws')}` : rule,
    )
    .join(';');
  return { app: { security: { csp } } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(androidTestConfig(process.env)));
}
