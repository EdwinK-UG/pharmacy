import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildDictionaryFile,
  matrixFromCsv,
  newestRegister,
  registerFiles,
  rowsFromMatrix,
} from './build-nda-dictionary.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('the committed drug dictionary is exactly what the NDA register files build', async () => {
  const { file, report } = await buildDictionaryFile();
  const committed = readFileSync(join(root, 'apps/web/src/reference/nda-dictionary.json'), 'utf8');
  assert.equal(
    committed,
    `${JSON.stringify(file)}\n`,
    'Run `pnpm nda:build` and commit apps/web/src/reference/nda-dictionary.json',
  );
  assert.equal(report.skipped.length, 0, 'no register row should be skipped');
  assert.ok(report.entries > 5000);
});

test('the build is deterministic', async () => {
  const a = await buildDictionaryFile();
  const b = await buildDictionaryFile();
  assert.equal(JSON.stringify(a.file), JSON.stringify(b.file));
});

test('every list contributes, the newest snapshot of a list is the current one', async () => {
  const files = registerFiles();
  const by = (list) => files.filter((f) => f.list === list);
  assert.deepEqual(
    by('nda_human').map((f) => [f.month, f.current]),
    [
      ['2026-11', true],
      ['2024-02', false],
    ],
  );
  assert.equal(by('nda_herbal').length, 1);
  assert.equal(by('nda_local_herbal')[0]?.dateOrder, 'dmy');
  assert.match(newestRegister(), /nda-register-human-2026-11\.xlsx$/);
  const { report } = await buildDictionaryFile();
  assert.equal(report.bySource.nda_human.notCurrent, 2164);
  assert.equal(report.bySource.nda_herbal.entries, 68);
  assert.equal(report.bySource.nda_local_herbal.entries, 409);
});

test('headings are found past a blank column and a note column, with the 2026 site heading', () => {
  const rows = rowsFromMatrix([
    [
      'NDA REGISTRATION NUMBER',
      'LICENSE HOLDER',
      'NAME OF DRUG',
      'GENERIC NAME OF DRUG',
      'STRENGTH OF DRUG',
      'COMPLIANT SITE',
      'COUNTRY OF MANUFACTURE',
      'DOSAGE FORM',
      'PACK SIZE',
      'REGISTRATION DATE',
      '',
      'Source: https://www.nda.or.ug/drug-register/',
    ],
    [
      'NDA/1',
      'ACME',
      'X',
      'Y',
      '5MG',
      'ACME LTD',
      'INDIA',
      'TABLETS',
      '1X10',
      '7/1/2011',
      '',
      'note',
    ],
    ['', '', '', '', '', '', '', '', '', '', '', ''],
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].site, 'ACME LTD');
  assert.equal(rows[0].registeredSerial, '7/1/2011');
});

test('a herbal list with no generic or strength column still reads (BOM, CRLF, multi-line cells)', async () => {
  const csv =
    '﻿"NDA REGISTRATION NUMBER","LICENSE HOLDER","LOCAL TECHNICAL REPRESENTATIVE","NAME OF DRUG","MANUFACTURING SITE","COUNTRY OF MANUFACTURE","DOSAGE FORM","PACK SIZE","REGISTRATION DATE"\r\n' +
    '"HDA094","SAMONA\nKAMPALA","X","SAMONA SOAP","SAMONA\nKAMPALA,TEL: 1","UGANDA","SOAP","1*50*2 LOZENGE BLISTER\n1*10*2 LOZENGE BLISTER","29/08/2017"\r\n';
  const rows = rowsFromMatrix(await matrixFromCsv(csv));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].nda, 'HDA094');
  assert.equal(rows[0].generic, '');
  assert.equal(rows[0].strength, '');
  assert.match(rows[0].pack, /LOZENGE BLISTER\n1\*10\*2/);
});

test('a file with a missing required column is refused, naming it', () => {
  assert.throws(
    () => rowsFromMatrix([['NDA REGISTRATION NUMBER', 'NAME OF DRUG']]),
    /no "[A-Z ]+" column/,
  );
  assert.throws(() => rowsFromMatrix([['nothing useful']]), /heading row/);
});

test('a folder with no register file is an error; a folder with one list builds that list', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'nda-empty-'));
  assert.throws(() => registerFiles(empty), /No NDA register files/);
  const dir = mkdtempSync(join(tmpdir(), 'nda-one-'));
  writeFileSync(
    join(dir, 'nda-register-herbal-human-2026-11.csv'),
    '"NDA REGISTRATION NUMBER","NAME OF DRUG","MANUFACTURING SITE","COUNTRY OF MANUFACTURE","DOSAGE FORM","PACK SIZE","REGISTRATION DATE"\n' +
      '"NDA/MAL/HHP/1","LIVOMYN TABLETS","CHARAK, INDIA","INDIA","ORAL SOLID ORDINARY TABLETS","1.0X20.0 TABLET BLISTER","3/7/2022"\n',
  );
  const { file, report } = await buildDictionaryFile(dir);
  assert.equal(report.entries, 1);
  assert.equal(file.version, 'nda-2026-11');
  assert.equal(file.source.files[0].list, 'nda_herbal');
});
