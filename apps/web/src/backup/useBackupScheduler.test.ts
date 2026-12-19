import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  hasBackupKeys: vi.fn(() => true),
  isDriveConnected: vi.fn(() => true),
  readBackupSettings: vi.fn(() =>
    Promise.resolve({ drive: { enabled: true, segmentMinutes: 15, snapshotHours: 24 } }),
  ),
  runDriveBackup: vi.fn(() => Promise.resolve({ snapshot: false, segments: 0 })),
  dropHeldDriveSnapshot: vi.fn(),
}));
vi.mock('./actions.js', () => actions);

const { scheduledDriveBackup } = await import('./useBackupScheduler.js');

describe('scheduled Drive backup (R2-M1)', () => {
  beforeEach(() => {
    for (const fn of Object.values(actions)) fn.mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does nothing while the computer knows it is offline: the database is not read', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    expect(await scheduledDriveBackup()).toBeNull();
    expect(actions.runDriveBackup).not.toHaveBeenCalled();
    expect(actions.readBackupSettings).not.toHaveBeenCalled();
    // Offline keeps a held snapshot: it is re-sent when the connection is back.
    expect(actions.dropHeldDriveSnapshot).not.toHaveBeenCalled();
  });

  it('runs a pass when online, Drive is connected and switched on', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    expect(await scheduledDriveBackup()).toEqual({ snapshot: false, segments: 0 });
    expect(actions.runDriveBackup).toHaveBeenCalledTimes(1);
  });

  it('skips without keys, without a Google link, or when switched off', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    actions.hasBackupKeys.mockReturnValueOnce(false);
    expect(await scheduledDriveBackup()).toBeNull();
    actions.isDriveConnected.mockReturnValueOnce(false);
    expect(await scheduledDriveBackup()).toBeNull();
    actions.readBackupSettings.mockResolvedValueOnce({
      drive: { enabled: false, segmentMinutes: 15, snapshotHours: 24 },
    });
    expect(await scheduledDriveBackup()).toBeNull();
    expect(actions.runDriveBackup).not.toHaveBeenCalled();
    // A held snapshot (about 10 MB) is not kept for a Drive that is unlinked or switched off.
    expect(actions.dropHeldDriveSnapshot).toHaveBeenCalledTimes(3);
  });
});
