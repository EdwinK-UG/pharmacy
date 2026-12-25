import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Counting-only mode must have no path to selling, printing receipts or changing prices without a
 * licence (P1d). It is structural: the counting app opens no ledger and no licence, so there is
 * nothing for such a path to run on. This test walks every module the counting app can reach and
 * fails if one is outside a short allowed list. To add a module to the list, a person must decide
 * that it is safe, here, in review.
 */

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Paths (relative to src/) the counting app may reach. Prefix match on directories ending in "/". */
const ALLOWED = [
  'phone-count/',
  'stock/CountLineFields.tsx',
  'label-capture/LabelCapture.tsx',
  'label-capture/fields.ts',
  'label-capture/quantity.ts',
  'label-capture/SpeakQuantity.tsx',
  'label-capture/SpeakLine.tsx',
  'label-capture/stock-speech.ts',
  'label-capture/readers.ts',
  'ocr/ocr-client.ts',
  'packscan/pack-ocr.ts',
  'packscan/pack-extract.ts',
  'stock/opening-model.ts',
  'products/scan-code.ts',
  'reference/', // the NDA name suggestions (local worker, local data)
  'pwa.ts',
  'pos/zxing-scanner.ts', // the camera barcode reader (local WASM)
  'auth/context.ts', // CameraScanner reads "is the till locked?"; null here
  'ui/',
];

/** What must never be reachable, whatever the allow list says. */
const NEVER = [
  /db\/client/,
  /licence\//,
  /auth\/(session|AuthProvider|storage)/,
  /pos\/(RetailPos|catalogue)/,
  /wholesale\//,
  /print\//,
  /receiving\//,
  /reports\//,
  /products\/ProductsView/,
  /backup\//,
];

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec.replace(/\.js$/, ''));
  for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
    if (existsSync(base + ext)) return base + ext;
  }
  return null;
}

function reachableFrom(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    // `import type` is erased by the compiler: it brings no code in.
    const text = readFileSync(file, 'utf8').replace(
      /import\s+type\s[^;]*?from\s*['"][^'"]+['"]/gs,
      '',
    );
    for (const m of text.matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)) {
      const target = resolveImport(file, m[1] as string);
      if (target) queue.push(target);
    }
  }
  return seen;
}

describe('counting-only mode is isolated from selling', () => {
  const reach = [...reachableFrom(resolve(SRC, 'phone-count/PhoneCountApp.tsx'))].map((f) =>
    relative(SRC, f).replaceAll('\\', '/'),
  );

  it('reaches only modules on the allowed list', () => {
    const stray = reach.filter(
      (f) => !ALLOWED.some((a) => (a.endsWith('/') ? f.startsWith(a) : f === a)),
    );
    expect(stray).toEqual([]);
  });

  it('never reaches the ledger, the licence, sign-in, the till, printing, receiving, reports or backup', () => {
    expect(reach.filter((f) => NEVER.some((re) => re.test(f)))).toEqual([]);
    expect(reach.length).toBeGreaterThan(5); // the walk really walked
  });

  it('the counting app never opens a database or dispatches a command', () => {
    for (const f of reach.filter((r) => r.startsWith('phone-count/'))) {
      const text = readFileSync(resolve(SRC, f), 'utf8');
      expect(text, f).not.toMatch(
        /getAppLedger|\.dispatch\(|sale\.completed|price_list|useLicence|useAuth\b/,
      );
    }
  });
});
