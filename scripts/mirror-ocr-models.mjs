/**
 * One-off: mirror the pinned OCR model archives to a GitHub Release of this repository, so builds
 * do not depend on a third-party host (REVIEW_GUIDE M06 carry-over, ADR-004).
 *
 *   node scripts/mirror-ocr-models.mjs            # downloads, verifies the SHA-256, prints the steps
 *   node scripts/mirror-ocr-models.mjs --publish  # same, then runs `gh release create` (needs `gh auth login`)
 *
 * The files are byte-identical to the upstream ones (the pinned sums prove it), so the build can
 * use either source. Run it on any computer with internet and the GitHub CLI.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RELEASE_REPO, PINNED_MODELS, RELEASE_TAG } from './ocr-model-pins.mjs';

const publish = process.argv.includes('--publish');
const repo = process.env['DAWA_OCR_RELEASE_REPO'] || DEFAULT_RELEASE_REPO;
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

const args = [
  'release',
  'create',
  RELEASE_TAG,
  ...paths,
  '--repo',
  repo,
  '--title',
  'OCR models v1 (PP-OCRv6 tiny ONNX)',
  '--notes',
  'Mirror of the PaddleOCR PP-OCRv6_tiny ONNX models (Apache-2.0), byte-identical to the upstream files. SHA-256 sums are pinned in scripts/ocr-model-pins.mjs. Build-time source only: nothing is fetched at runtime.',
];
if (!publish) {
  console.log(
    `\nNot published. To publish, run:\n  gh ${args.map((a) => JSON.stringify(a)).join(' ')}`,
  );
  console.log('or run this script again with --publish');
} else {
  const r = spawnSync('gh', args, { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
