import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Source-level guards for rules that must not regress silently (PLAN §16 rule 10, M10/M11
 * carry-overs). They scan the app's own source, so a UI change that bypasses the core fails CI.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir = SRC, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const full = join(dir, e);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.(ts|tsx)$/.test(e) && !/\.test\.(ts|tsx)$/.test(e)) out.push(full);
  }
  return out;
}

describe('licensing cannot be bypassed from the UI', () => {
  it("no app source builds a CommandBus without licence enforcement ('unenforced' is for tests)", () => {
    const offenders = sources().filter((f) => /['"]unenforced['"]/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('the pharmacy identity has exactly one source: the verified licence (no brand/tenant import)', () => {
    for (const f of sources()) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/__DAWA_BRAND__\s*\.\s*tenant/);
      expect(text, f).not.toMatch(
        /brand\.(legalName|tradingName|premisesLicenceNo|licenceProfile)/,
      );
    }
  });

  it('the alerts engine runs as the system principal, not as the signed-in user', () => {
    const engine = readFileSync(join(SRC, 'alerts/engine.ts'), 'utf8');
    expect(engine).toContain('actorUserId: SYSTEM_PRINCIPAL_ID');
    expect(engine).not.toMatch(/actorUserId:\s*currentUserId\(\)/);
  });

  it('data export never dispatches a command (it cannot be blocked by a licence rule)', () => {
    const exp = readFileSync(join(SRC, 'licence/export-data.ts'), 'utf8');
    expect(exp).not.toMatch(/\.dispatch\(/);
    expect(exp).not.toMatch(/\bbus\b/);
  });
});
