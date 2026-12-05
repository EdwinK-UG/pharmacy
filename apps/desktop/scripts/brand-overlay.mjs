/**
 * The Tauri config overlay for a branded build. Tauri MERGES an overlay into `tauri.conf.json`
 * (JSON merge patch), and a merge replaces arrays whole. `app.windows` is an array, so the overlay
 * must carry the COMPLETE window (size, minimum size, ...) with only the title changed; a window
 * that holds just `{ title }` would open at default sizes and lose its minimum size.
 */
/**
 * WebView2's default browser arguments, which the shell (wry) sets itself. Setting
 * `additionalBrowserArgs` REPLACES them, so any extra argument must be added after these.
 */
export const WEBVIEW2_DEFAULT_ARGS =
  '--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection';

/**
 * The desktop smoke test drives the built app over the DevTools protocol, which needs WebView2's
 * remote debugging port. The environment variable and the policy value do NOT work: the shell's own
 * arguments win. So the port is part of the WINDOW's browser arguments, in the smoke build only
 * (`DAWA_SMOKE_DEBUG_PORT`, set by the workflow for the throw-away-key build and nothing else). A
 * debug port lets any local process drive the till: it must never be in a shipped installer.
 */
export function smokeBrowserArgs(port, base = WEBVIEW2_DEFAULT_ARGS) {
  if (!/^[1-9][0-9]{3,4}$/.test(String(port)) || Number(port) > 65535) {
    throw new Error(`Bad smoke debug port: ${String(port)}`);
  }
  return `${base} --remote-debugging-port=${String(port)}`;
}

/**
 * The arguments the app window needs beyond WebView2's defaults (ADR-027 §2a): while the PC is the
 * local-network hub, the relay's rules run in this page, so a minimised or covered window must not
 * have its timers throttled or its page frozen. Tauri's `backgroundThrottling` is not supported on
 * Windows; these are WebView2's (Chromium's) own switches. Kept in tauri.conf.json.
 */
export const HUB_BROWSER_ARGS = [
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
];

export function buildBrandOverlay({
  brand,
  baseConfig,
  icons = [],
  signingBundle = null,
  smokeDebugPort = null,
  updater = null,
}) {
  const baseWindow = baseConfig.app?.windows?.[0];
  if (!baseWindow) throw new Error('tauri.conf.json has no app.windows[0]');
  return {
    productName: brand.appName,
    ...(updater ? { plugins: { updater } } : {}),
    app: {
      windows: [
        {
          ...baseWindow,
          title: brand.appName,
          // The smoke build adds its debug port AFTER the window's own arguments (the hub's too).
          ...(smokeDebugPort
            ? {
                additionalBrowserArgs: smokeBrowserArgs(
                  smokeDebugPort,
                  baseWindow.additionalBrowserArgs ?? WEBVIEW2_DEFAULT_ARGS,
                ),
              }
            : {}),
        },
      ],
    },
    bundle: {
      ...(icons.length > 0 ? { icon: icons } : {}),
      ...(signingBundle ?? {}),
    },
  };
}

/** The same merge Tauri performs (RFC 7396 JSON merge patch), for tests. */
export function mergePatch(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out =
    target !== null && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) Reflect.deleteProperty(out, k);
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}
