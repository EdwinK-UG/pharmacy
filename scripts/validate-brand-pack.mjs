#!/usr/bin/env node
/**
 * Validates `brand/<DAWA_BRAND>.json` (used by the branded installer workflow): the pack must
 * parse, have valid colours and logo, and carry NO identity fields (those come only from the
 * signed licence). The brand name is read from the environment and must be a plain name.
 * Run `pnpm --filter @dawa/licensing build` first.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseBrandPack } from '../packages/licensing/dist/index.js';

const brand = process.env['DAWA_BRAND']?.trim() || 'default';
if (!/^[a-z0-9_-]+$/.test(brand)) {
  console.error('Brand must match ^[a-z0-9_-]+$');
  process.exit(1);
}
const file = resolve(import.meta.dirname ?? '.', '..', 'brand', `${brand}.json`);
const pack = parseBrandPack(JSON.parse(readFileSync(file, 'utf8')));
console.log(`Brand pack OK: ${pack.appName}`);
