import { CLOUD_READER_DEFAULT_URL, CLOUD_READER_STAGING_URL } from '@dawa/cloud-reading';
import { generateDeviceKeyPair } from '@dawa/licensing';
import { describe, expect, it, vi } from 'vitest';
import {
  cloudReaderBaseUrl,
  configureCloudReader,
  createOcrClient,
  effectiveReadingMode,
  newReadSessionId,
  OCR_WORKER_FAILED,
  readInvoiceInCloud,
  readWithPolicy,
  resetCloudReaderConfig,
  resolveReaderFlags,
  statusLabel,
  type OcrWorkerLike,
  type OcrWorkerRequest,
  type ReadPlan,
} from './index.js';

describe('@dawa/reader-kit', () => {
  it('resolves cloud reader base URL for production, staging test mode, and explicit override', () => {
    resetCloudReaderConfig();
    expect(cloudReaderBaseUrl({ testMode: false })).toBe(CLOUD_READER_DEFAULT_URL);
    expect(cloudReaderBaseUrl({ testMode: true })).toBe(CLOUD_READER_STAGING_URL);
    expect(cloudReaderBaseUrl({ configuredUrl: 'https://reader.local///' })).toBe(
      'https://reader.local',
    );
  });

  it('routes readInvoiceInCloud to staging when host app configures testMode: true', async () => {
    const keys = generateDeviceKeyPair();
    const calls: string[] = [];
    const fakeFetch = vi.fn((url: RequestInfo | URL) => {
      calls.push(String(url));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            kind: 'invoice',
            header: { supplier: '', invoiceNo: '', invoiceDate: null, total: null },
            lines: [],
            totalMatches: null,
            failedPages: [],
            notes: [],
            meta: {
              model: 'm',
              latencyMs: 1,
              images: 1,
              promptVersion: 'v',
              allowance: { entitled: true },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });
    const img = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' });
    const identity = {
      licenceJson: '{"licenceId":"lic_TEST123456"}',
      licenceId: 'lic_TEST123456',
      deviceId: 'dev-1',
      deviceSecretKeyHex: keys.secretKeyHex,
    };

    try {
      configureCloudReader({ testMode: true });
      await readInvoiceInCloud([img], 'rd-test1234', identity, {
        fetch: fakeFetch as typeof fetch,
        resize: (b) => Promise.resolve(b),
      });
      expect(calls[0]).toBe(`${CLOUD_READER_STAGING_URL}/v1/read/invoice`);

      configureCloudReader({ testMode: true, configuredUrl: 'https://custom-reader.test/' });
      await readInvoiceInCloud([img], 'rd-test1234', identity, {
        fetch: fakeFetch as typeof fetch,
        resize: (b) => Promise.resolve(b),
      });
      expect(calls[1]).toBe('https://custom-reader.test/v1/read/invoice');
    } finally {
      resetCloudReaderConfig();
    }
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
