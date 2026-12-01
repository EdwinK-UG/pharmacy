#!/usr/bin/env node
/**
 * Creates an EPHEMERAL licence signing key pair for the E2E run (Q11): the public key is built
 * into the E2E web build (VITE_LICENCE_PUBKEYS) and the tests sign licences with the secret key.
 * Both live only in the git-ignored `e2e/.keys/`; CI makes a fresh pair on every run and nothing
 * is ever committed. Run `pnpm --filter @dawa/licensing build` first.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPair } from '../packages/licensing/dist/index.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'e2e', '.keys');
const secretPath = join(dir, 'secret.hex');
const publicPath = join(dir, 'public.hex');

if (!existsSync(secretPath) || !existsSync(publicPath)) {
  mkdirSync(dir, { recursive: true });
  const kp = generateKeyPair();
  writeFileSync(secretPath, `${kp.secretKeyHex}\n`, { mode: 0o600 });
  writeFileSync(publicPath, `${kp.publicKeyHex}\n`);
  console.log('Created ephemeral E2E licence keys in e2e/.keys/');
}
