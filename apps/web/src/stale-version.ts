/**
 * Recovery when a screen's code cannot load because the till is still running an older version.
 *
 * The web app keeps its start-up code in the service worker's cache, so a till keeps running the
 * version it last loaded until it switches to a newer one. Code that loads only when a screen asks
 * for it (the photo reader, for example) is fetched on first use. After a new version is deployed,
 * the older version's files for that code may no longer be on the site, and the browser reports
 * "Failed to fetch dynamically imported module". Before this, the till stayed stuck until someone
 * cleared the site's data.
 *
 * Now the first such failure moves the till onto the version that is on the site: it asks the
 * service worker for the new version, lets it take over, and reloads the page. It never reloads in
 * the middle of a sale or with unsaved work (a cart, an open invoice draft): it shows a short notice
 * instead, and the person reloads when they are ready. It reloads by itself at most once in
 * RELOAD_GUARD_MS, so a failure that a reload does not cure cannot loop. Offline, it does nothing
 * but show the notice: the till keeps working on the version it has.
 * A file that cannot be fetched at all (the connection dropped, or something on the computer blocks
 * it) is not a newer version: the screen shows its own message and the notice, with no reload.
 */

/** Messages browsers give when a module (or its CSS) could not be loaded. */
const STALE_MODULE_MESSAGES = [
  /Failed to fetch dynamically imported module/i, // Chrome, Edge
  /error loading dynamically imported module/i, // Firefox
  /Importing a module script failed/i, // Safari
  /Unable to preload CSS/i, // Vite, a chunk's CSS
];

/** No second automatic reload within this time: the first one did not cure it. */
export const RELOAD_GUARD_MS = 5 * 60 * 1000;
const RELOAD_GUARD_KEY = 'dawa.staleVersionReloadAt';
/** Longest wait for the service worker to install or take over before reloading anyway. */
const SW_WAIT_MS = 15_000;

/** True when `err` says a piece of the app's code could not be loaded. */
export function isStaleModuleError(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '');
  return STALE_MODULE_MESSAGES.some((re) => re.test(message));
}

/** The address of the file that failed, when the message names one on this site. */
export function failedModuleUrl(err: unknown, origin: string): string | null {
  const message = err instanceof Error ? err.message : String(err ?? '');
  const match = /https?:\/\/[^\s'"]+?\.(?:m?js|css)\b/.exec(message);
  if (!match) return null;
  try {
    const url = new URL(match[0]);
    return url.origin === origin ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * What happened: `reloading` (the page is moving to the new version), or why it did not reload,
 * which the notice shows: `unsaved-work`, `offline`, `already-tried`, or `unreachable` (the file
 * could not be fetched at all: a broken connection or a blocked file, not a newer version, so a
 * reload would only sign the person out).
 */
export type StaleVersionState =
  | 'reloading'
  | 'unsaved-work'
  | 'offline'
  | 'already-tried'
  | 'unreachable';

// --- Unsaved work -------------------------------------------------------------------------------

const unsavedWork = new Set<string>();

/** A screen says it holds work a reload would lose (`on`), or no longer does. */
export function markUnsavedWork(key: string, on: boolean): void {
  if (on) unsavedWork.add(key);
  else unsavedWork.delete(key);
}

export function hasUnsavedWork(): boolean {
  return unsavedWork.size > 0;
}

// --- The notice ---------------------------------------------------------------------------------

let current: StaleVersionState | null = null;
const listeners = new Set<(state: StaleVersionState | null) => void>();

function setState(state: StaleVersionState | null): void {
  current = state;
  for (const l of listeners) l(state);
}

export function staleVersionState(): StaleVersionState | null {
  return current;
}

export function subscribeStaleVersion(listener: (state: StaleVersionState | null) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// --- Moving onto the new version ----------------------------------------------------------------

/** What the recovery needs from the browser; the tests pass their own. */
export interface StaleVersionEnv {
  now: () => number;
  online: () => boolean;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  serviceWorker: ServiceWorkerContainer | null;
  caches: CacheStorage | null;
  fetch: typeof fetch;
  reload: () => void;
}

function browserEnv(): StaleVersionEnv {
  let storage: StaleVersionEnv['storage'] = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  const isTauri = '__TAURI_INTERNALS__' in window;
  return {
    now: () => Date.now(),
    online: () => navigator.onLine,
    storage,
    // The desktop app has no service worker (ADR-001): its files ship with it.
    serviceWorker: !isTauri && 'serviceWorker' in navigator ? navigator.serviceWorker : null,
    caches: typeof caches === 'undefined' ? null : caches,
    fetch: (input, init) => fetch(input, init),
    reload: () => {
      window.location.reload();
    },
  };
}

function timeout(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves when `worker` has installed (it is then waiting), or false if it fails or takes too long. */
function installed(worker: ServiceWorker): Promise<boolean> {
  return new Promise((resolve) => {
    if (worker.state === 'installed' || worker.state === 'activated') {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => resolve(false), SW_WAIT_MS);
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed' || worker.state === 'activated') {
        clearTimeout(timer);
        resolve(true);
      } else if (worker.state === 'redundant') {
        clearTimeout(timer);
        resolve(false);
      }
    });
  });
}

/**
 * Lets a newer service worker take over: asks the site for one, waits for it to install, tells it
 * to activate (the generated worker listens for SKIP_WAITING) and waits until it controls the page.
 */
async function activateNewServiceWorker(sw: ServiceWorkerContainer): Promise<void> {
  const registration = await sw.getRegistration();
  if (!registration) return;
  await Promise.race([registration.update().catch(() => undefined), timeout(SW_WAIT_MS)]);
  let waiting = registration.waiting;
  const installing = registration.installing;
  if (!waiting && installing && (await installed(installing))) waiting = registration.waiting;
  if (!waiting) return;
  const takenOver = new Promise<void>((resolve) => {
    sw.addEventListener('controllerchange', () => resolve(), { once: true });
  });
  waiting.postMessage({ type: 'SKIP_WAITING' });
  await Promise.race([takenOver, timeout(SW_WAIT_MS)]);
}

/**
 * Drops every copy of the failed file the app or the browser kept, then asks the site for it
 * again. Returns false when the file could not be fetched at all (a network error: the connection
 * dropped, or something on this computer blocks the file). Any answer from the site counts as
 * reachable: a 404 means the till's version is older than the site's.
 */
async function refetchFailedFile(failedUrl: string, env: StaleVersionEnv): Promise<boolean> {
  if (env.caches) {
    try {
      for (const name of await env.caches.keys()) {
        await (await env.caches.open(name)).delete(failedUrl);
      }
    } catch {
      // Cache Storage refused: the fetch below still replaces the browser's own copy.
    }
  }
  try {
    await env.fetch(failedUrl, { cache: 'reload' });
    return true;
  } catch {
    return false;
  }
}

/** Moves the page onto the version on the site (a waiting service worker takes over) and reloads. */
export async function reloadOntoNewVersion(env: StaleVersionEnv = browserEnv()): Promise<void> {
  try {
    env.storage?.setItem(RELOAD_GUARD_KEY, String(env.now()));
  } catch {
    // Private mode without storage: the reload still happens, the guard is just not kept.
  }
  if (env.serviceWorker) {
    try {
      await activateNewServiceWorker(env.serviceWorker);
    } catch {
      // Reload anyway: the page then loads whatever version controls it.
    }
  }
  setState('reloading');
  env.reload();
}

/**
 * The app could not load a piece of its code. Moves onto the new version when that is safe now;
 * otherwise shows why on the notice. Returns what it did. Errors that are not about loading code
 * are left alone (null).
 */
export async function recoverFromStaleVersion(
  err: unknown,
  env: StaleVersionEnv = browserEnv(),
  origin: string = typeof location === 'undefined' ? '' : location.origin,
): Promise<StaleVersionState | null> {
  if (!isStaleModuleError(err)) return null;
  if (current === 'reloading') return current;
  let state: StaleVersionState;
  if (!env.online()) state = 'offline';
  else if (hasUnsavedWork()) state = 'unsaved-work';
  else {
    let last = Number.NaN;
    try {
      last = Number(env.storage?.getItem(RELOAD_GUARD_KEY));
    } catch {
      last = Number.NaN;
    }
    const recently = Number.isFinite(last) && env.now() - last < RELOAD_GUARD_MS;
    state = recently ? 'already-tried' : 'reloading';
  }
  const failedUrl = failedModuleUrl(err, origin);
  if (state === 'reloading' && failedUrl && !(await refetchFailedFile(failedUrl, env))) {
    state = 'unreachable';
  }
  if (state === 'reloading') {
    await reloadOntoNewVersion(env);
  } else {
    setState(state);
  }
  return state;
}

/**
 * Listens for Vite's report that a lazily loaded piece of code failed (every `import()` in the
 * built app goes through it). The error still reaches the code that asked for the import, so that
 * screen shows its own message; this only starts the recovery.
 */
export function installStaleVersionRecovery(): void {
  window.addEventListener('vite:preloadError', (event) => {
    void recoverFromStaleVersion((event as Event & { payload?: unknown }).payload);
  });
}

/** For the tests: forget the notice and the unsaved-work marks. */
export function resetStaleVersionForTests(): void {
  unsavedWork.clear();
  setState(null);
}
