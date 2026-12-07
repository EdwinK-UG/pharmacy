import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildBrandOverlay,
  mergePatch,
  smokeBrowserArgs,
  HUB_BROWSER_ARGS,
  WEBVIEW2_DEFAULT_ARGS,
} from './brand-overlay.mjs';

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

test('the debug port is added to the window only for a smoke build, after the default arguments', () => {
  const shipping = buildBrandOverlay({ brand: { appName: 'A' }, baseConfig: base });
  // A shipped build keeps the window's own arguments, and never a debug port.
  assert.equal(
    shipping.app.windows[0].additionalBrowserArgs,
    base.app.windows[0].additionalBrowserArgs,
  );
  assert.ok(!JSON.stringify(shipping).includes('remote-debugging'));

  const smoke = buildBrandOverlay({
    brand: { appName: 'A' },
    baseConfig: base,
    smokeDebugPort: 9222,
  });
  const args = mergePatch(base, smoke).app.windows[0].additionalBrowserArgs;
  assert.equal(args, `${base.app.windows[0].additionalBrowserArgs} --remote-debugging-port=9222`);
  assert.ok(args.startsWith('--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection'));
  for (const a of HUB_BROWSER_ARGS) assert.ok(args.includes(a), a);
  // the rest of the window is untouched
  assert.equal(mergePatch(base, smoke).app.windows[0].minWidth, base.app.windows[0].minWidth);
});

test('the app window keeps WebView2 defaults and is never throttled or frozen in the background (ADR-027 §2a)', () => {
  const args = base.app.windows[0].additionalBrowserArgs;
  // Setting the arguments replaces wry's defaults: they must come first, unchanged.
  assert.ok(args.startsWith(`${WEBVIEW2_DEFAULT_ARGS} `));
  for (const a of HUB_BROWSER_ARGS) assert.ok(args.split(' ').includes(a), a);
  assert.ok(!args.includes('remote-debugging'));
});

test('a bad debug port is refused', () => {
  for (const bad of ['0', '80', '70000', '9222; calc', '--x', '']) {
    assert.throws(() => smokeBrowserArgs(bad), /Bad smoke debug port/, bad);
  }
  assert.equal(smokeBrowserArgs('9333').endsWith('--remote-debugging-port=9333'), true);
});

test('the overlay carries the brand update feed only when an updater section is given', () => {
  const none = buildBrandOverlay({ brand: { appName: 'X' }, baseConfig: base });
  assert.equal('plugins' in none, false);
  const updater = {
    pubkey: 'K',
    endpoints: ['https://downloads.dawatill.app/updates/titanium/latest.json'],
    windows: { installMode: 'passive' },
  };
  const merged = mergePatch(
    base,
    buildBrandOverlay({ brand: { appName: 'X' }, baseConfig: base, updater }),
  );
  assert.deepEqual(merged.plugins.updater, updater);
  assert.equal(base.plugins, undefined, 'the base config has no updater (plugin stays off)');
});
