/**
 * ONNX Runtime for the app and for the reader gate's harness, from one place (PR #173 review): the
 * package's own CPU-only build (`onnxruntime-web/wasm`) in its "extern wasm" form
 * (`ort.wasm.min.mjs`, what the package's `onnxruntime-web-use-extern-wasm` condition selects), not
 * the default `ort.wasm.bundle.min.mjs`. The bundle form references its WASM by URL, so Vite emits a
 * second 14.8 MB copy into assets/ that is never loaded: the app always loads
 * `ort-wasm-simd-threaded.{mjs,wasm}` from `/ort/` (`wasmPaths`; copied there by
 * prepare-ocr-assets.mjs). The reader gate measures the shipped runtime only while both use this.
 *
 * @param {string} name the plugin's name (for Vite's messages)
 * @returns {import('vite').Plugin}
 */
export function ortCpuOnlyPlugin(name = 'dawa-ort-cpu-only') {
  return {
    name,
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (source !== 'onnxruntime-web' && source !== 'onnxruntime-web/wasm') return null;
      const resolved = await this.resolve('onnxruntime-web/wasm', importer, {
        ...options,
        skipSelf: true,
      });
      if (!resolved) return null;
      if (!resolved.id.endsWith('/ort.wasm.bundle.min.mjs')) {
        this.error(`onnxruntime-web/wasm resolved to an unexpected file: ${resolved.id}`);
      }
      return {
        ...resolved,
        id: resolved.id.replace(/ort\.wasm\.bundle\.min\.mjs$/, 'ort.wasm.min.mjs'),
      };
    },
  };
}
