import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, '..');

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkSourceFiles(full, out);
    } else if (/\.(?:ts|tsx)$/.test(entry) && !entry.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('apps/invoice-reader security and wording guards', () => {
  it('enforces strict CSP in public/_headers (no unsafe-eval, no inline scripts, restricted connect-src)', () => {
    const headers = readFileSync(join(appRoot, 'public/_headers'), 'utf8');
    const cspLine = headers
      .split('\n')
      .find((line) => line.trim().startsWith('Content-Security-Policy:'));
    expect(cspLine).toBeTruthy();
    const csp = cspLine ?? '';

    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).toContain('https://reader.dawatill.app');
    expect(csp).toContain('https://reader-staging.dawatill.app');
    expect(csp).not.toContain('generativelanguage.googleapis.com');
    expect(csp).not.toContain('api.anthropic.com');
    expect(csp).not.toContain('api.openai.com');
  });

  it('contains no AI model keys, SDKs, or model hosts in source', () => {
    const forbidden = [
      'generativelanguage.googleapis.com',
      'api.anthropic.com',
      'api.openai.com',
      '@anthropic-ai/',
      '@google/genai',
      'GEMINI_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
    ];
    const files = walkSourceFiles(join(appRoot, 'src'));
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const needle of forbidden) {
        expect(content, `${file} must not contain ${needle}`).not.toContain(needle);
      }
    }
  });

  it('uses plain wording on screen (no GRN, OCR, or blister in UI components)', () => {
    const uiFiles = walkSourceFiles(join(appRoot, 'src/screens'));
    const jargon = [/\bGRN\b/, /\bOCR\b/, /\bblister\b/i];
    for (const file of uiFiles) {
      const content = readFileSync(file, 'utf8');
      for (const re of jargon) {
        expect(content, `${file} must not show jargon matching ${re}`).not.toMatch(re);
      }
    }
  });
});
