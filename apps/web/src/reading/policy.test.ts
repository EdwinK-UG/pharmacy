import { describe, expect, it, vi } from 'vitest';
import {
  CloudReadError,
  fallbackMessage,
  readWithPolicy,
  type ReadPlan,
  type ReadPrompts,
} from './policy.js';

function plan(over: Partial<ReadPlan<string, string>> = {}) {
  const prompts: ReadPrompts = {
    offline: vi.fn(() => Promise.resolve('offline' as const)),
    upgrade: vi.fn(() => Promise.resolve('offline' as const)),
    firstUse: vi.fn(() => Promise.resolve('continue' as const)),
  };
  const p: ReadPlan<string, string> = {
    mode: 'cloud',
    online: true,
    noticeSeen: true,
    markNoticeSeen: vi.fn(),
    chooseOfflineForDevice: vi.fn(),
    prompts,
    cloud: vi.fn(() => Promise.resolve('CLOUD')),
    offline: vi.fn(() => Promise.resolve('OFFLINE')),
    ...over,
  };
  return { p, prompts };
}

describe('readWithPolicy (ADR-022)', () => {
  it('reads in the cloud when chosen and online', async () => {
    const { p } = plan();
    expect(await readWithPolicy(p)).toEqual({ source: 'cloud', value: 'CLOUD' });
    expect(p.offline).not.toHaveBeenCalled();
  });

  it('reads on this computer, with no prompt and no network, when offline reading is chosen', async () => {
    const { p, prompts } = plan({ mode: 'offline', online: false });
    expect(await readWithPolicy(p)).toEqual({ source: 'offline', value: 'OFFLINE' });
    expect(p.cloud).not.toHaveBeenCalled();
    expect(prompts.offline).not.toHaveBeenCalled();
  });

  it('cloud chosen but no internet: asks, then reads on this computer on request', async () => {
    const { p, prompts } = plan({ online: false });
    expect(await readWithPolicy(p)).toEqual({ source: 'offline', value: 'OFFLINE' });
    expect(prompts.offline).toHaveBeenCalledTimes(1);
    expect(p.cloud).not.toHaveBeenCalled();
  });

  it('cloud chosen but no internet: Cancel reads nothing', async () => {
    const { p, prompts } = plan({ online: false });
    vi.mocked(prompts.offline).mockResolvedValueOnce('cancel');
    expect(await readWithPolicy(p)).toEqual({ source: 'cancelled' });
    expect(p.offline).not.toHaveBeenCalled();
  });

  it('shows the privacy notice once, before anything is sent', async () => {
    const { p, prompts } = plan({ noticeSeen: false });
    expect((await readWithPolicy(p)).source).toBe('cloud');
    expect(prompts.firstUse).toHaveBeenCalledTimes(1);
    expect(p.markNoticeSeen).toHaveBeenCalledTimes(1);
  });

  it('the notice can switch this computer to offline reading: nothing is sent', async () => {
    const { p, prompts } = plan({ noticeSeen: false });
    vi.mocked(prompts.firstUse).mockResolvedValueOnce('offline');
    expect(await readWithPolicy(p)).toEqual({ source: 'offline', value: 'OFFLINE' });
    expect(p.chooseOfflineForDevice).toHaveBeenCalledTimes(1);
    expect(p.cloud).not.toHaveBeenCalled();
  });

  it('cancelling the notice sends nothing and reads nothing', async () => {
    const { p, prompts } = plan({ noticeSeen: false });
    vi.mocked(prompts.firstUse).mockResolvedValueOnce('cancel');
    expect(await readWithPolicy(p)).toEqual({ source: 'cancelled' });
    expect(p.cloud).not.toHaveBeenCalled();
    expect(p.markNoticeSeen).not.toHaveBeenCalled();
  });

  it.each(['not_entitled', 'allowance_exhausted'] as const)(
    '%s shows the DawaTill Plus prompt, then reads on this computer',
    async (code) => {
      const allowance = { entitled: false, used: 20, limit: 20 };
      const { p, prompts } = plan({
        cloud: vi.fn(() => Promise.reject(new CloudReadError(code, 'x', allowance))),
      });
      expect(await readWithPolicy(p)).toEqual({ source: 'offline', value: 'OFFLINE' });
      expect(prompts.upgrade).toHaveBeenCalledWith({ reason: code, allowance });
    },
  );

  it('the upgrade prompt can be cancelled', async () => {
    const { p, prompts } = plan({
      cloud: vi.fn(() => Promise.reject(new CloudReadError('not_entitled', 'x'))),
    });
    vi.mocked(prompts.upgrade).mockResolvedValueOnce('cancel');
    expect(await readWithPolicy(p)).toEqual({ source: 'cancelled' });
  });

  it.each([
    'timeout',
    'network',
    'provider_error',
    'server',
    'refused',
    'rate_limited',
    'bad_response',
  ] as const)('any %s error falls back to this computer by itself and says so', async (code) => {
    const { p, prompts } = plan({
      cloud: vi.fn(() => Promise.reject(new CloudReadError(code, 'x'))),
    });
    const out = await readWithPolicy(p);
    expect(out).toMatchObject({ source: 'offline', value: 'OFFLINE' });
    expect(out.source === 'offline' && out.fellBack?.message).toBe(fallbackMessage(code));
    expect(prompts.upgrade).not.toHaveBeenCalled();
  });

  it('an unexpected thrown error also falls back', async () => {
    const { p } = plan({ cloud: vi.fn(() => Promise.reject(new TypeError('boom'))) });
    const out = await readWithPolicy(p);
    expect(out.source).toBe('offline');
  });

  it('the offline reader failing is not hidden', async () => {
    const { p } = plan({
      mode: 'offline',
      offline: vi.fn(() => Promise.reject(new Error('no models'))),
    });
    await expect(readWithPolicy(p)).rejects.toThrow('no models');
  });

  it('a wrong computer clock is named, not blamed on the licence', async () => {
    const { p } = plan({
      cloud: vi.fn(() =>
        Promise.reject(
          new CloudReadError(
            'licence_invalid',
            'The computer clock is wrong (more than 2 minutes out)',
          ),
        ),
      ),
    });
    const out = await readWithPolicy(p);
    expect(out.source === 'offline' && out.fellBack?.message).toMatch(/clock/);
  });
});
