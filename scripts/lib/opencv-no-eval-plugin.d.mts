import type { Plugin } from 'vite';

/** Rewrites OpenCV.js glue so it never builds code from strings (see the .mjs). */
export function opencvNoEvalPlugin(name?: string): Plugin;

/** The rewrite itself; throws when the published file no longer matches. */
export function patchOpencvSource(code: string): string;
