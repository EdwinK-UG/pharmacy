# ADR-015: Final review fixes B (desktop shell, integration and owner features)

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** Final Phase 1 review, Fix PR B (PR #5 review comment)

## Decisions

1. **Product name.** User-facing names are **DawaTill** (`brand/default.json` appName and shortName, the
   generic installer `productName`, the window title, the PWA manifest default, RUNBOOK and
   LICENSING). The `@dawa/*` scope and `.dawabak` stay. A branded pack (the pilot brand) keeps its own name (docs/pilot/BRAND_OVERRIDE.md).
2. **The built installer is launched in CI.** `desktop-windows.yml` installs the NSIS installer
   silently on `windows-latest`, starts the app with WebView2 remote debugging
   and drives it with Playwright over CDP
   (`e2e-desktop/smoke.spec.ts`): first run, activation with a test licence, owner, product and stock,
   a sale printed RAW to a test printer, an Excel export, a capture-kit export, a backup file, a
   restore on a wiped install, and observations of `window.print()` and the Google opener scope. It
   runs on a push to `dev/phase-1`, a manual run, or a pull request labelled `run-windows` (to save Actions minutes, product-owner approved 2026-11-28; a plain pull request builds the default installer only and `perf.yml` has no pull-request trigger), and only for the ephemeral-key build of the default brand (the run keeps the secret half of
   its throw-away key to sign the test licence; a real-key build is never smoke-tested). The same spec
   runs in Chromium against the production web build (`DAWA_SMOKE_URL`) as a dry run anywhere.
   **How the debug port is opened.** The environment variable and the registry policy for extra
   WebView2 arguments do not apply, because the window's own `additionalBrowserArgs` replace them
   (run 3 showed a browser command line with no debug port). So the port is part of the window
   config, in the **smoke build only**: `DAWA_SMOKE_DEBUG_PORT` makes `brand-overlay.mjs` add
   `additionalBrowserArgs` (the WebView2 defaults, kept, plus `--remote-debugging-port=<n>`) to the
   generated config overlay. The workflow sets it only for the ephemeral-key default-brand build; the
   tracked `tauri.conf.json` never contains it, the build prints "SMOKE BUILD, do not ship", and a
   build with real licence keys or a branded pack cannot be given a port (the overlay refuses a bad
   port, and the workflow expression is false there). A remote debugging port lets anything on the
   machine drive the app, which is why it never goes into an installer a pharmacy receives. The
   default brand ignores the `LICENCE_PUBLIC_KEYS` variable (so the smoke test still runs once the
   pilot key is set; the pilot installer is the `pilot` brand), and the smoke installer is uploaded
   as `dawa-pos-windows-installer-default-SMOKE-DO-NOT-SHIP`.
3. **Files are saved by the shell, not by a `blob:` link.** `save_download` (Tauri) writes the bytes
   (raw request body, so a large backup is not inflated into JSON) to `Downloads\DawaTill\` under a
   sanitised, never-overwriting name, via a `.part` file and a rename, and returns the path; the
   screen shows it. The browser download is the fallback. `DAWA_DOWNLOAD_DIR` (absolute) overrides the
   folder for the smoke test.
4. **Raw printing** (`print_raw`, `print_list_printers`): `OpenPrinterW` / `StartDocPrinterW("RAW")` /
   `WritePrinter`, on a worker thread, in a module with no Tauri types (`printing.rs`) so its checks
   are plain unit tests and the Windows code type-checks against the Windows target. Printer names are
   a per-device setting (never in the ledger). The print dialog stays the fallback per job, with a
   visible note. **TSPL** labels (`packages/print/src/tspl.ts`) reuse `paginateLabel`, so the same lines
   print and nothing is clipped; direction, gap/black-mark and density are options to confirm on the
   printer (RUNBOOK §7.4).
5. **Native DB and keyring commands are `#[tauri::command(async)]`**, so a slow statement or a
   `synchronous = FULL` commit no longer freezes the window.
6. **Cold start.** The POS catalogue and the search index are an app-level service
   (`pos/catalogue.ts`) started above the sign-in (`BackgroundServices`), kept across desk switches.
   After a sale `applySold` updates stock on screen synchronously and `refreshProducts` re-reads only the
   products sold, in the background. Perf spec: "receipt to ready for the next scan".
7. **Background services start before the first sign-in:** the alerts engine and the Drive backup
   scheduler sit between `LicenceGate` and `AuthProvider` and run as the system principal.
8. **Alerts follow permissions.** E-mail is queued and sent only to users who are active and whose
   role has `alerts.use`; pending rows of anyone who stops qualifying are cancelled. The value at cost
   needs `costs.view`: the stored alert text no longer carries it, `shapeAlertForViewer` adds it for
   permitted viewers, and `renderAlertEmail` takes `showCosts` (default off). A ledger with no users
   yet (first-run) restricts nobody, as in the command bus.
9. **"As at" reports** (stock valuation, expiry at risk, receivables ageing) refuse a date before
   today: the tables hold today's balances only. Today and later (a projection) are allowed.
10. **Restore version safety.** `SnapshotMeta` records `schemaVersion` and `opTypes`. A restore is
    refused ("Update the app first") when the backup is from a newer schema or holds an op type this
    app does not know (checked from the manifest and from the ops table itself, so an older backup
    with no manifest fields is covered), before anything is changed; op segments are checked the same
    way. After segments are applied the projections are rebuilt in (hlc, id) order before the restore
    is recorded.
11. **Ingested ops keep the verified bytes** (`JSON.stringify(op.payload)`), not the re-validated
    copy, so a field a newer device added cannot cause a false `hash_mismatch`.
12. **Drive:** the RUNBOOK says to publish the OAuth app **In production** (Testing expires refresh
    tokens in 7 days); the sign-in page opens through `tauri-plugin-opener`, scoped to
    `https://accounts.google.com/*`, with a "Copy link" button.
13. **Speed check** report rows are labelled "on your current data" with the ledger size shown.
14. **Licence seats:** the pilot licence is issued with `--seats 3`; RUNBOOK §12 explains
    `remove-device`. The issuer CLI accepts the secret key only from a file or the environment.
15. **Smaller:** `check:dist` is an allowlist of URL hosts; the branded window overlay carries the
    full window object; the signing certificate is imported just before the installer build; the
    desktop version is checked to agree in four files; the perf workflow also watches
    `licensing`, `rules`, `print` and `backup`.

## Not changed

No ledger projection or op schema changed, so there is no new migration.
