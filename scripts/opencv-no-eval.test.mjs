import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { patchOpencvSource } from './lib/opencv-no-eval-plugin.mjs';

/**
 * The photo reader's OpenCV.js must start under the app's Content-Security-Policy, which allows
 * `'wasm-unsafe-eval'` but not `'unsafe-eval'` (apps/web/public/_headers, tauri.conf.json). A Node
 * context with `codeGeneration: { strings: false, wasm: true }` refuses `eval` and `new Function`
 * the same way, so the library is run there: as published it fails, as the build rewrites it
 * (scripts/lib/opencv-no-eval-plugin.mjs) it starts and does real work.
 */

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
// OpenCV.js is PaddleOCR's dependency: resolve it the way the app's build does.
// (PaddleOCR's package has no CommonJS entry, so start from its folder.)
const paddleDir = realpathSync(join(root, 'apps/web/node_modules/@paddleocr/paddleocr-js'));
const paddleRequire = createRequire(join(paddleDir, 'package.json'));
const opencvPath = paddleRequire.resolve('@techstark/opencv-js');
const published = readFileSync(opencvPath, 'utf8');

/**
 * Runs OpenCV.js with string evaluation off; resolves with `{ cv }` once it has started, or rejects
 * with what it reported when it could not start (Emscripten reports start-up failures through
 * `console.warn` and then throws inside its own promise callbacks).
 */
async function startOpencvWithoutEval(source) {
  let failure = null;
  const report = (...args) => {
    const text = args.map(String).join(' ');
    if (/error|abort|failed/i.test(text)) failure ??= new Error(text);
  };
  const sandbox = {
    module: { exports: {} },
    console: { log() {}, warn: report, error: report },
    WebAssembly,
    setTimeout,
    clearTimeout,
    TextDecoder,
    performance,
    atob,
    Uint8Array,
  };
  sandbox.exports = sandbox.module.exports;
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(source, context, { filename: 'opencv.js' });
  const cv = sandbox.module.exports;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      // Never resolve with `cv` itself: Emscripten's module is a "thenable" and would be awaited again.
      if (err) reject(err);
      else resolve({ cv });
    };
    const poll = setInterval(() => {
      if (failure) finish(failure);
    }, 50);
    const timer = setTimeout(
      () => finish(failure ?? new Error('OpenCV.js did not start')),
      120_000,
    );
    cv.then(() => finish(null));
  });
}

test('the rewrite takes out every string evaluation', () => {
  assert.match(published, /new Function\(/, 'the published library is expected to need it');
  const patched = patchOpencvSource(published);
  assert.doesNotMatch(patched, /\bnew Function\s*\(/);
  assert.doesNotMatch(patched, /\bnew_\(\s*Function\b/);
  assert.doesNotMatch(patched, /(?<![\w$.])eval\s*\(/);
});

test('the rewrite refuses a library it does not recognise', () => {
  assert.throws(() => patchOpencvSource('var x = 1;'), /no longer matches/);
  const twice = `${published}\n${published}`;
  assert.throws(() => patchOpencvSource(twice), /no longer matches/);
});

test('published OpenCV.js cannot start without string evaluation (the reported failure)', async () => {
  await assert.rejects(() => startOpencvWithoutEval(published), /Code generation from strings/);
});

test('rewritten OpenCV.js starts and works without string evaluation', async () => {
  const { cv } = await startOpencvWithoutEval(patchOpencvSource(published));
  // Classes and their methods come from the two rewritten embind helpers.
  const mat = cv.matFromArray(2, 3, cv.CV_8UC1, [1, 2, 3, 4, 5, 6]);
  assert.equal(mat.rows, 2);
  assert.equal(mat.cols, 3);
  assert.equal(mat.constructor.name, 'Mat');
  const out = new cv.Mat();
  cv.threshold(mat, out, 3, 255, cv.THRESH_BINARY);
  assert.deepEqual(Array.from(out.data), [0, 0, 0, 255, 255, 255]);
  const size = new cv.Size(4, 5);
  const resized = new cv.Mat();
  cv.resize(mat, resized, size, 0, 0, cv.INTER_NEAREST);
  assert.equal(resized.cols, 4);
  assert.equal(resized.rows, 5);
  // A wrong call still fails the way it did: embind's own named error class and message.
  assert.throws(
    () => cv.threshold(mat),
    (err) => err.name === 'BindingError' && /called with 1 arguments, expected 5/.test(err.message),
  );
  assert.throws(
    () => mat.rowRange(),
    (err) => err.name === 'BindingError' && /invalid number of arguments \(0\)/.test(err.message),
  );
  for (const m of [mat, out, resized]) m.delete();
});
