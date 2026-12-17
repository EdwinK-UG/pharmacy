import { afterEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ modes: [] as string[], cloudCalls: 0, plans: [] as unknown[] }));

vi.mock('@dawa/reader-kit', async (importOriginal) => {
  const real = await importOriginal<typeof import('@dawa/reader-kit')>();
  return {
    ...real,
    readInvoiceInCloud: () => {
      seen.cloudCalls += 1;
      return Promise.reject(new Error('cloud reader called'));
    },
    readWithPolicy: (plan: { mode: string }) => {
      seen.modes.push(plan.mode);
      seen.plans.push(plan);
      return Promise.resolve({ source: 'cancelled' });
    },
  };
});

const { readInvoicePhotosForApp } = await import('./reading/read-invoice.js');
const { clearAllLocalData } = await import('./storage/idb.js');

const identity = {
  licenceJson: '{}',
  licenceId: 'LIC-SYN-1',
  deviceId: 'a'.repeat(64),
  deviceSecretKeyHex: 'b'.repeat(64),
};
const prompts = {
  firstUse: () => Promise.resolve('continue' as const),
  offline: () => Promise.resolve('offline' as const),
  upgrade: () => Promise.resolve('offline' as const),
};
const photo = new File([new Uint8Array([1, 2, 3])], 'synthetic.jpg', { type: 'image/jpeg' });

function read(cloudAllowed: boolean | undefined) {
  return readInvoicePhotosForApp({
    files: [photo],
    identity,
    readingMode: 'cloud',
    products: [],
    aliases: [],
    prompts,
    ...(cloudAllowed === undefined ? {} : { cloudAllowed }),
  });
}

afterEach(() => {
  seen.modes.length = 0;
  seen.plans.length = 0;
  seen.cloudCalls = 0;
});

describe('device-only reading (the free reader inside DawaTill)', () => {
  it('reads on this device even with a licence and cloud reading chosen', async () => {
    await read(false);
    expect(seen.modes).toEqual(['offline']);
  });

  it('its cloud step refuses without calling the cloud reader', async () => {
    await read(false);
    const plan = seen.plans[0] as { cloud: () => Promise<unknown> };
    await expect(plan.cloud()).rejects.toThrow();
    expect(seen.cloudCalls).toBe(0);
  });

  it('the standalone app still uses cloud reading when licensed (unchanged)', async () => {
    await read(undefined);
    expect(seen.modes).toEqual(['cloud']);
  });
});

describe('clearing the reader data inside DawaTill', () => {
  function fakeStorage(initial: Record<string, string>) {
    const map = new Map(Object.entries(initial));
    const store = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear(),
      key: (i: number) => [...map.keys()][i] ?? null,
      get length() {
        return map.size;
      },
    };
    // Object.keys(localStorage) lists the stored keys in a browser.
    return new Proxy(store, {
      ownKeys: () => [...map.keys()],
      getOwnPropertyDescriptor: (_t, k) =>
        typeof k === 'string' && map.has(k)
          ? { enumerable: true, configurable: true, value: map.get(k) }
          : undefined,
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("leaves DawaTill's own settings alone", async () => {
    const storage = fakeStorage({ 'dawa.deviceId': 'dev-1', 'dawa.backup.keyset.v1': 'k' });
    vi.stubGlobal('localStorage', storage);
    await clearAllLocalData({ readerOnly: true });
    expect(storage.getItem('dawa.deviceId')).toBe('dev-1');
    expect(storage.getItem('dawa.backup.keyset.v1')).toBe('k');
  });

  it('the standalone app still clears its own browser flags (unchanged)', async () => {
    const storage = fakeStorage({ 'dawa.reading.noticeSeen.v1': '1', other: 'x' });
    vi.stubGlobal('localStorage', storage);
    await clearAllLocalData();
    expect(storage.getItem('dawa.reading.noticeSeen.v1')).toBeNull();
    expect(storage.getItem('other')).toBe('x');
  });
});
