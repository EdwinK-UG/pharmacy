# ADR-001: Tauri 2 Content Security Policy & Offline PWA Precaching

- **Status:** Accepted
- **Date:** 2026-11-27
- **Milestone:** M01
- **PLAN references:** §3.2, §3.3, §13, §14.2

## Context

The application ships from a single React/TypeScript codebase in two shells:

1. An installable offline-first **PWA** (Chrome/Edge on Windows and Android).
2. A **Tauri 2** native desktop shell (Windows first).

Two M01 security and offline-readiness decisions need explicit documentation:

- Tauri 2 must enforce a strict Content Security Policy (CSP) rather than `null`, while allowing
  upcoming Phase 0/1 capabilities: WebAssembly (`@sqlite.org/sqlite-wasm`, `zxing-wasm`,
  `onnxruntime-web`), Web Workers (`blob:`), data/blob images (invoice/pack captures), and Tauri
  IPC (`ipc:`, `http://ipc.localhost`).
- The PWA must genuinely load and reload offline via a service worker without interrupting an
  in-progress sale when a new version is deployed (PLAN §13: "PWA service-worker updates take
  effect at the next idle moment, never mid-sale").

## Decision

1. **Tauri 2 CSP (`apps/desktop/src-tauri/tauri.conf.json`):**

   ```text
   default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' ipc: http://ipc.localhost; worker-src 'self' blob:
   ```

   This baseline will be refined in M02 if SQLite-WASM, `onnxruntime-web`, or local font/asset
   loading requires adjustments (recorded in the corresponding M02 ADR).

2. **PWA precaching & idle-only updates (`vite-plugin-pwa@2.0.0`, MIT licence):**
   - Use Workbox `generateSW` with `registerType: 'prompt'`, `skipWaiting: false`, and
     `clientsClaim: true`.
   - First-time installs claim the page immediately so the app is offline-ready on the first
     visit; subsequent updates wait until an idle moment (`isIdle === true`) and never reload
     mid-sale.
   - The UI "Offline-First Ready" badge is rendered only when `navigator.serviceWorker.controller`
     is active (in PWA mode) or when running inside the Tauri desktop shell (where assets are
     bundled locally).
   - **Tauri desktop shell:** Service worker registration is skipped when `'__TAURI_INTERNALS__' in window`
     is detected, because desktop assets are bundled locally and a service worker inside Tauri can
     serve stale assets after an installer update.

3. **Build-time brand/profile selection (`brand/<name>.json`):**
   - Source code contains no hardcoded pilot identity. `DAWA_BRAND` (default: `default` →
     `brand/default.json`; pilot: `titanium` → `brand/titanium.json`) feeds Vite, the PWA
     manifest, `index.html`, and Tauri `--config` overlays.
   - Temporary tenant identity lookup is isolated in a single module (`apps/web/src/tenant.ts`)
     so M11 only needs to swap that one source to the Ed25519-verified licence file (PLAN §14.2,
     HANDOFF §4 rule 10).

## Deviations from PLAN.md

None. This implements PLAN §3.2, §13, and §14.2.

## Alternatives Considered

- **Custom hand-written service worker:** Harder to keep precache asset hashes in sync with Vite
  chunk builds; Workbox via `vite-plugin-pwa` (MIT) is standard and zero-runtime-dependency.
- **`registerType: 'autoUpdate'` (`skipWaiting: true`):** Risks reloading the POS mid-sale when a
  device reconnects to the internet, violating PLAN §13.

## Consequences

### Positive

- Real offline reload verified in Playwright E2E on every PR.
- No mid-sale reloads on PWA updates.
- Strong default CSP in Tauri from M01 onward.
- Clean separation between source code and pilot branding/identity.

### Negative / Trade-offs

- Minor Vite build-time plugin dependency (`vite-plugin-pwa@2.0.0`, MIT).
- CSP may need targeted updates in M02 (e.g., if `onnxruntime-web` or Google Drive OAuth needs
  explicit `connect-src` allowances).

### Follow-up / Validation

- Verify CSP compatibility during M02 spikes (SQLite-WASM OPFS worker, Search worker, PaddleOCR
  ONNX) and M12 (Google Drive OAuth).
- Wire live `isSaleInProgress` cart state into `useServiceWorker(isIdle)` in M05.
