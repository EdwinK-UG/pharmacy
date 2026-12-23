#!/usr/bin/env node
/**
 * Builds the offline drug dictionary from the NDA registers (Onboarding P1 / P1b).
 *
 *   pnpm nda:build                      every register file in data/reference/nda/
 *   pnpm nda:build -- --dir <folder>    the register files of another folder
 *   pnpm nda:check                      rebuild in memory and fail if the committed file differs
 *
 * Register files (the month is in the name; see data/reference/nda/SOURCES.md):
 *   nda-register-human-YYYY-MM.xlsx                        human medicines        -> nda_human
 *   nda-register-herbal-human-YYYY-MM.csv                  human herbal medicines -> nda_herbal
 *   nda-register-local-traditional-herbal-YYYY-MM.csv      local traditional herbals -> nda_local_herbal
 *
 * Several months of one list can sit side by side: the newest wins per NDA number, and a number that
 * is only in an older file is KEPT, marked "not in the current register" (pharmacies still hold
 * that stock). Output: apps/web/src/reference/nda-dictionary.json (compact, versioned,
 * deterministic). The app bundles it and loads it lazily in a worker; there is no network at
 * runtime. To update: drop the newer file(s) into data/reference/nda/ and run `pnpm nda:build`, then
 * `pnpm --filter @dawa/web exec vitest run voice-register -u` for the names used by voice orders.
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

/** Column names we read. Each field lists the headings it may have (the NDA renamed one in 2026). */
const HEADERS = {
  nda: ['NDA REGISTRATION NUMBER'],
  licenceHolder: ['LICENSE HOLDER', 'LICENCE HOLDER'],
  brand: ['NAME OF DRUG'],
  generic: ['GENERIC NAME OF DRUG'],
  strength: ['STRENGTH OF DRUG'],
  site: ['MANUFACTURING SITE', 'COMPLIANT SITE'],
  country: ['COUNTRY OF MANUFACTURE'],
  form: ['DOSAGE FORM'],
  pack: ['PACK SIZE'],
  registeredSerial: ['REGISTRATION DATE'],
};
/** Columns a register may leave out (the herbal lists have no generic name or strength). */
const OPTIONAL = new Set(['generic', 'strength', 'licenceHolder']);

/** In priority order: a number in two lists belongs to the first. */
export const LISTS = [
  {
    list: 'nda_human',
    pattern: /^nda-register-human-(\d{4}-\d{2})\.(xlsx|csv)$/,
    dateOrder: 'mdy',
  },
  {
    list: 'nda_herbal',
    pattern: /^nda-register-herbal-human-(\d{4}-\d{2})\.(xlsx|csv)$/,
    dateOrder: 'mdy',
  },
  {
    list: 'nda_local_herbal',
    pattern: /^nda-register-local-traditional-herbal-(\d{4}-\d{2})\.(xlsx|csv)$/,
    dateOrder: 'dmy',
  },
];

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/**
 * The register files of a folder, in build order: per list the newest month first (that one is
 * "current"), older months after it. A list with no file is simply absent; no file at all is an error.
 */
export function registerFiles(dir = refDir) {
  const names = readdirSync(dir);
  const out = [];
  for (const spec of LISTS) {
    const found = names
      .map((n) => ({ n, m: spec.pattern.exec(n) }))
      .filter((x) => x.m)
      .map((x) => ({ file: join(dir, x.n), month: x.m[1] }))
      .sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : 0));
    found.forEach((f, i) =>
      out.push({ ...f, list: spec.list, dateOrder: spec.dateOrder, current: i === 0 }),
    );
  }
  if (out.length === 0) throw new Error(`No NDA register files (nda-register-*) in ${dir}`);
  return out;
}

/** Kept for callers that only want the newest human register. */
export function newestRegister(dir = refDir) {
  const f = registerFiles(dir).find((x) => x.list === 'nda_human');
  if (!f) throw new Error(`No nda-register-human-YYYY-MM file in ${dir}`);
  return f.file;
}

function headerRow(matrix) {
  const wanted = HEADERS.nda[0];
  const at = matrix.findIndex((r) => r.some((c) => String(c).trim().toUpperCase() === wanted));
  if (at < 0) {
    throw new Error(`The register has no "${wanted}" heading row`);
  }
  return at;
}

/** A matrix of cells -> rows keyed by our field names (headings checked, extra columns ignored). */
export function rowsFromMatrix(matrix) {
  const at = headerRow(matrix);
  const header = matrix[at].map((h) => String(h).replace(/\s+/g, ' ').trim().toUpperCase());
  const col = {};
  for (const [key, names] of Object.entries(HEADERS)) {
    const i = header.findIndex((h) => names.includes(h));
    if (i < 0) {
      if (OPTIONAL.has(key)) continue;
      throw new Error(`The register has no "${names[0]}" column (found: ${header.join(' | ')})`);
    }
    col[key] = i;
  }
  return matrix
    .slice(at + 1)
    .filter((r) => r.some((c) => String(c).trim() !== ''))
    .map((r) => {
      const o = Object.fromEntries(Object.keys(HEADERS).map((k) => [k, k in col ? r[col[k]] : '']));
      return o;
    });
}

/** CSV text -> matrix. A leading byte-order mark would stick to the first heading, so drop it. */
export async function matrixFromCsv(text) {
  const core = await import(join(root, 'packages/core/dist/index.js'));
  return core.parseCsvLines(text.replace(/^\uFEFF/, ''));
}

/** Reads one register file (xlsx first worksheet, or csv) into row objects. */
export async function readRegisterRows(file) {
  let matrix;
  if (/\.csv$/i.test(file)) {
    matrix = await matrixFromCsv(readFileSync(file, 'utf8'));
  } else {
    const require = createRequire(join(root, 'packages/ingest/package.json'));
    const XLSX = require('xlsx');
    const wb = XLSX.read(readFileSync(file));
    matrix = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {
      header: 1,
      raw: true,
      defval: '',
    });
  }
  return rowsFromMatrix(matrix);
}

/** Builds from a list of register files (see `registerFiles`). */
export async function buildFromFiles(files) {
  const core = await import(join(root, 'packages/core/dist/index.js'));
  const rows = [];
  const meta = [];
  for (const f of files) {
    const part = await readRegisterRows(f.file);
    for (const r of part)
      rows.push({
        ...r,
        source: f.list,
        current: f.current,
        dateOrder: f.dateOrder,
        origin: basename(f.file),
      });
    meta.push({
      file: basename(f.file),
      list: f.list,
      registerDate: f.month,
      rows: part.length,
      current: f.current,
    });
  }
  const { entries, report } = core.buildNdaEntries(rows);
  const newest = meta
    .filter((m) => m.current)
    .map((m) => m.registerDate)
    .sort()
    .pop();
  const file = core.encodeNdaDictionary(entries, { version: `nda-${newest}`, files: meta });
  return { file, report, meta };
}

export async function buildDictionaryFile(dir = refDir) {
  return buildFromFiles(registerFiles(dir));
}

async function main() {
  const check = process.argv.includes('--check');
  const dir = resolve(arg('--dir') ?? refDir);
  const outFile = resolve(arg('--out') ?? defaultOut);
  const { file, report, meta } = await buildDictionaryFile(dir);
  const json = `${JSON.stringify(file)}\n`;

  if (check) {
    const current = existsSync(outFile) ? readFileSync(outFile, 'utf8') : '';
    if (current !== json) {
      console.error(
        `[nda] ${outFile} is out of date with the register files in ${dir}. Run \`pnpm nda:build\` and commit the result.`,
      );
      process.exit(1);
    }
    console.log(
      `[nda] ${basename(outFile)} matches ${meta.length} register files (${report.entries} entries).`,
    );
    return;
  }

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, json);
  const kb = (Buffer.byteLength(json) / 1024).toFixed(0);
  console.log(`[nda] ${meta.length} register files -> ${outFile} (${kb} KB, ${file.version})`);
  for (const m of meta)
    console.log(`[nda]   ${m.file}: ${m.rows} rows${m.current ? '' : ' (older snapshot)'}`);
  for (const [src, n] of Object.entries(report.bySource))
    console.log(
      `[nda]   ${src}: ${n.entries} entries, ${n.notCurrent} not in the current register`,
    );
  console.log(
    `[nda] ${report.entries}/${report.rows} entries (${report.superseded} older rows replaced by a newer one); ` +
      `generic matched to an existing generic: ${report.genericMatched}; form mapped: ${report.formMapped}; ` +
      `packs parsed: ${report.packsParsed}; entries with no readable pack: ${report.noPack}`,
  );
  for (const s of report.skipped) console.warn(`[nda] skipped row ${s.row}: ${s.reason}`);
  const unmapped = Object.entries(report.formUnmapped).sort((a, b) => b[1] - a[1]);
  if (unmapped.length > 0) {
    console.warn(`[nda] dosage forms with no app equivalent (kept without a form):`);
    for (const [f, n] of unmapped.slice(0, 15))
      console.warn(`        ${String(n).padStart(4)}  ${f}`);
  }
  for (const p of report.packsUnreadable.slice(0, 10))
    console.warn(`[nda] unreadable pack text: ${p.replace(/\n/g, ' / ')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
