import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Neutral brand naming guard. The public repository and the built app must not carry the name or
 * the identifying details of a real client pharmacy: in prose it is "the pilot pharmacy", in code
 * and config the neutral brand id. This check fails when one comes back.
 *
 * The guard itself must not hold what it looks for, so it keeps only SHA-256 hashes of normalised
 * phrases (lower case, words of letters and digits joined by one space) and compares them with the
 * hashes of every 1- to 4-word run in the scanned text. A hash keeps the phrase out of plain text;
 * it is not a secret (a common word can be guessed from its hash).
 *
 *   node scripts/check-names.mjs              every file tracked by git (CI, Lint/Test job)
 *   node scripts/check-names.mjs --dir <dir>  every text file under a directory (built output)
 *
 * A hit prints the file, the line and which kind of detail it is, never the text itself.
 * To protect another phrase, add its hash here (compute it with `phraseHash`, outside the repo).
 */

/**
 * What must not appear: `n` words whose normalised text hashes to `sha256`. `first` is the hash of
 * the first word, so the scan hashes a run only where one can start (same as `sha256` for n = 1).
 */
export const PROTECTED = [
  {
    n: 1,
    sha256: 'd37f48d804113b47254fe29515b2c084a7e63c3ea81b88c475ce0fe50728962a',
    what: 'the client brand word',
  },
  {
    n: 3,
    sha256: 'c6c7c95cdfe67656bd813712eab5e07dae82795b753d4aceca0186932f122f8d',
    first: 'd37f48d804113b47254fe29515b2c084a7e63c3ea81b88c475ce0fe50728962a',
    what: 'the client trading name',
  },
  {
    n: 4,
    sha256: '08769547ca6c6d081d20185c7a8b477e834c97d87240559fb53d9697956c3855',
    first: 'd37f48d804113b47254fe29515b2c084a7e63c3ea81b88c475ce0fe50728962a',
    what: 'the client legal name',
  },
  {
    n: 4,
    sha256: 'ffcbba5020d9cc04626e9599cbad0bbea656c61fa8f6025204395f92f6109a62',
    first: '37242106bee67850080d4856d160af34233c93468d5f78f59958ca689367b69b',
    what: 'the client premises licence number',
  },
  {
    n: 3,
    sha256: '2bba9ca346cfb5d53f7d890dd230978bbb2a9bd3553c4dad978ac254029ebdbc',
    first: 'f8a1fcabd9aded859e845c2e668ba9958facd694a1a5ff9b6dc21aae1963bd53',
    what: 'the client street address',
  },
];

/**
 * Runs that START with a protected word but mean something else (an ingredient in pharmacy data,
 * "… dioxide"): not reported.
 */
export const ALLOWED = [
  {
    n: 2,
    sha256: '9bd3c18235bcf29157922f382f50f84741b75a5b5b60c6ef15e0c7ddbc397e3d',
    first: 'd37f48d804113b47254fe29515b2c084a7e63c3ea81b88c475ce0fe50728962a',
  },
];

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The words of a text with their line numbers: Unicode-normalised (NFKC), camelCase split
 * (`BrandPos` is "brand pos"), lower case, runs of letters and digits.
 */
export function words(text) {
  const out = [];
  const normal = text.normalize('NFKC');
  let line = 1;
  let last = 0;
  for (const m of normal.matchAll(/[\p{L}\p{N}]+/gu)) {
    for (let i = last; i < m.index; i++) if (normal.charCodeAt(i) === 10) line++;
    last = m.index;
    for (const part of m[0].split(/(?<=\p{Ll})(?=\p{Lu})/u)) {
      out.push({ word: part.toLowerCase(), line });
    }
  }
  return out;
}

/** The hash of a phrase as the guard stores it (normalised the same way as scanned text). */
export function phraseHash(phrase) {
  const ws = words(phrase).map((w) => w.word);
  return { n: ws.length, sha256: sha256Hex(ws.join(' ')), first: sha256Hex(ws[0] ?? '') };
}

/** Builds the lookup the scanner uses. Tests pass their own (synthetic) phrases via `phraseHash`. */
export function makeRules(protectedList = PROTECTED, allowedList = ALLOWED) {
  const sizes = [...new Set(protectedList.map((p) => p.n))].sort((a, b) => a - b);
  const firstOf = (p) => (p.n === 1 ? p.sha256 : p.first);
  return {
    sizes,
    starts: new Set([...protectedList, ...allowedList].map(firstOf)),
    single: new Set(protectedList.filter((p) => p.n === 1).map((p) => p.sha256)),
    maxAllowed: Math.max(0, ...allowedList.map((a) => a.n)),
    what: new Map(protectedList.map((p) => [p.sha256, p.what ?? 'a protected name'])),
    allowed: new Set(allowedList.map((a) => a.sha256)),
  };
}

export const RULES = makeRules();

/** Every protected phrase in `text`: [{ line, what }], one per occurrence. */
export function findNames(text, rules = RULES) {
  const ws = words(text);
  const hits = [];
  const cache = new Map();
  const hashOf = (s) => {
    let h = cache.get(s);
    if (h === undefined) {
      h = sha256Hex(s);
      if (cache.size < 200_000) cache.set(s, h);
    }
    return h;
  };
  for (let i = 0; i < ws.length; i++) {
    if (!rules.starts.has(hashOf(ws[i].word))) continue;
    let allowed = false;
    for (let n = 2; n <= rules.maxAllowed && i + n <= ws.length; n++) {
      const run = ws
        .slice(i, i + n)
        .map((w) => w.word)
        .join(' ');
      if (rules.allowed.has(hashOf(run))) allowed = true;
    }
    if (allowed) continue;
    for (const n of rules.sizes) {
      if (i + n > ws.length) break;
      const run =
        n === 1
          ? ws[i].word
          : ws
              .slice(i, i + n)
              .map((w) => w.word)
              .join(' ');
      const what = rules.what.get(hashOf(run));
      if (what) hits.push({ line: ws[i].line, what });
    }
  }
  return hits;
}

/** A file is text when its first 8 KiB hold no NUL byte. */
export function isText(buf) {
  return !buf.subarray(0, 8192).includes(0);
}

const MAX_BYTES = 64 * 1024 * 1024;

/** A path for the report: any part of it holding a protected word is shown as `***`. */
export function maskPath(path, rules = RULES) {
  return path.replace(/[\p{L}\p{N}]+/gu, (part) =>
    words(part).some((w) => rules.single.has(sha256Hex(w.word))) ? '***' : part,
  );
}

/**
 * Scans files (paths relative to `root`), their names included (a logo or a screenshot is named
 * after the client even when its bytes are not text). Returns [{ file, line, what }]; `file` is
 * masked and `line` is 0 for a hit in the path.
 */
export function scanFiles(root, files, rules = RULES) {
  const found = [];
  for (const file of files) {
    const shown = maskPath(file, rules);
    for (const h of findNames(file, rules)) {
      found.push({ file: shown, line: 0, what: `${h.what} (in the file path)` });
    }
    const full = join(root, file);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue; // listed by git but deleted in the working tree
    }
    if (!st.isFile() || st.size > MAX_BYTES) continue;
    const buf = readFileSync(full);
    if (!isText(buf)) continue;
    for (const h of findNames(buf.toString('utf8'), rules)) found.push({ file: shown, ...h });
  }
  return found;
}

function listDir(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) listDir(full, base, out);
    else out.push(relative(base, full));
  }
  return out;
}

export function report(found, where) {
  if (found.length === 0) return true;
  console.error(`ERROR: ${where} names a client pharmacy (neutral brand naming):`);
  for (const f of found) {
    console.error(`  - ${f.file}${f.line > 0 ? `:${String(f.line)}` : ''}: ${f.what}`);
  }
  console.error(
    '\nUse "the pilot pharmacy" in prose, the neutral brand id in code and config, and made-up' +
      ' names in tests. The real details are kept by the owner, outside this repository.',
  );
  return false;
}

function main() {
  const args = process.argv.slice(2);
  const dirIdx = args.indexOf('--dir');
  if (dirIdx >= 0) {
    const dir = resolve(args[dirIdx + 1] ?? '');
    const files = listDir(dir);
    if (!report(scanFiles(dir, files), dir)) process.exit(1);
    console.log(`[check-names] OK: ${String(files.length)} files under ${dir}.`);
    return;
  }
  const root = resolve(fileURLToPath(import.meta.url), '..', '..');
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  if (!report(scanFiles(root, files), 'the repository')) process.exit(1);
  console.log(`[check-names] OK: ${String(files.length)} tracked files.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
