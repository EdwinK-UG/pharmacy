import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RELOAD_GUARD_MS,
  failedModuleUrl,
  isStaleModuleError,
  markUnsavedWork,
  recoverFromStaleVersion,
  resetStaleVersionForTests,
  staleVersionState,
  type StaleVersionEnv,
} from './stale-version.js';

const ORIGIN = 'https://staging.dawatill.app';
const CHUNK = `${ORIGIN}/assets/ocr-extractor-BfxVUnj0.js`;
const stale = new TypeError(`Failed to fetch dynamically imported module: ${CHUNK}`);

/** A small stand-in for a service worker that installs, waits, and takes over on SKIP_WAITING. */
function fakeServiceWorker(opts: { newVersion: boolean }) {
  const controllerListeners: (() => void)[] = [];
  const messages: unknown[] = [];
  const waiting = opts.newVersion
    ? {
        state: 'installed',
        postMessage: (m: unknown) => {
          messages.push(m);
          for (const l of controllerListeners.splice(0)) l();
        },
      }
    : null;
  const registration = {
    waiting: null as typeof waiting,
    installing: null,
    update: vi.fn(() => {
      registration.waiting = waiting;
      return Promise.resolve();
    }),
  };
  const container = {
    getRegistration: () => Promise.resolve(registration),
    addEventListener: (type: string, l: () => void) => {
      if (type === 'controllerchange') controllerListeners.push(l);
    },
  };
  return { container: container as unknown as ServiceWorkerContainer, registration, messages };
}

function env(overrides: Partial<StaleVersionEnv> = {}) {
  const store = new Map<string, string>();
  const deleted: string[] = [];
  const cacheStorage = {
    keys: () => Promise.resolve(['dawa-ocr-pack-v1']),
    open: () =>
      Promise.resolve({
        delete: (url: string) => {
          deleted.push(url);
          return Promise.resolve(true);
        },
      }),
  } as unknown as CacheStorage;
  const e: StaleVersionEnv = {
    now: () => 1_000_000,
    online: () => true,
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        store.set(k, v);
      },
    },
    serviceWorker: null,
    caches: cacheStorage,
    fetch: vi.fn(() => Promise.resolve(new Response(''))) as unknown as typeof fetch,
    reload: vi.fn(),
    ...overrides,
  };
  return { env: e, store, deleted };
}

afterEach(() => {
  resetStaleVersionForTests();
});

describe('recognising a part of the app that could not load', () => {
  it('knows the messages of Chrome, Firefox, Safari and Vite', () => {
    expect(isStaleModuleError(stale)).toBe(true);
    expect(
      isStaleModuleError(new TypeError('error loading dynamically imported module: x.js')),
    ).toBe(true);
    expect(isStaleModuleError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isStaleModuleError(new Error('Unable to preload CSS for /assets/a.css'))).toBe(true);
    expect(isStaleModuleError(new Error('Select or add a supplier before posting the GRN.'))).toBe(
      false,
    );
    expect(isStaleModuleError(null)).toBe(false);
  });

  it('takes the failed file from the message, only on this site', () => {
    expect(failedModuleUrl(stale, ORIGIN)).toBe(CHUNK);
    expect(
      failedModuleUrl(
        new TypeError('Failed to fetch dynamically imported module: https://evil.example/x.js'),
        ORIGIN,
      ),
    ).toBeNull();
    expect(failedModuleUrl(new TypeError('Importing a module script failed.'), ORIGIN)).toBeNull();
  });
});

describe('moving onto the new version', () => {
  it('activates the waiting version, drops the bad copy and reloads once', async () => {
    const sw = fakeServiceWorker({ newVersion: true });
    const { env: e, deleted } = env({ serviceWorker: sw.container });
    await expect(recoverFromStaleVersion(stale, e, ORIGIN)).resolves.toBe('reloading');
    expect(sw.registration.update).toHaveBeenCalledOnce();
    expect(sw.messages).toEqual([{ type: 'SKIP_WAITING' }]);
    expect(deleted).toEqual([CHUNK]);
    expect(e.fetch).toHaveBeenCalledWith(CHUNK, { cache: 'reload' });
    expect(e.reload).toHaveBeenCalledOnce();
    expect(staleVersionState()).toBe('reloading');
  });

  it('reloads even when no newer service worker is there (the desktop app has none)', async () => {
    const { env: e } = env({ serviceWorker: fakeServiceWorker({ newVersion: false }).container });
    await expect(recoverFromStaleVersion(stale, e, ORIGIN)).resolves.toBe('reloading');
    expect(e.reload).toHaveBeenCalledOnce();
  });

  it('never reloads with a sale or an invoice draft open: it shows the notice', async () => {
    const { env: e } = env();
    markUnsavedWork('till', true);
    await expect(recoverFromStaleVersion(stale, e, ORIGIN)).resolves.toBe('unsaved-work');
    expect(e.reload).not.toHaveBeenCalled();
    expect(staleVersionState()).toBe('unsaved-work');
    // Once the work is saved, the next failure moves the till on.
    markUnsavedWork('till', false);
    await expect(recoverFromStaleVersion(stale, e, ORIGIN)).resolves.toBe('reloading');
    expect(e.reload).toHaveBeenCalledOnce();
  });

  it('does not reload when the file cannot be fetched at all (connection or a blocked file)', async () => {
    const { env: e } = env({
      fetch: vi.fn(() =>
        Promise.reject(new TypeError('Failed to fetch')),
      ) as unknown as typeof fetch,
    });
    await expect(recoverFromStaleVersion(stale, e, ORIGIN)).resolves.toBe('unreachable');
    expect(e.reload).not.toHaveBeenCalled();
    expect(staleVersionState()).toBe('unreachable');
  });

  it('reloads when the site answers 404: the till is on an older version', async () => {
    const { env: e } = env({
      fetch: vi.fn(() =>
        Promise.resolve(new Response('', { status: 404 })),
      ) as unknown as typeof fetch,
    });
    await expect(recoverFromStaleVersion(stale, e, ORIGIN)).resolves.toBe('reloading');
    expect(e.reload).toHaveBeenCalledOnce();
  });

  it('does nothing but the notice while offline', async () => {
    const { env: e } = env({ online: () => false });
    await expect(recoverFromStaleVersion(stale, e, ORIGIN)).resolves.toBe('offline');
    expect(e.reload).not.toHaveBeenCalled();
  });

  it('reloads by itself at most once in a while, so it cannot loop', async () => {
    let now = 1_000_000;
    const first = env({ now: () => now });
    await recoverFromStaleVersion(stale, first.env, ORIGIN);
    expect(first.env.reload).toHaveBeenCalledOnce();

    // The page reloaded (same tab, same session storage) and the same failure came back.
    resetStaleVersionForTests();
    now += 30_000;
    const second = env({ now: () => now, storage: first.env.storage });
    await expect(recoverFromStaleVersion(stale, second.env, ORIGIN)).resolves.toBe('already-tried');
    expect(second.env.reload).not.toHaveBeenCalled();

    // Long after, a new failure may reload again.
    resetStaleVersionForTests();
    now += RELOAD_GUARD_MS;
    await expect(recoverFromStaleVersion(stale, second.env, ORIGIN)).resolves.toBe('reloading');
  });

  it('leaves other errors alone', async () => {
    const { env: e } = env();
    await expect(recoverFromStaleVersion(new Error('disk full'), e, ORIGIN)).resolves.toBeNull();
    expect(e.reload).not.toHaveBeenCalled();
    expect(staleVersionState()).toBeNull();
  });
});
