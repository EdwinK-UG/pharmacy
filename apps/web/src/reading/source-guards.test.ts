import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CLOUD_READER_DEFAULT_URL } from '@dawa/cloud-reading';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../../..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (/\.(ts|tsx|mjs|json)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe('no model key ships inside an app (ADR-022)', () => {
  const appFiles = [
    ...sources(join(root, 'apps/web/src')),
    ...sources(join(root, 'packages/cloud-reading/src')),
    ...sources(join(root, 'packages/ingest/src')),
    ...sources(join(root, 'packages/reader-kit/src')),
    ...sources(join(root, 'apps/desktop/src-tauri/src')),
  ];

  it('no app or shared package mentions the key, the SDK or the model service host', () => {
    for (const f of appFiles) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/sk-ant-/);
      expect(text, f).not.toMatch(/ANTHROPIC_API_KEY/);
      expect(text, f).not.toMatch(/@anthropic-ai\/sdk/);
      expect(text, f).not.toMatch(/api\.anthropic\.com/);
    }
  });

  it('the web app and the shared packages do not depend on the SDK', () => {
    for (const pkg of [
      'apps/web',
      'apps/desktop',
      'packages/cloud-reading',
      'packages/ingest',
      'packages/reader-kit',
    ]) {
      const json = readFileSync(join(root, pkg, 'package.json'), 'utf8');
      expect(json, pkg).not.toMatch(/anthropic/i);
    }
  });
});

describe('the desktop shell may reach the cloud reader (and only that new host)', () => {
  it('connect-src lists the reader host', () => {
    const conf = JSON.parse(
      readFileSync(join(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'),
    ) as { app: { security: { csp: string } } };
    const csp = conf.app.security.csp;
    const connect = /connect-src ([^;]+)/.exec(csp)?.[1] ?? '';
    expect(connect.split(/\s+/)).toContain(CLOUD_READER_DEFAULT_URL);
    // The phone link's WebSocket (ADR-023) is listed explicitly, not left to https: matching wss:.
    expect(connect.split(/\s+/)).toContain(CLOUD_READER_DEFAULT_URL.replace(/^https/, 'wss'));
    expect(connect).toContain("'self'");
    // Everything else about the CSP is unchanged: no wildcard, no unsafe-eval.
    expect(csp).not.toContain('*');
    expect(csp).not.toContain("'unsafe-eval'");
  });
});
