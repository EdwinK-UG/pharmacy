import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The phone page of the phone link (ADR-023) holds nothing and sells nothing: it must never reach
 * the ledger, the licence, sign-in, the till, printing, receiving, reports or backup, nor the PC end
 * of the link (which signs with the device key). Structural, like the counting page: this walks every
 * module the phone page can reach and fails on one outside a short list.
 */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWED = [
  'phone-link/PhoneLinkApp.tsx',
  'phone-link/LinkScanner.tsx',
  'phone-link/phone-client.ts',
  'phone-link/scan-feedback.ts',
  'phone-link/relay-url.ts',
  'pwa.ts',
  'pos/zxing-scanner.ts', // the camera barcode reader (local WASM)
  'reading/resize.ts', // the photo resize (pure canvas code)
  'reading/policy.ts', // its error type (type imports only)
  'ui/',
];

const NEVER = [
  /db\/client/,
  /licence\//,
  /auth\//,
  /pos\/(RetailPos|catalogue)/,
  /wholesale\//,
  /print\//,
  /receiving\//,
  /reports\//,
  /products\/ProductsView/,
  /backup\//,
  /phone-link\/(pc|pc-link|hub|PhoneLinkButton|PhoneLinkWatcher)/,
  /reading\/(identity|cloud-client)/,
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

describe('the phone link page is isolated from the till', () => {
  const reach = [...reachableFrom(resolve(SRC, 'phone-link/PhoneLinkApp.tsx'))].map((f) =>
    relative(SRC, f).replaceAll('\\', '/'),
  );

  it('reaches only modules on the allowed list', () => {
    const stray = reach.filter(
      (f) => !ALLOWED.some((a) => (a.endsWith('/') ? f.startsWith(a) : f === a)),
    );
    expect(stray).toEqual([]);
  });

  it('never reaches the ledger, licence, sign-in, till, printing, receiving, reports, backup or the PC end', () => {
    expect(reach.filter((f) => NEVER.some((re) => re.test(f)))).toEqual([]);
    expect(reach.length).toBeGreaterThan(4);
  });

  it('the phone page opens no database, signs nothing and sends no licence', () => {
    for (const f of reach.filter((r) => r.startsWith('phone-link/'))) {
      const text = readFileSync(resolve(SRC, f), 'utf8');
      expect(text, f).not.toMatch(
        /getAppLedger|\.dispatch\(|createDeviceProof|loadCloudIdentity|readStoredLicence|useLicence|useAuth\b|@dawa\/licensing|@dawa\/core/,
      );
    }
  });
});
