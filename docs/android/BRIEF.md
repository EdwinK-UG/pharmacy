# DawaTill for Android: architecture, feature inventory and sync brief

Written for a coding agent that knows nothing about this project. Product owner: **Edwin**.
Repository: `EdwinK-UG/pharmacy` (public). Base branch for all work: `dev/phase-1`.
Facts below were read from the repository on 2026-12-23. Treat them as a starting point and
re-check each one in the code before you rely on it; where the code differs, the code wins and you
say so in your PR.

This file is meant to be committed as `docs/android/BRIEF.md`. It is written to be safe in a public
repository: it holds no keys, no real pharmacy, patient or supplier names and no invoice numbers.
Keep it that way.

---

## 1. What DawaTill is

DawaTill is an offline-first point of sale and stock system for community pharmacies and drug shops
in Uganda. It runs today in two shells around **one** React web app (`apps/web`):

| Shell | How it runs | Data |
|---|---|---|
| Windows app | Tauri 2 shell (`apps/desktop/src-tauri`, Rust) around `apps/web` | SQLite file through Rust (`db.rs`, rusqlite) |
| Chrome app | The same web app as a PWA (`app.dawatill.app`, staging `staging.dawatill.app`) | SQLite in the browser (OPFS) |

The core rules live in packages, not in screens: `packages/core` (ledger, command bus, permissions,
FEFO, pricing), `packages/db` (schema), `packages/sync` (sync engine and cloud transport),
`packages/licensing`, `packages/backup`, `packages/print`, `packages/ingest`, `packages/search`,
`packages/rules`, `packages/cloud-reading`, `packages/reader-kit`, `packages/multilayout`,
`packages/notify`, `packages/ui`. The Cloudflare Worker for cloud reading, phone link and cloud sync
is `apps/cloud-reader`.

Read before writing code: `docs/PLAN.md` (§3 architecture, §3.4 sync, §13 security, §16 engineering
rules), `docs/HANDOFF.md` §4 (non-negotiables) and §5 (definition of done), `docs/REVIEW_GUIDE.md`
§2 (standing decisions), and the ADRs in `docs/adr/` named in each section below.

### Live state (check again before you start)

- The live branch (`claude/nice-rubin-dz8yqk`, the repository's default branch) is at version
  **0.5.6** (merged 2026-12-22, PR #313). `dev/phase-1` is ahead of it.
- **Cloud sync is switched off on the live Worker** (`SYNC_ENABLED = "false"` for production in
  `apps/cloud-reader/wrangler.toml`; staging has it on). Switching it on is Edwin's decision and is
  outside your work.
- Voice Sale is live on the Sell screen for Chrome and Windows (0.5.1 to 0.5.6). Its matching is
  still being changed (draft PR #316 at the time of writing).

## 2. The Android test build that already exists (draft PR #307)

Branch `claude/android-phone-app`, draft PR #307 into `dev/phase-1`. All its CI checks passed,
including **Build the Android test APK**. It is three commits on top of an older `dev/phase-1`
(before Voice Sale was merged); merging today's `dev/phase-1` into it gives **one conflict, in
`apps/web/src/pos/RetailPos.tsx`**.

What it does:

- **Same shell, built for Android.** Tauri 2 mobile: `.github/workflows/android-apk.yml` runs
  `tauri android init --ci`, patches the manifest (`apps/desktop/scripts/android-manifest.mjs`:
  camera permission, camera optional, no Android cloud backup of the app data), then
  `tauri android build --debug --apk true --aab false --target aarch64 armv7`. Output: run artifact
  **DawaTill-android-test-apk** (a zip with one `.apk`, about 169 MB). The debug keystore is cached
  so a newer test APK installs over an older one. `src-tauri/gen` is git-ignored.
- **TEST build only:** `DAWA_ENV=staging`, built-in test licence, "TEST, NOT FOR SALE" stamps
  (ADR-016). Debug-signed. Not a Play Store build. No release key.
- **Rust:** updater and single-instance plugins are desktop-only; `update_mobile.rs` answers
  "not set up" on mobile; `smtp.rs` has a mobile stand-in (no credential store, so a mail password
  cannot be saved); the wipe dialog's `parent` is desktop-only.
- **Page:** `apps/web/src/android-shell.ts` (`isAndroidShell()`) hides the local-network hub host,
  the in-app updater and direct (spooler) printing, and was written to hide Voice Sale. Receipts,
  labels and the scan book open on screen (`apps/web/src/print/on-screen.ts`). Sell uses its phone
  scan controls. Print buttons on the recovery-key sheet and wholesale documents are hidden.
- **Not done in #307:** Android secure store (device keys fall back to the app's private storage,
  `SECRET_STORE_UNAVAILABLE`), mail password, printing from the phone, Android in-app updates.
- **Never tested on a phone:** camera scanning inside the app, saving files to Downloads, Google
  Drive backup sign-in.

**Likely blocker to check first:** the shell's content security policy in
`apps/desktop/src-tauri/tauri.conf.json` allows only the production Worker
(`reader.dawatill.app`). A TEST build talks to the staging Worker (`reader-staging.dawatill.app`,
see `apps/web/src/phone-link/relay-url.ts`). If that is blocked, sync, test-licence joining and cloud
reading cannot work in the TEST APK. Fix it for TEST builds only, without widening the production
policy.

**Recommended route:** keep this approach (one web app, Tauri 2 Android shell). It gives parity by
default because every screen, rule and test is shared. Write Kotlin or Rust only where Android needs
a native part: secure key storage, printing, file saving, camera and microphone permissions,
updates, sharing. Do not start a separate native rewrite.

## 3. Roles and permissions (unchanged on Android)

`packages/core/src/permissions.ts`. Roles: Owner, Pharmacist-in-charge, Dispenser / technician,
Cashier, Stock clerk, Sales rep (wholesale), Credit controller. A role either allows a permission or
may request it with an approver's PIN (discounts, voids, refunds, negative stock, credit limits).
Owner and pharmacist have a password as well as a PIN. Only an owner or pharmacist may change a
medicine class that is already set (`mayChangeSetClass`). Checks run in the command bus, not only in
screens; the Android app must not bypass them. Owner-only sensitive screens ask again through
`OwnerConfirm` (`apps/web/src/auth/OwnerConfirm.tsx`).

## 4. Feature inventory and Android status

Status key: **Works (claimed)** = the PR #307 report says it works in the test APK, not yet confirmed
on a real phone. **Off on Android** = hidden in #307. **Partly** = some of it works. **Not checked**
= nobody has tried it on Android yet. Phase 0 of your plan is to confirm every row and keep this
table up to date in `docs/android/PARITY.md`.

Navigation (`apps/web/src/App.tsx`): main menu **Sell, Receive, Products, Patients, Wholesale,
Dashboard, Reports**; **More** menu **Users, Backups, Devices & sync, Licence, Guided sale
(experimental), Audit**. Phones use the bottom bar; wide screens the sidebar.

| Area | Feature (where in code) | Android status |
|---|---|---|
| Start-up | First-run setup, licence gate, activation request code `DAWA-REQ-…`, licence install `DAWA-LIC-…`, agreement (`auth/FirstRunSetup.tsx`, `licence/ActivationScreen.tsx`, `licence/LicenceGate.tsx`) | Partly (TEST licence installs itself; real activation not checked) |
| Sign-in | PIN sign-in, password for owner/pharmacist, inactivity lock, short-PIN warning, per-device PINs (`auth/LoginScreen.tsx`, `auth/device-pins.ts`, `auth/inactivity.ts`) | Works (claimed) |
| Duty | Pharmacist on duty, duty reminder (`auth/DutyControl.tsx`) | Not checked |
| Sell | Search (worker, 20k products), add to cart, units with strip default, line discounts with approval, no-stock sale with approval, patient bar, "not in your products" (`pos/RetailPos.tsx`, `pos/*`) | Works (claimed) |
| Sell | Barcode: camera scanning (`pos/zxing-scanner.ts`, `pos/SellScanControl.tsx`) and keyboard-type scanners (`pos/hid-scanner.ts`) | Camera not tested; Bluetooth scanner not checked |
| Sell | Tender: cash and mobile money, change, receipt number (`pos/TenderDialog.tsx`) | Works (claimed) |
| Sell | Cash shifts: open, close, drawer note (`pos/shift-drawer-note.ts`) | Not checked |
| Sell | Receipt print, reprint, print status bar, printer setup and model presets (`pos/PrintStatusBar.tsx`, `print/*`, `packages/print`) | Receipt on screen only; printing off |
| Sell | Void and refund with approval | Not checked |
| Sell | **Voice Sale** (`pos/VoiceOrder.tsx`, `pos/voice-*.ts`, `apps/voice`) | Off on Android (#307 predates it) |
| Sell | Guided sale, experimental, hidden behind `?experiments=guided-sale` and an owner switch (`guided-sale/*`) | Not checked |
| Receive | Goods received note, scan to tick, batch merge, no-expiry handling (`receiving/*`) | Not checked |
| Receive | Invoice photo: offline reading (PaddleOCR ONNX, ADR-004; multi-layout `packages/multilayout`), cloud reading Gemini or DeepSeek and **Max** where the server allows it (ADR-022, 039, 040), PDF and spreadsheet supplier files (`receiving/pdf-extractor.ts`, `receiving/table.worker.ts`) | Not checked |
| Receive | Phone link: a phone as the PC's camera and scanner (ADR-023, `phone-link/*`) | Not checked |
| Products | List, Quick Add, edit, barcodes, NDA dictionary suggestions, registration classes, remove/discontinue/reactivate, stock adjust, stock review, pack photo (`products/*`, `components/QuickAddProductModal.tsx`, `packscan/*`, `reference/*`) | Partly (stock lookup claimed) |
| Stock | Opening count, phone count export and import (ADR-019, `stock/*`, `phone-count/*`), write-off, batch release | Not checked |
| Expiry | Expiry banner on every screen and expiry review (`expiry/*`) | Not checked |
| Labels | Dispensing labels (300 dpi on label printers, TSPL), barcode stickers (`packages/print/src/label.ts`, `tspl.ts`, `barcode.ts`) | On screen only |
| Patients | Find and add, details, consents, contact (call, SMS, WhatsApp links), erasure, owed-erasure banner, prescription photo reading (**stays off until patients re-consent**) (`patients/*`, ADR-024) | Not checked |
| Wholesale | Invoice builder, customers, price lists, receivables and payments, returns (ADR-031), recent invoices, delivery and credit notes, settings (`wholesale/*`, ADR-006) | Document printing hidden; rest not checked |
| Dashboard | Charts and pins (`dashboard/*`) | Not checked |
| Reports | Day close, sales, stock valuation, expiry risk, movers, receivables, supplier prices, expiry losses, negative stock; date ranges; export to file (`reports/*`, ADR-012) | Not checked; file saving untested |
| Alerts | Notification centre, rules, preferences, mail outbox through the shell's mail sender (`alerts/*`, ADR-007) | Partly (no mail password on Android) |
| Users | People, roles, PINs, passwords, role permissions, reading settings, setup template (`auth/UsersView.tsx`, `setup/*`, `reading/ReadingSettings.tsx`) | Not checked |
| Audit | Audit trail (`auth/AuditView.tsx`) | Not checked |
| Backups | Encrypted backups to Google Drive and to a file, schedule, restore wizard, recovery key sheet, speed check, move in from another system, start over (`backup/*`, `move-in/*`, `start-over/*`, ADR-011, 028, 029) | Drive sign-in untested; recovery sheet print hidden |
| Devices & sync | Device list, **Add a phone or another computer** (join code), remove device, conflicts ("Needs attention"), sync key change, cloud wipe banner, removal requests, sync status dot, local-network hub host and join (ADR-025, 026, 027, `sync/*`) | Hub host off; joining a PC's hub claimed possible; cloud join not checked |
| Licence | Licence panel, status pill, data export, updates panel (`licence/*`, `updates/*`, ADR-010, 021) | Updates off |
| Look | Appearance menu, brand packs (`brand/*.json`, colours at runtime) | Not checked |
| Test builds | Sample data panel, test stamps (ADR-016) | Works (claimed) |

Not part of the Android app: the standalone Invoice Reader site for other systems (`apps/invoice-reader`,
ADR-036), the marketing site (`apps/site`) and the demo build.

## 5. Edwin's product decisions (carry over unchanged)

- The default sale unit is the **strip**, with a strip size set per product. Quick add fills
  **10**. Scanning a barcode adds the **whole pack**. (ADR-032.)
- The word is **"strip"**, never "blister", everywhere a person reads it.
- Only an **owner or pharmacist** changes a medicine class that is already set.
- A medicine with **no class is sold as OTC**.
- Compliance rules are owner settings, **off by default**; the only built-in blocks are expired,
  recalled and quarantined stock. FEFO picks the batch. Money is integer UGX; quantities are integer
  base units. (`docs/HANDOFF.md` §4.)
- Prescription photo reading stays **off** until patients re-consent.
- Guided sale stays **hidden** (experimental, not clinically signed off).
- Voice Sale (Edwin, 2026-12-19): pre-select the most likely compatible medicine, even for
  sound-alikes and close scores, with an amber advisory and a list of alternatives; strength, form
  and prescription checks stay. If the shared code behaves differently, do not change it for
  Android only: list the difference in your PR for Edwin.

## 6. How a phone joins one specific pharmacy and stays in sync

Everything below already exists for the Chrome app on a phone (ADR-025 §6, ADR-026). The Android
app must reuse it, not invent a second way.

**Today's flow:**
1. On a device that already belongs to the pharmacy, the owner opens **More > Devices & sync >
   Add a phone or another computer**. This needs `settings.manage`, is checked in the command bus and
   recorded in the audit trail. It shows a QR code for
   `https://app.dawatill.app/?join#l=<licence>&f=<device>&n=<trading name>&k=<sync key>&p=<pairing token>`
   (TEST builds use the staging origin). Everything secret is in the `#` fragment.
2. The pairing token is single use and short lived (10 minutes until claimed), bound to the first
   device that claims it, and only a proof made with it travels. The PC warns if a second device
   tried the same code.
3. The new device keeps the sync key in its own storage, removes it from the address and history at
   once (`consumeJoinLink`), and only joins if it is fresh (`vetPendingJoin`).
4. The new device sends an activation request; the vendor adds its key to the licence as a **seat**
   (ADR-010). **Get my licence** fetches the new licence revision from the cloud with a pairing
   proof. TEST builds join the test licence automatically (`sync/test-join.ts`).
5. **Getting <pharmacy>'s data** shows the first sync. Then users sign in. PINs are kept per device,
   so a person with no PIN on the new device sets one there, confirmed with the password of the owner
   or another person allowed to help (`auth/LoginScreen.tsx`, "Set one now").
6. Sync: pull then push, every 20 s while visible and online, on change, and when the relay says
   something arrived. Ops are end-to-end encrypted with the pharmacy's sync key; the server never
   sees the key or the data. A device with no internet can sync through the Windows app on the same
   Wi-Fi (local-network hub, ADR-027, joined by QR).

**What the Android app must add:**
- A **Scan join code** button on the first screen (before any setup) and on Devices & sync, using the
  in-app camera, that hands the scanned address to the same join code path. The join address points
  at `app.dawatill.app`, which is not the Android app's own address, so the app must accept that
  host (and the staging host in TEST builds) and nothing else. Android App Links for the same address
  can come later; they need the release signing key's fingerprint (Edwin's decision).
- **Keys in the Android Keystore** (see §7) before a phone may join a real pharmacy.
- Sync while the app is in the foreground, a clear status when the phone is offline, and a catch-up
  when the app comes back. Background sync (WorkManager) only after an ADR.
- Phones are often low on memory and storage: measure the first full sync and the projection replay
  on a 2 to 3 GB RAM phone, and report the numbers.

**Limits you must respect:**
- Cloud sync is **off on the live Worker**. Build and test against the staging Worker and the local
  Worker used by the existing tests (`e2e-sync-worker`, `playwright.sync-worker.config.ts`). Never
  change the production Worker's settings.
- Every phone is one more seat on the licence. How phone seats are sold and priced is **Edwin's
  decision**; stop and ask.
- **Older tills must keep syncing.** Any change to an op's meaning bumps `OP_SCHEMA_VERSION`, and any
  change to the schema, the op set or the sync protocol needs an ADR and Edwin's yes first, with a
  plan for tills that have not updated.

## 7. Security requirements (stated neutrally; this repository is public)

Write PR text about security in the same plain, neutral way: describe what the change does, not how
anyone could misuse the old behaviour.

1. **Device secrets live in the Android Keystore.** The values the desktop keeps in the operating
   system's credential store (`apps/desktop/src-tauri/src/secrets.rs`, `NAMES`: device key, sync key,
   backup keys, Drive link) and the mail password are kept encrypted with a Keystore-held key, never
   in plain app storage or WebView storage. If the Keystore is not available, the phone does **not**
   join a pharmacy; it says so in plain words. Remove the plain-storage fallback that #307 uses for
   anything beyond a TEST build.
2. **App data stays on the phone:** no Android cloud backup and no device-to-device transfer of the
   app's data (keep #307's manifest change, add data extraction rules for newer Android versions).
3. **The page gets only the native commands the phone needs.** Use Tauri capability files per
   platform. The database command works only on the app's own database file. File saving accepts only
   the app's own file types (`.pdf .csv .xlsx .json .zip .png`). Erasing the device asks for a native
   confirmation first.
4. **Release builds:** WebView debugging off; no remote content loaded into the app's WebView; the
   content security policy stays strict (TEST builds may add the staging Worker only).
5. **Sensitive owner actions** (export, backups and restore, settings, adding devices, users) keep
   asking for the owner's password through `OwnerConfirm`. New sensitive actions use it too.
6. **Permission checks stay in the command bus** for local and received changes. Signed access
   changes (ADR-033, 035) keep working on Android.
7. **PINs stay per device**; no PIN hash goes into synced data.
8. **The cash drawer opens only for a sale with a cash payment, never on reprint or retry.** Each
   reprint is recorded with who and when.
9. **Supplier spreadsheets are parsed in a worker**, never on the main thread. Do not add or upgrade
   the spreadsheet library from npm; Edwin upgrades it separately.
10. **Camera and microphone** are asked for only when the person starts a scan or a voice order, and
    never used in the background.
11. More sync hardening is planned before cloud sync is switched on in production. Do not switch it
    on, and do not start that work unless Edwin asks.

## 8. Printing on a phone

Today: receipts are ESC/POS bytes, labels are TSPL (300 dpi on label printers) or ESC/POS, built by
`packages/print` and sent by the Windows print spooler (`print_raw`). `PrinterTransport` and
`RawBytesOptions` already separate formatting from the device writer. Printer models are presets
(ADR-020), stored per device, never synced.

Android needs a device writer, not new formatting:
- **Bluetooth printers** (most 58 and 80 mm receipt printers sold locally): classic Bluetooth serial.
  Ask for Bluetooth permissions only on the printer setup screen.
- **Network printers:** raw TCP on port 9100.
- **USB printers** through a USB OTG cable: optional, after the two above.
- **A4 documents** (wholesale invoices, delivery and credit notes, reports, the recovery-key sheet):
  make a PDF and hand it to Android's print and share screens. Every page that is hidden in #307
  because Android's WebView has no print dialog comes back this way.
- **Test receipt** and **Test label** work from the phone as they do on Windows.
- Golden files in `packages/print/src/__golden__` must not change.

## 9. Voice Sale on a phone

Today (0.5.6): English Whisper Small (Q5) runs either in a native helper on the Windows PC
(`127.0.0.1:18796`, `apps/voice`) or in the browser as WebAssembly with a 175 MB model file that the
owner installs and the app checks by SHA-256 (`pos/voice-engine.ts`). Matching (`pos/voice-match.ts`,
`pos/voice-recovery-match.ts`, `pos/voice-strength.ts`, `pos/voice-units.ts`) is shared with every
shell.

For Android:
- **One matching code for every shell.** Import the shared modules; never copy or fork them.
- **Engine:** first try the existing WebAssembly path in the Android WebView and measure it. If it is
  too slow, compile the same whisper.cpp for Android in the Rust shell (NDK) behind the same
  interface. Android's own speech recogniser and any cloud speech service need Edwin's yes first
  (orders can carry patient details).
- **Behind its own switch, off by default on Android** until Edwin has tried it on real phones:
  a device setting on the Voice Sale screen, visible to the owner.
- **Phone speed and real voices are unmeasured.** All current numbers are from an Apple M1 Mac with
  recordings that are not in the repository. Report phone timings from the emulator as a lower bound
  only, and give Edwin steps to time it on his phone.
- Microphone permission only when he presses the talk button; nothing recorded is kept.

## 10. Other Android-specific work

- **Files:** reports, exports and backups save to `Downloads/DawaTill` through Android's media store
  or go to the share screen, and the app says where the file went (`files/save-file.ts`).
- **Google Drive backup sign-in:** today the owner approves in a browser and pastes back an address
  (`backup/driveAuth.ts`, loopback redirect). Keep that working on Android first. A smoother
  Android sign-in needs a new Google OAuth client set up by Edwin: stop and ask.
- **In-app updates on Android:** today Windows updates come from a signed feed per brand (ADR-021).
  How the Android app is distributed (Play Store, a direct APK download with a signed feed, or both)
  and who holds the release signing key is **Edwin's decision**. Write the ADR with the options, then
  stop. Never create, commit or print a release key. Release signing keys go into a GitHub
  Environment that Edwin sets up himself.
- **Brands:** one app per brand pack (`brand/*.json`), like the Windows installers. The application
  id, name and icon per brand are part of the distribution ADR.
- **Android back button, rotation, process death:** a cart in progress survives the app being
  killed and reopened, as it survives a restart on Windows.
- **APK size:** the OCR models make the test APK about 169 MB. Propose (ADR) downloading them on
  first use with a checksum, or an app bundle, and measure.
- **Oldest phones:** check the lowest Android version and WebView version the shell supports, and
  test on 32-bit ARM as well as 64-bit.

## 11. Tests and CI

Existing CI (`.github/workflows/ci.yml` and others): format, lint, typecheck, unit tests, performance
gates, dist allowlist check, Playwright end-to-end (sharded), local-network hub, sync through the
real Worker, Invoice Reader, Windows builds and the Windows update test, Cloudflare Pages preview.
All must stay green. Add for Android:
- unit tests for every Android branch in the web app (`isAndroidShell()` paths);
- Rust tests for the mobile code (`cfg(mobile)`), including the secure store with a fake backend;
- an Android emulator workflow on GitHub Actions (x86_64 image, KVM) that installs the APK, opens
  it, signs in with test data, makes a sale and joins a test pharmacy through the local Worker;
- third-party GitHub Actions pinned by commit SHA; new libraries pinned to exact versions with their
  licence checked, and an ADR for anything non-trivial.

## 12. Glossary

Till: a device that sells. Ledger: the hash-chained list of every change (op). Projection: a table
rebuilt from ops. Seat: one device on the licence. Sync key: the pharmacy's shared encryption key
for sync. Hub: the Windows app acting as a local relay. Brand pack: look and wording only; the
pharmacy's identity comes only from the signed licence.
