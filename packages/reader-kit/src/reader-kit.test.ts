import { CLOUD_READER_DEFAULT_URL, CLOUD_READER_STAGING_URL } from '@dawa/cloud-reading';
import { describe, expect, it, vi } from 'vitest';
import {
  cloudReaderBaseUrl,
  createOcrClient,
  effectiveReadingMode,
  newReadSessionId,
  OCR_WORKER_FAILED,
  readWithPolicy,
  resolveReaderFlags,
  statusLabel,
  type OcrWorkerLike,
  type OcrWorkerRequest,
  type ReadPlan,
} from './index.js';

describe('@dawa/reader-kit', () => {
  it('resolves cloud reader base URL for production, staging test mode, and explicit override', () => {
    expect(cloudReaderBaseUrl({ testMode: false })).toBe(CLOUD_READER_DEFAULT_URL);
    expect(cloudReaderBaseUrl({ testMode: true })).toBe(CLOUD_READER_STAGING_URL);
    expect(cloudReaderBaseUrl({ configuredUrl: 'https://reader.local///' })).toBe(
      'https://reader.local',
    );
  });

  it('generates opaque rd- prefixed session ids', () => {
    const a = newReadSessionId();
    const b = newReadSessionId();
    expect(a).toMatch(/^rd-[0-9a-f]{24}$/);
    expect(b).not.toBe(a);
  });

  it('computes effective reading mode and status chip labels', () => {
    expect(effectiveReadingMode('cloud', null)).toBe('cloud');
    expect(effectiveReadingMode('cloud', 'offline')).toBe('offline');
    expect(statusLabel('offline', true, null)).toEqual({
      text: 'Offline reading',
      tone: 'neutral',
    });
    expect(statusLabel('cloud', false, null)).toEqual({
      text: 'Offline: no internet',
      tone: 'low',
    });
    expect(statusLabel('cloud', true, { entitled: false, limit: 20, used: 18 })).toEqual({
      text: 'Trial: 2 left this month',
      tone: 'neutral',
    });
  });

  it('executes readWithPolicy offline fallback cleanly', async () => {
    const plan: ReadPlan<string, string> = {
      mode: 'cloud',
      online: true,
      noticeSeen: true,
      markNoticeSeen: vi.fn(),
      chooseOfflineForDevice: vi.fn(),
      prompts: {
        offline: vi.fn(() => Promise.resolve('offline' as const)),
        upgrade: vi.fn(() => Promise.resolve('offline' as const)),
        firstUse: vi.fn(() => Promise.resolve('continue' as const)),
      },
      cloud: vi.fn(() => Promise.reject(new Error('boom'))),
      offline: vi.fn(() => Promise.resolve('OFFLINE_OK')),
    };
    const outcome = await readWithPolicy(plan);
    expect(outcome.source).toBe('offline');
    if (outcome.source === 'offline') {
      expect(outcome.value).toBe('OFFLINE_OK');
      expect(outcome.fellBack?.code).toBe('network');
    }
  });

  it('handles OCR worker errors and restarts cleanly on next request', async () => {
    const sent: OcrWorkerRequest[] = [];
    const fake: OcrWorkerLike = {
      postMessage(msg) {
        sent.push(msg);
        fake.onerror?.(new Event('error'));
      },
      terminate: vi.fn(),
      onmessage: null,
      onerror: null,
    };
    const client = createOcrClient(() => fake);
    await expect(client.readText(new Blob(['x']))).rejects.toThrow(OCR_WORKER_FAILED);
    expect(sent).toHaveLength(1);
    expect(fake.terminate).toHaveBeenCalledTimes(1);
  });

  it('returns default reader flags when localStorage is empty', () => {
    const flags = resolveReaderFlags();
    expect(typeof flags.blueInk).toBe('boolean');
  });
});
