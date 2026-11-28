/**
 * The Tauri config overlay for a branded build. Tauri MERGES an overlay into `tauri.conf.json`
 * (JSON merge patch), and a merge replaces arrays whole. `app.windows` is an array, so the overlay
 * must carry the COMPLETE window (size, minimum size, ...) with only the title changed; a window
 * that holds just `{ title }` would open at default sizes and lose its minimum size.
 */
export function buildBrandOverlay({ brand, baseConfig, icons = [], signingBundle = null }) {
  const baseWindow = baseConfig.app?.windows?.[0];
  if (!baseWindow) throw new Error('tauri.conf.json has no app.windows[0]');
  return {
    productName: brand.appName,
    app: { windows: [{ ...baseWindow, title: brand.appName }] },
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
