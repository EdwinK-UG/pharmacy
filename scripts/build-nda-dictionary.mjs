#!/usr/bin/env node
/**
 * Builds the offline drug dictionary from the NDA register of human medicines (Onboarding P1).
 *
 *   pnpm nda:build                      newest data/reference/nda/nda-register-human-*.xlsx
 *   pnpm nda:build -- --in <file.xlsx>  a specific register
 *   pnpm nda:check                      rebuild in memory and fail if the committed file differs
 *
 * Output: apps/web/src/reference/nda-dictionary.json (compact, versioned, deterministic). The app
 * bundles it and loads it lazily in a worker; there is no network at runtime. Re-run this when
 * the NDA publishes a newer register: drop the new `.xlsx` into data/reference/nda/ (the file
 * name carries the register month: nda-register-human-YYYY-MM.xlsx) and run `pnpm nda:build`.
 *
 * Needs `pnpm build` first (it uses the compiled @dawa/core).
 */
import { createRequire } from 'node:module';
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const refDir = join(root, 'data/reference/nda');
const defaultOut = join(root, 'apps/web/src/reference/nda-dictionary.json');

const HEADERS = {
  nda: 'NDA REGISTRATION NUMBER',
  licenceHolder: 'LICENSE HOLDER',
  brand: 'NAME OF DRUG',
  generic: 'GENERIC NAME OF DRUG',
  strength: 'STRENGTH OF DRUG',
  site: 'MANUFACTURING SITE',
  country: 'COUNTRY OF MANUFACTURE',
  form: 'DOSAGE FORM',
  pack: 'PACK SIZE',
  registeredSerial: 'REGISTRATION DATE',
};

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export function newestRegister(dir = refDir) {
  const files = readdirSync(dir)
    .filter((f) => /^nda-register-human-\d{4}-\d{2}\.xlsx$/.test(f))
    .sort();
  const last = files[files.length - 1];
  if (!last) throw new Error(`No nda-register-human-YYYY-MM.xlsx in ${dir}`);
  return join(dir, last);
}

/** Reads the first worksheet into row objects keyed by our field names (header names checked). */
export function readRegisterRows(file) {
  const require = createRequire(join(root, 'packages/ingest/package.json'));
  const XLSX = require('xlsx');
  const wb = XLSX.read(readFileSync(file));
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' });
  const header = (matrix[0] ?? []).map((h) => String(h).trim().toUpperCase());
  const col = {};
  for (const [key, name] of Object.entries(HEADERS)) {
    const i = header.indexOf(name);
    if (i < 0)
      throw new Error(`The register has no "${name}" column (found: ${header.join(' | ')})`);
    col[key] = i;
  }
  return matrix
    .slice(1)
    .filter((r) => r.some((c) => String(c).trim() !== ''))
    .map((r) => Object.fromEntries(Object.entries(col).map(([k, i]) => [k, r[i]])));
}

export async function buildDictionaryFile(inFile) {
  const core = await import(join(root, 'packages/core/dist/index.js'));
  const m = /nda-register-human-(\d{4}-\d{2})\.xlsx$/.exec(basename(inFile));
  const registerDate = m?.[1] ?? 'unknown';
  const rows = readRegisterRows(inFile);
  const { entries, report } = core.buildNdaEntries(rows);
  const file = core.encodeNdaDictionary(entries, {
    version: `nda-human-${registerDate}`,
    file: basename(inFile),
    registerDate,
    rows: rows.length,
  });
  return { file, report };
}

async function main() {
  const check = process.argv.includes('--check');
  const inFile = resolve(arg('--in') ?? newestRegister());
  const outFile = resolve(arg('--out') ?? defaultOut);
  const { file, report } = await buildDictionaryFile(inFile);
  const json = `${JSON.stringify(file)}\n`;

  if (check) {
    const current = existsSync(outFile) ? readFileSync(outFile, 'utf8') : '';
    if (current !== json) {
      console.error(
        `[nda] ${outFile} is out of date with ${basename(inFile)}. Run \`pnpm nda:build\` and commit the result.`,
      );
      process.exit(1);
    }
    console.log(
      `[nda] ${basename(outFile)} matches ${basename(inFile)} (${report.entries} entries).`,
    );
    return;
  }

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, json);
  const kb = (Buffer.byteLength(json) / 1024).toFixed(0);
  console.log(`[nda] ${basename(inFile)} -> ${outFile} (${kb} KB, ${file.version})`);
  console.log(
    `[nda] ${report.entries}/${report.rows} entries; generic matched to an existing generic: ${report.genericMatched}; ` +
      `form mapped: ${report.formMapped}; packs parsed: ${report.packsParsed}; entries with no readable pack: ${report.noPack}`,
  );
  for (const s of report.skipped) console.warn(`[nda] skipped row ${s.row}: ${s.reason}`);
  const unmapped = Object.entries(report.formUnmapped).sort((a, b) => b[1] - a[1]);
  if (unmapped.length > 0) {
    console.warn(`[nda] dosage forms with no app equivalent (kept without a form):`);
    for (const [f, n] of unmapped.slice(0, 15))
      console.warn(`        ${String(n).padStart(4)}  ${f}`);
  }
  for (const p of report.packsUnreadable.slice(0, 10))
    console.warn(`[nda] unreadable pack text: ${p}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
