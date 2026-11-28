import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildBrandOverlay, mergePatch } from './brand-overlay.mjs';

const base = JSON.parse(
  readFileSync(fileURLToPath(new URL('../src-tauri/tauri.conf.json', import.meta.url)), 'utf8'),
);

test('the branded window keeps its size and minimum size; only the title changes', () => {
  const overlay = buildBrandOverlay({
    brand: { appName: 'Titanium Family Medicare POS' },
    baseConfig: base,
  });
  const merged = mergePatch(base, overlay);
  const w = merged.app.windows[0];
  const original = base.app.windows[0];
  assert.equal(w.title, 'Titanium Family Medicare POS');
  for (const k of ['width', 'height', 'minWidth', 'minHeight']) {
    assert.equal(w[k], original[k], k);
    assert.ok(typeof w[k] === 'number', `${k} must survive the merge`);
  }
  assert.equal(merged.productName, 'Titanium Family Medicare POS');
  assert.equal(merged.app.windows.length, 1);
});

test('a title-only window would lose the size (the bug this guards against)', () => {
  const merged = mergePatch(base, { app: { windows: [{ title: 'X' }] } });
  assert.equal(merged.app.windows[0].width, undefined);
});

test('icons and the signing bundle are added only when present', () => {
  const plain = buildBrandOverlay({ brand: { appName: 'A' }, baseConfig: base });
  assert.deepEqual(plain.bundle, {});
  const full = buildBrandOverlay({
    brand: { appName: 'A' },
    baseConfig: base,
    icons: ['/x/icon.ico'],
    signingBundle: { windows: { certificateThumbprint: 'AB' } },
  });
  assert.deepEqual(full.bundle, {
    icon: ['/x/icon.ico'],
    windows: { certificateThumbprint: 'AB' },
  });
});

test('the base config really has a full window to carry over', () => {
  const w = base.app.windows[0];
  assert.ok(w.width && w.height && w.minWidth && w.minHeight);
});
