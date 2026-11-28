/**
 * Mirror the pinned OCR model archives to a GitHub Release of this repository, so builds do not
 * depend on a third-party host (REVIEW_GUIDE M06 carry-over, ADR-004).
 *
 *   node scripts/mirror-ocr-models.mjs            # downloads, verifies the SHA-256, prints the steps
 *   node scripts/mirror-ocr-models.mjs --publish  # same, then creates or updates the release
 *
 * `--publish` needs the GitHub CLI logged in (`gh auth login`, or GH_TOKEN in a workflow). It is
 * IDEMPOTENT: the release `ocr-models-v1` is created if missing, otherwise its two assets are
 * replaced; running it twice changes nothing. After publishing, the assets are downloaded again
 * and their SHA-256 sums are compared with the pins, so a bad upload fails loudly.
 * The same step runs from GitHub (Actions, "Mirror OCR models", Run workflow).
 * The files are byte-identical to the upstream ones (the pinned sums prove it).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RELEASE_REPO, PINNED_MODELS, RELEASE_TAG } from './ocr-model-pins.mjs';

const publish = process.argv.includes('--publish');
const repo =
  process.env['DAWA_OCR_RELEASE_REPO'] || process.env['GITHUB_REPOSITORY'] || DEFAULT_RELEASE_REPO;
const dir = mkdtempSync(join(tmpdir(), 'dawa-ocr-'));
mkdirSync(dir, { recursive: true });

const paths = [];
for (const m of PINNED_MODELS) {
  const resp = await fetch(m.cdnUrl);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} from ${m.cdnUrl}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  const sum = createHash('sha256').update(buf).digest('hex');
  if (sum !== m.sha256) throw new Error(`SHA-256 mismatch for ${m.filename}: ${sum}`);
  const p = join(dir, m.filename);
  writeFileSync(p, buf);
  paths.push(p);
  console.log(`verified ${m.filename} (${buf.length} bytes, sha256 ${sum})`);
}

const gh = (args, opts = {}) =>
  spawnSync('gh', args, { encoding: 'utf8', stdio: opts.quiet ? 'pipe' : 'inherit' });
const title = 'OCR models v1 (PP-OCRv6 tiny ONNX)';
const notes =
  'Mirror of the PaddleOCR PP-OCRv6_tiny ONNX models (Apache-2.0), byte-identical to the upstream files. SHA-256 sums are pinned in scripts/ocr-model-pins.mjs. Build-time source only: nothing is fetched at runtime.';

if (!publish) {
  console.log(
    `\nNot published. To publish, run this script again with --publish (needs \`gh auth login\`), or use GitHub: Actions, "Mirror OCR models", Run workflow.`,
  );
} else {
  const exists = gh(['release', 'view', RELEASE_TAG, '--repo', repo], { quiet: true }).status === 0;
  const target = process.env['GITHUB_SHA'] ? ['--target', process.env['GITHUB_SHA']] : [];
  const r = exists
    ? gh(['release', 'upload', RELEASE_TAG, ...paths, '--clobber', '--repo', repo])
    : gh([
        'release',
        'create',
        RELEASE_TAG,
        ...paths,
        '--repo',
        repo,
        '--title',
        title,
        '--notes',
        notes,
        ...target,
      ]);
  if (r.status !== 0) process.exit(r.status ?? 1);
  console.log(
    exists ? `Updated the assets of release ${RELEASE_TAG}.` : `Created release ${RELEASE_TAG}.`,
  );

  // Prove it: download what is now on the release and check the pinned sums again.
  const check = mkdtempSync(join(tmpdir(), 'dawa-ocr-check-'));
  const d = gh(['release', 'download', RELEASE_TAG, '--repo', repo, '--dir', check, '--clobber'], {
    quiet: true,
  });
  if (d.status !== 0) {
    console.error(`Could not download the release again: ${d.stderr}`);
    process.exit(1);
  }
  for (const m of PINNED_MODELS) {
    const sum = createHash('sha256')
      .update(readFileSync(join(check, m.filename)))
      .digest('hex');
    if (sum !== m.sha256) {
      console.error(`The release's ${m.filename} has SHA-256 ${sum}, expected ${m.sha256}`);
      process.exit(1);
    }
    console.log(`release asset ${m.filename}: sha256 matches the pin`);
  }
}
