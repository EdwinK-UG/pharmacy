import { describe, expect, it, vi } from 'vitest';
import type { UpdateApi } from './api.js';
import { progressText, tidyNotes, updateNow } from './flow.js';
import { setAvailableVersion, silentUpdateCheck } from './notice.js';

function fakeApi(over: Partial<UpdateApi> = {}): UpdateApi {
  return {
    status: vi.fn(() => Promise.resolve({ configured: true, currentVersion: '0.2.0' })),
    check: vi.fn(() =>
      Promise.resolve({
        available: true,
        currentVersion: '0.2.0',
        version: '0.3.0',
        notes: 'Faster search',
        date: null,
      }),
    ),
    install: vi.fn(() => Promise.resolve()),
    progress: vi.fn(() =>
      Promise.resolve({ phase: 'idle' as const, downloaded: 0, total: null, error: null }),
    ),
    ...over,
  };
}

describe('Update now', () => {
  it('backs up first, then installs', async () => {
    const order: string[] = [];
    const api = fakeApi({ install: vi.fn(() => (order.push('install'), Promise.resolve())) });
    const res = await updateNow({
      hasBackupKeys: () => true,
      backup: () => (order.push('backup'), Promise.resolve({})),
      api,
    });
    expect(res).toEqual({ ok: true });
    expect(order).toEqual(['backup', 'install']);
  });

  it('does NOT install when the backup fails', async () => {
    const api = fakeApi();
    const res = await updateNow({
      hasBackupKeys: () => true,
      backup: () => Promise.reject(new Error('Disk full')),
      api,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.stage).toBe('backup');
      expect(res.message).toContain('NOT started');
      expect(res.message).toContain('Disk full');
    }
    expect(api.install).not.toHaveBeenCalled();
  });

  it('does NOT install, or even try a backup, when the backup is not set up', async () => {
    const api = fakeApi();
    const backup = vi.fn(() => Promise.resolve({}));
    const res = await updateNow({ hasBackupKeys: () => false, backup, api });
    expect(res.ok).toBe(false);
    expect(backup).not.toHaveBeenCalled();
    expect(api.install).not.toHaveBeenCalled();
  });

  it('reports an install failure in plain words', async () => {
    const api = fakeApi({
      install: () => Promise.reject('The update did not pass the safety check.'),
    });
    const res = await updateNow({
      hasBackupKeys: () => true,
      backup: () => Promise.resolve({}),
      api,
    });
    expect(res).toEqual({
      ok: false,
      stage: 'install',
      message: 'The update did not pass the safety check.',
    });
  });
});

describe('quiet check at start', () => {
  it('lights the notice when a newer version exists', async () => {
    const api = fakeApi();
    expect(await silentUpdateCheck({ api, online: true, enabled: true })).toBe('0.3.0');
    setAvailableVersion(null);
  });

  it('stays silent offline, when turned off, in a browser, or when no feed is set up', async () => {
    const api = fakeApi();
    expect(await silentUpdateCheck({ api, online: false, enabled: true })).toBeNull();
    expect(await silentUpdateCheck({ api, online: true, enabled: false })).toBeNull();
    expect(await silentUpdateCheck({ api: null, online: true, enabled: true })).toBeNull();
    expect(api.check).not.toHaveBeenCalled();
    const unset = fakeApi({
      status: () => Promise.resolve({ configured: false, currentVersion: '0.2.0' }),
    });
    expect(await silentUpdateCheck({ api: unset, online: true, enabled: true })).toBeNull();
    expect(unset.check).not.toHaveBeenCalled();
  });

  it('swallows any error (offline, server down)', async () => {
    const api = fakeApi({ check: () => Promise.reject('Could not reach the update server.') });
    expect(await silentUpdateCheck({ api, online: true, enabled: true })).toBeNull();
  });
});

describe('screen text', () => {
  it('trims and caps release notes', () => {
    expect(tidyNotes('  hi\r\nthere \n')).toBe('hi\nthere');
    expect(tidyNotes(null)).toBe('');
    expect(tidyNotes('x'.repeat(5000)).length).toBeLessThan(1600);
  });
  it('shows progress with or without a known size', () => {
    expect(progressText(0, null)).toBe('Downloading...');
    expect(progressText(5 * 1024 * 1024, null)).toBe('Downloading: 5.0 MB');
    expect(progressText(5 * 1024 * 1024, 10 * 1024 * 1024)).toBe(
      'Downloading: 5.0 MB of 10.0 MB (50%)',
    );
  });
});
