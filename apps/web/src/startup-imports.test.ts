import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The code loaded before the sign-in screen (review R3-P7). Code that only some screens or some
 * devices use is imported where it is used, so a till does not load it just to show the names.
 * This walks the static imports from the app's start and fails if one of them comes back.
 */

const SRC = resolve(dirname(fileURLToPath(import.meta.url)));

/** Modules that must load only when used: the camera dialog and the barcode reader. */
const LATER = ['ui/CameraScanner.tsx', 'pos/zxing-scanner.ts'];
/** Packages that must not load before sign-in. */
const LATER_PACKAGES = ['@dawa/ingest', 'zxing-wasm'];

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec.replace(/\.js$/, ''));
  for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
    if (existsSync(base + ext)) return base + ext;
  }
  return null;
}

/** Static imports only: `import(...)` loads later, and `import type` brings no code. */
function staticImports(file: string): string[] {
  const text = readFileSync(file, 'utf8').replace(
    /import\s+type\s[^;]*?from\s*['"][^'"]+['"]/gs,
    '',
  );
  return [...text.matchAll(/(?:\bfrom|^\s*import)\s*['"]([^'"]+)['"]/gm)].map(
    (m) => m[1] as string,
  );
}

function startup(): { files: string[]; packages: Map<string, string> } {
  const seen = new Set<string>();
  const packages = new Map<string, string>();
  // main.tsx loads App and the database client at start, by dynamic import.
  const queue = ['main.tsx', 'App.tsx', 'db/client.ts'].map((f) => resolve(SRC, f));
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of staticImports(file)) {
      const target = resolveImport(file, spec);
      if (target) queue.push(target);
      else if (!spec.startsWith('.')) packages.set(spec, relative(SRC, file));
    }
  }
  return { files: [...seen].map((f) => relative(SRC, f).replaceAll('\\', '/')), packages };
}

describe('the code loaded before sign-in', () => {
  const { files, packages } = startup();

  it('walks the app', () => {
    expect(files).toContain('pos/RetailPos.tsx');
    expect(files.length).toBeGreaterThan(50);
  });

  it('does not include the camera dialog or the barcode reader', () => {
    expect(files.filter((f) => LATER.includes(f))).toEqual([]);
  });

  it('does not include the invoice readers or the barcode reader package', () => {
    const found = [...packages].filter(([spec]) =>
      LATER_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`)),
    );
    expect(found).toEqual([]);
  });
});
