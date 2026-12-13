import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * The Windows signing certificate is loaded only for reviewed code: never on a pull request, and
 * only on the named branches. The workflows are read as text (no YAML parser is a dependency
 * here); a step block runs from its `- name:` line to the next step at the same indent.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');

/** The lines of the step called `name`, up to the next step. */
function step(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(start >= 0, `step ${name} exists`);
  const indent = (lines[start] ?? '').indexOf('-');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] ?? '';
    const at = l.search(/\S/);
    if (at >= 0 && at <= indent) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

const IMPORT = 'Import Windows code-signing certificate (optional)';

for (const [file, refs] of [
  [
    '.github/workflows/desktop-windows.yml',
    [
      "github.ref == 'refs/heads/dev/phase-1'",
      "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    ],
  ],
  [
    '.github/workflows/publish-installer.yml',
    ["github.ref == format('refs/heads/{0}', github.event.repository.default_branch)"],
  ],
]) {
  test(`${file}: the certificate step never runs on a pull request`, () => {
    const block = step(read(file), IMPORT);
    const cond = block.split('\n').find((l) => /^\s+if:/.test(l));
    assert.ok(cond, 'the step has an if: condition');
    assert.match(cond, /github\.event_name != 'pull_request' &&/);
    for (const ref of refs) assert.ok(cond.includes(ref), `limited to ${ref}`);
  });

  test(`${file}: only the certificate step sees the certificate secrets`, () => {
    const text = read(file);
    const block = step(text, IMPORT);
    const uses = text.split('\n').filter((l) => l.includes('secrets.WINDOWS_CERTIFICATE'));
    assert.equal(uses.length, 2);
    for (const l of uses)
      assert.ok(block.includes(l), 'secret is used inside the certificate step');
  });
}
