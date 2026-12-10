import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ALLOWED,
  PROTECTED,
  RULES,
  findNames,
  makeRules,
  maskPath,
  phraseHash,
  report,
  scanFiles,
  words,
} from './check-names.mjs';

// A made-up client: the guard is tested with names the test passes in, never a real one.
const rules = makeRules(
  [
    { ...phraseHash('Zorblax'), what: 'the client brand word' },
    { ...phraseHash('Zorblax Family Chemists Limited'), what: 'the client legal name' },
    { ...phraseHash('NDA/PRE/QQQ/0042'), what: 'the client premises licence number' },
  ],
  [phraseHash('Zorblax dioxide')],
);

test('words are normalised: case, punctuation, camelCase and full-width letters', () => {
  assert.deepEqual(
    words('Brand-POS  ZorblaxTill\nｚｏｒｂｌａｘ').map((w) => [w.word, w.line]),
    [
      ['brand', 1],
      ['pos', 1],
      ['zorblax', 1],
      ['till', 1],
      ['zorblax', 2],
    ],
  );
  assert.deepEqual(
    phraseHash('ZORBLAX  family-chemists, Limited'),
    phraseHash('zorblax family chemists limited'),
  );
});

test('finds the name in prose, ids, paths, file names and camelCase, with the line', () => {
  const text = [
    'The pilot is fine here.',
    'Built for Zorblax pharmacy.',
    'DAWA_BRAND=zorblax pnpm build',
    'see brand/zorblax.json and zorblax.licence.json',
    'const zorblaxTenant = 1; // ZORBLAX',
  ].join('\n');
  assert.deepEqual(
    findNames(text, rules).map((h) => h.line),
    [2, 3, 4, 4, 5, 5],
  );
});

test('finds a multi-word name across punctuation and line breaks, and the licence number', () => {
  const hits = findNames('ZORBLAX\nFAMILY  CHEMISTS, LIMITED · NDA/PRE/QQQ/0042', rules);
  assert.deepEqual(
    hits.map((h) => h.what).sort(),
    ['the client brand word', 'the client legal name', 'the client premises licence number'].sort(),
  );
  // The licence number is a phrase: its words alone are fine.
  assert.deepEqual(findNames('NDA/PRE/WHP/0042 and QQQ', rules), []);
});

test('does not match inside a longer word, and skips an allowed phrase', () => {
  assert.deepEqual(findNames('zorblaxes and prezorblax and zorblax2', rules), []);
  assert.deepEqual(findNames('Contains Zorblax dioxide 5%', rules), []);
  assert.equal(findNames('Zorblax, dioxide-free', rules).length, 0); // still "zorblax dioxide" as words
  assert.equal(findNames('Zorblax oxide', rules).length, 1);
});

test('scans text files, skips binary ones, and reports file and line without the text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dawa-names-'));
  writeFileSync(join(dir, 'a.md'), 'line one\nthe Zorblax team\n');
  writeFileSync(join(dir, 'b.png'), Buffer.from([0x89, 0x50, 0x00, 0x00, 0x5a, 0x6f, 0x72]));
  writeFileSync(join(dir, 'c.txt'), 'nothing to see');
  const found = scanFiles(dir, ['a.md', 'b.png', 'c.txt', 'missing.txt'], rules);
  assert.deepEqual(found, [{ file: 'a.md', line: 2, what: 'the client brand word' }]);

  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try {
    assert.equal(report(found, 'test'), false);
  } finally {
    console.error = orig;
  }
  const out = lines.join('\n');
  assert.match(out, /a\.md:2: the client brand word/);
  assert.doesNotMatch(out, /zorblax/i);
  assert.equal(report([], 'test'), true);
});

test('a file NAMED after the client is reported, and the report masks the name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dawa-names-'));
  writeFileSync(join(dir, 'zorblax-logo.png'), Buffer.from([0x89, 0x00, 0x01]));
  const found = scanFiles(dir, ['zorblax-logo.png'], rules);
  assert.deepEqual(found, [
    { file: '***-logo.png', line: 0, what: 'the client brand word (in the file path)' },
  ]);
  assert.equal(maskPath('docs/ZorblaxTill/zorblax.json', rules), 'docs/***/***.json');
  assert.equal(maskPath('docs/pilot/pilot-site.md', rules), 'docs/pilot/pilot-site.md');
});

test('the stored rules are hashes only, and neutral text passes them', () => {
  for (const p of [...PROTECTED, ...ALLOWED]) {
    assert.match(p.sha256, /^[0-9a-f]{64}$/);
    assert.ok(p.n >= 1 && p.n <= 4);
  }
  assert.deepEqual(
    findNames(
      'The pilot pharmacy uses the pilot brand. Sample Ridge Pharmacy, Plot 7, Kampala.',
      RULES,
    ),
    [],
  );
});
