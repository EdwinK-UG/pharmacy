import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * The release gate's wiring, pinned (R5-M3): in-app updates and the public installer are uploaded
 * only after the update and start-up test of the same commit AND the start-up check of each exact
 * installer. These read the workflow files as text (no YAML parser is a dependency here): job and
 * step blocks are found by their indentation, which GitHub's format fixes.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const publish = read('.github/workflows/publish-installer.yml');
const updateTest = read('.github/workflows/desktop-update-test.yml');

/** The lines of job `name` (two-space indent under `jobs:`), up to the next job. */
function job(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === `  ${name}:`);
  assert.ok(start >= 0, `job ${name} exists`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}\S/.test(lines[i] ?? '')) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

/** Index of the step called `name` in a job block (fails if absent). */
function step(block, name) {
  const i = block.indexOf(`- name: ${name}\n`);
  assert.ok(i >= 0, `step "${name}" exists`);
  return i;
}

test('the upload job needs the release gate and checks it before uploading anything', () => {
  const upload = job(publish, 'upload');
  assert.match(upload, /^ {4}needs: \[plan, publish, update-test\]$/m);
  // No status function in its `if`: GitHub's implicit success() keeps it from running after a
  // failed or skipped gate.
  const cond = /^ {4}if: (.*)$/m.exec(upload)?.[1] ?? '';
  assert.doesNotMatch(cond, /always\(\)|failure\(\)|cancelled\(\)/);
  const gate = step(upload, 'Check the release gate');
  assert.ok(gate > step(upload, 'Fetch the release gate marker'));
  assert.ok(gate > step(upload, 'Fetch the in-app update files of every brand'));
  for (const later of ['Upload to Cloudflare R2', 'Sign and upload the in-app updates']) {
    assert.ok(gate < step(upload, later), `the gate is checked before "${later}"`);
  }
  assert.match(upload, /GATE_RESULT: \$\{\{ needs\.update-test\.result \}\}/);
  assert.match(upload, /check-gate --gate release-gate\/gate\.json --commit "\$GITHUB_SHA"/);
  assert.match(
    upload,
    /check-launch --meta release\/latest\.json --check updates-in\/update-default\/launch-check\.json/,
  );
  // Every brand's start-up record, in the same step: before the first upload.
  assert.match(upload, /check-launch-all --dir updates-in/);
  assert.match(upload, /RELEASES_LIVE: \$\{\{ vars\.RELEASES_LIVE \}\}/);
});

test('the gate job runs the update and start-up test workflow for this commit', () => {
  const gate = job(publish, 'update-test');
  assert.match(gate, /uses: \.\/\.github\/workflows\/desktop-update-test\.yml/);
  assert.match(gate, /with:\n\s+gate: true/);
});

test('every exact installer gets a start-up check before its files are prepared', () => {
  const build = job(publish, 'publish');
  const check = step(build, 'Start-up check of the exact installer');
  assert.ok(check > step(build, 'Build Tauri Windows installer'));
  assert.ok(check < step(build, 'Prepare the release files'));
  assert.ok(check < step(build, 'Prepare the update files'));
  // Its record travels in the update artifact the upload job reads.
  assert.match(build, /update-out\/\$env:DAWA_BRAND/);
  assert.match(build, /launch-check\.json/);
  assert.match(build, /path: update-out\/\$\{\{ matrix\.brand \}\}\//);
});

test('the update test is callable as the gate, runs nightly, and publishes nothing', () => {
  assert.match(updateTest, /^ {2}workflow_call:\n {4}inputs:\n {6}gate:/m);
  assert.match(updateTest, /^ {2}schedule:\n {4}- cron: '[^']+'/m);
  const t = job(updateTest, 'update-test');
  assert.match(t, /if: inputs\.gate \|\| /);
  const smoke = step(t, 'Smoke test, run the day on version N');
  const update = step(t, 'Run the update test');
  const marker = step(t, 'Record the release gate marker');
  assert.ok(smoke < update && update < marker, 'smoke, then update, then the marker');
  assert.match(t, /name: release-gate-update-test/);
  // Nothing in it can publish: no R2, no real keys.
  for (const banned of ['wrangler', 'CLOUDFLARE', 'TAURI_SIGNING_PRIVATE_KEY', 'r2 object put']) {
    assert.ok(!updateTest.includes(banned), `desktop-update-test.yml has no ${banned}`);
  }
});

test("no other artifact of the run is taken for a brand's update files", () => {
  // The upload job downloads every artifact matching its pattern as a brand's update folder. The
  // gate workflow runs inside the same run, so its artifacts must not match (a report named
  // "update-…" once failed every real release after the public installer was uploaded).
  const upload = job(publish, 'upload');
  const pattern = /^ {10}pattern: (\S+)$/m.exec(upload)?.[1];
  assert.equal(pattern, 'update-*');
  const matches = (name) =>
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(
      name,
    );
  const names = (text) =>
    [...text.matchAll(/uses: actions\/upload-artifact@\S+\n(?: {8,}.*\n)*? {10}name: (\S+)/g)].map(
      (m) => m[1],
    );
  const gateNames = names(updateTest);
  assert.ok(gateNames.length >= 2, gateNames.join(', '));
  for (const name of gateNames) assert.ok(!matches(name), `"${name}" would be taken for a brand`);
  // In the publish workflow itself, only the brands' own artifacts match.
  for (const name of names(publish)) {
    assert.equal(matches(name), name.startsWith('update-${{'), name);
  }
});
