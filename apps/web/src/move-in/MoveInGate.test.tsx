import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MoveInWizard } from './MoveInView.js';

// An owner with backup keys already set up, on a real (not test) licence.
vi.mock('../auth/context.js', () => ({
  useAuth: () => ({ user: { id: 'user-owner', role: 'owner' }, can: () => true }),
}));
vi.mock('../licence/context.js', () => ({ useLicence: () => ({ status: null }) }));
vi.mock('../tenant.js', () => ({ useTenantIdentity: () => null }));
vi.mock('../backup/actions.js', () => ({
  hasBackupKeys: () => true,
  // Never answers: the screen as it is before the last backup time has been read.
  readLastBackups: () => new Promise(() => undefined),
  backupToFile: vi.fn(),
}));

describe('Move in: the backup step before the last backup time is known', () => {
  it('says it is checking, and offers neither "Back up now" nor Continue yet', () => {
    // A static render runs no effects, so this is exactly the first paint of the step.
    const html = renderToStaticMarkup(
      <MoveInWizard
        onClose={() => undefined}
        onChanged={() => undefined}
        onOpenProducts={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="move-in-step-before"');
    expect(html).toContain('data-testid="move-in-backup-checking"');
    expect(html).toContain('Checking your last backup…');
    // A recent backup may already exist: a button here would vanish under the user's finger.
    expect(html).not.toContain('data-testid="move-in-backup-now"');
    expect(html).not.toContain('data-testid="bk-pass"');
    expect(html).toMatch(/<button[^>]*data-testid="move-in-continue-before"[^>]*disabled=""/);
  });
});
