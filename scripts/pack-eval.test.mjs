import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  aggregate,
  batchExact,
  batchLenient,
  expiryMonthMatch,
  formatReport,
  loadTruth,
  monthOfRaw,
  productMatches,
} from './pack-eval-lib.mjs';
import { buildSpecs } from './pack-synth.mjs';

test('loadTruth reads one object per file, arrays, and subfolders', () => {
  const d = mkdtempSync(join(tmpdir(), 'truth-'));
  mkdirSync(join(d, 'sub'));
  writeFileSync(
    join(d, 'a.json'),
    JSON.stringify({ product: 'A', images: [{ file: 'a.jpg', side: 'front' }] }),
  );
  writeFileSync(
    join(d, 'sub', 'b.json'),
    JSON.stringify([
      { product: 'B', images: [] },
      { product: 'C', images: [] },
    ]),
  );
  writeFileSync(join(d, 'notes.txt'), 'ignored');
  assert.deepEqual(
    loadTruth(d).map((t) => t.product),
    ['A', 'B', 'C'],
  );
});

test('batch, expiry and product matching', () => {
  assert.ok(batchExact('ab-12', 'AB-12'));
  assert.ok(!batchExact('AB-12', 'AB12'));
  assert.ok(batchLenient('AB-12', 'AB12'));
  assert.ok(!batchExact('', 'X'));
  assert.ok(expiryMonthMatch('2027-06', '2027-06'));
  assert.ok(!expiryMonthMatch('2027-06', '2027-07'));
  assert.equal(monthOfRaw('JUN-27'), '2027-06');
  assert.equal(monthOfRaw('15/08/2027'), '2027-08');
  assert.equal(monthOfRaw('03/25'), '2025-03');
  assert.equal(monthOfRaw('2027-06'), '2027-06');
  assert.equal(monthOfRaw('2027.06'), '2027-06');
  assert.equal(monthOfRaw('01/15/2024'), '2024-01'); // month first when the middle part is above 12
  assert.equal(monthOfRaw('15-MAR-2027'), '2027-03');
  assert.ok(productMatches('Panadol Extra 500mg tablets', 'Panadol Extra', '500MG'));
  assert.ok(productMatches('Coartem 20/120', 'Coartem Dispersible Tablets', '20MG + 120MG'));
  assert.ok(!productMatches('Panadol 500mg', 'Panadol', '1000MG'));
  assert.ok(!productMatches('Amoxil', 'Brufen', ''));
});

test('the report is aggregate only: no batch, file or product name appears', () => {
  const rows = [
    {
      hasBatchTruth: true,
      hasExpiryTruth: true,
      hasProductTruth: true,
      batchSuggested: true,
      batchExact: true,
      batchLenient: true,
      expirySuggested: true,
      expiryMonth: true,
      mfgAsExpiry: false,
      productTop1: true,
      productTop3: true,
      printMethod: 'inkjet',
      legibility: 'fair',
    },
    {
      hasBatchTruth: true,
      hasExpiryTruth: true,
      hasProductTruth: true,
      batchSuggested: true,
      batchExact: false,
      batchLenient: false,
      expirySuggested: false,
      expiryMonth: false,
      mfgAsExpiry: false,
      productTop1: false,
      productTop3: true,
      printMethod: 'inkjet',
      legibility: 'fair',
    },
    {
      hasBatchTruth: true,
      hasExpiryTruth: false,
      hasProductTruth: true,
      batchSuggested: false,
      batchExact: false,
      batchLenient: false,
      expirySuggested: false,
      expiryMonth: false,
      mfgAsExpiry: false,
      productTop1: false,
      productTop3: false,
      printMethod: 'SECRET-METHOD-X',
      legibility: 'poor',
    },
  ];
  const a = aggregate(rows, [400, 600, 1000], { unreadable: 1, externalRequests: 0 });
  assert.equal(a.batch.exactMatchRate, 1 / 3);
  assert.equal(a.expiry.monthMatchRate, 1 / 2);
  assert.equal(a.product.top1, 1 / 3);
  assert.equal(a.product.top3, 2 / 3);
  assert.equal(a.timePerPhotoMs.median, 600);
  const text = formatReport(a);
  assert.match(text, /batch\s+exact match 33\.3%/);
  // A group smaller than three is folded into "other": its name must not be printed.
  assert.ok(!text.includes('SECRET-METHOD-X'));
  assert.ok(!JSON.stringify(a).includes('SECRET-METHOD-X'));
});

test('synthetic specs are reproducible and cover every print condition and layout', () => {
  const a = buildSpecs(48, 7);
  assert.deepEqual(a, buildSpecs(48, 7));
  assert.notDeepEqual(a, buildSpecs(48, 8));
  assert.equal(new Set(a.map((s) => s.tier.name)).size, 4);
  assert.equal(new Set(buildSpecs(200, 7).map((s) => s.layout)).size, 10);
  assert.ok(
    a.some((s) => /^20\d\d[-.]\d\d$/.test(s.expiryRaw)) ||
      buildSpecs(200, 7).some((s) => /^20\d\d[-.]\d\d$/.test(s.expiryRaw)),
  );
  for (const s of a) assert.match(s.expiry, /^20\d\d-\d\d$/);
});
