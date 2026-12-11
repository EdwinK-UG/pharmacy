import type { Plugin } from 'vite';

/** ONNX Runtime's CPU-only, extern-wasm build for the app and the reader gate (see the .mjs). */
export function ortCpuOnlyPlugin(name?: string): Plugin;
