# Android parity checklist

This is a source audit of the TEST app against Windows and Chrome at `0f28506`.
**Works** means a shared implementation is wired up. **Partly** means a shell dependency,
unverified platform integration or missing subflow. **Hidden** means a gate suppresses the
control in the normal phone build. **Missing** means there is no phone implementation.
A code path alone does not establish that it works on a physical phone. The phase number
identifies where to verify or complete it. The control index and role table below are
regenerated from source. Review these platform exceptions by hand when refreshing it.

## What to test

Paths are relative to `apps/web/src` unless prefixed with a repository directory.

| Flow and entry point | Android | Phase | Source and remaining check |
|---|---|---|---|
| Opening on an older phone | works | 10 | `old-webview.ts`, `scripts/lib/old-webview-css.mjs`, `apps/desktop/src-tauri/android/PhonePlugin.kt`. Android 7 and later. WebView below 83 gets a message, 83 to 96 a warning. See [PLAN](PLAN.md). |
| TEST banner, agreement, sample panel | partly | 0 | `components/TestBuildBanner.tsx`, `components/SampleDataPanel.tsx`, `licence/ActivationScreen.tsx`. Test licence skips real activation. Browser practice erase unavailable in the shell. |
| TEST import examples | works | 1 | `receiving/ReceivingView.tsx` imports a three-line supplier invoice. `move-in/MoveInView.tsx` opens the stock workbook through the regular worker. Both still require review. |
| First owner, sign in, Lock, Switch user, short PIN, duty | works | 1, 6 | `auth/AuthProvider.tsx`, `auth/LoginScreen.tsx`, `auth/device-pins.ts`, `auth/DutyControl.tsx`. Verify restart, lock and PIN reset on phone. |
| Sell, Receive, Products, Patients, Wholesale, Dashboard, Reports | works | 3–6 | `App.tsx`, `ui/Shell.tsx`. Phone bar has the first four available items. Others go under More. Retail and wholesale follow profile, Patients requires lookup or view and reports require reports.view. |
| More, Users, Backups, Devices & sync, Licence, Audit | works | 2, 6, 7 | `App.tsx`. Backups needs backup.manage, Audit needs audit.view. Sensitive actions retain `auth/OwnerConfirm.tsx`. |
| Alert bell, status chips, appearance | works | 6, 10 | `App.tsx`, `ui/AppearanceMenu.tsx`. Theme and effects are local. Check large text and rotation. |
| Device credentials, secure mail password, data extraction rules | works | 1 | `apps/desktop/src-tauri/android/PhonePlugin.kt`, `src/phone.rs`, `sync/device-secrets.ts`. Keystore-backed files include temporary join and reset data. Test backup exclusions and mail on a physical device. |
| Native SQLite, saved cart, restart, back button, erase confirmation | partly | 1 | `pos/RetailPos.tsx`, `android-shell.ts`, `apps/desktop/src-tauri/src/wipe.rs`. Android saves each cart change and resizes for the keyboard. Exercise rotation, process restart and native confirmation on a phone. |
| Add a phone or another computer, pairing, activation, conflicts, removal, key changes | partly | 2 | `sync/DevicesView.tsx`, `sync/SyncProvider.tsx`. The TEST phone joins through the existing relay. Exercise real-device rekey and conflict handling separately. |
| Scan join code from first screen or Devices & sync | works | 2 | `main.tsx`, `sync/PhoneJoin.tsx`, `sync/phone-join.ts`. QR image or paste, confirmation, protected join, first download and phone PIN. Live camera needs physical testing. |
| Host a local-network hub | hidden | 2 | `sync/lan/desktop-hub.ts`. PC hosts. After pairing, scan or paste its signed link in `sync/lan/LocalNetworkCard.tsx`. Physical Wi-Fi still needs a phone check. |
| Search, strip selection, quantities, discounts, parked carts, tender, shift, approval, refund and void | works | 3 | `pos/RetailPos.tsx`, `pos/TenderDialog.tsx`, `auth/ApprovalPrompt.tsx`. Android adds a touch shortcut for the remaining mobile money amount, scrollable approval forms, explicit confirmation and wrapping reversal controls. |
| Scan a barcode photo, camera and keyboard scanners | partly | 3 | `pos/SellScanControl.tsx`, `pos/hid-scanner.ts`, `pos/zxing-scanner.ts`. The Android shell uses the camera layout even on tablets. The emulator checks a photo and keyboard bursts. Test optical focus and a real paired Bluetooth scanner separately. |
| Receipt, PDF sharing and reprint | works | 3 | `print/on-screen.ts`, `pos/reprint.ts`, `apps/desktop/src-tauri/android/PhonePlugin.kt`. Includes tear-off slips. Check lock during preparation and cancel the chooser. Reprint records an audit event without opening a drawer. |
| Labels, stickers and scan book | partly | 4 | `print/phone-printers.ts`, `print/phone-documents.ts`. Dose labels and stickers go to the label printer; the scan book opens Android's print screen or is shared as a PDF. Without a printer they show on screen. Check a real label printer: size, alignment and whether the barcodes scan. |
| Print setup, Test receipt, Test label, wholesale Print and recovery sheet Print | partly | 4 | `print/PhonePrinterSetup.tsx`, `print/PhonePaperButtons.tsx`, `wholesale/DocumentPreview.tsx`, `backup/RecoveryKeySheet.tsx`. Replaces the Windows spooler list (`print/DirectPrintSetup.tsx`). The recovery sheet prints but is never shared. |
| Bluetooth, network and USB printer writers, A4 print/share | partly | 4 | `apps/desktop/src-tauri/src/phone_print.rs`, `apps/desktop/src-tauri/android/BluetoothPrinters.kt`, `android/UsbPrinters.kt`, `android/PagePdf.kt`, `src/phone.rs`. Shared bytes from `packages/print`. A job is sent once ([ADR-042](../adr/042-android-printing.md)). The emulator checks a pretend network, Bluetooth and USB printer. Real radio, cable and paper need a physical check. No Bluetooth Low Energy printers. |
| Receive, batch checks, merge, GRNs, invoice photo, PDF, spreadsheet, phone link | partly | 5 | `receiving/ReceivingView.tsx`, `receiving/table.worker.ts`, `phone-link/PhoneLinkApp.tsx`. Check file picker, local OCR, cloud and Max availability, and device reading override. |
| Quick Add, edit, classes, units, price, barcodes, lifecycle, opening count, adjustments, write-offs, release, review, expiry | works | 5 | `products/ProductsView.tsx`, `stock/OpeningCountView.tsx`, `expiry/ExpiryReview.tsx`. Check every mutation offline. Pack photo and phone-count files are partial. |
| Patients, consent, contact, erasure | partly | 6 | `patients/ContactPanel.tsx`, `patients/PatientDetails.tsx`. SMS hidden by Tauri. Test external messaging on phone. Keep prescription reading disabled pending consent. |
| Wholesale, customers, price lists, invoices, payments, returns, credit and delivery notes | partly | 6 | `wholesale/WholesaleDesk.tsx`. Document output needs phase 4. |
| Dashboard pins, reports, ranges, Excel and PDF | partly | 6 | `reports/runner.ts`, `dashboard/DashboardView.tsx`. Day close, sales and profit, valuation, expiry risk, receivables ageing, movers, supplier prices, expiry losses and sold with no stock. Native public Downloads is missing. Check export handoff. |
| Alert centre, rules, preferences, outbox | partly | 6 | `alerts/AlertsView.tsx`, `alerts/transport.ts`. Mail now uses the protected Android account. Verify delivery with a test server. |
| Users, permissions, signing, audit | works | 6 | `auth/UsersView.tsx`, `auth/AuditView.tsx`. Test remote role changes against the same command bus. |
| Backup, Drive, restore, speed check, start over, import, setup template, licence, data export | partly | 7 | `backup/BackupView.tsx`, `files/save-file.ts`, `licence/LicencePanel.tsx`. Verify Android Downloads, browser return, recovery and activation. |
| Voice sale | partly | 8 | `pos/phone-voice.ts`, `pos/PhoneVoiceSetup.tsx`, `apps/voice/android`, ADR-043. Off until an owner turns it on for the phone. 64-bit phones with 3 GB of memory or more. The matching is the shared code, unchanged. The emulator sells with the Intel build of the engine. The ARM build starts in the app there and is checked on an ARM server. A real phone, real speech and the speed there still need a check. |
| In-app updater and update checks | hidden | 9 | `updates/api.ts`, `licence/LicencePanel.tsx`, `App.tsx`. Manual debug APK only. Brand distribution undecided. |
| Guided sale | hidden | 10 | `guided-sale/flag.ts`, `App.tsx`. The existing settings.manage gate also requires enabled settings or the remembered guided-sale experiment. No change to clinical behaviour. |
| Spikes and automation helpers | hidden | 10 | `apps/web/vite.config.ts`, `main.tsx`. VITE_ENABLE_SPIKES stays off in the APK. DAWA_ENV=staging selects TEST. Demo and standalone sites are excluded. |

## Access rules

The role defaults below apply to local commands. See `packages/core/src/permissions.ts`
for payload-dependent checks, including adjustments, supplier returns, negative stock,
discounts, credit limits and self-service credential or alert actions. The owner role
cannot be reduced. Owner and pharmacist require passwords and can change a set medicine
class. Only the pharmacist role counts for duty. PINs are local. The upkeep principal
has only its listed background operations and cannot sign in. Signed changes and replay
use the shared rules in `packages/core/src/authorization.ts` and `command-bus.ts` (phase 6).

## Source index

Generated by `node scripts/android-inventory.mjs` after building the web dependencies. Paths below start at `apps/web/src/`. A line number identifies a control even when its label comes from data. Repeated rows and translated values are represented once at the declaration. Each entry inherits its file status and phase unless a row specifies a different one. See the exceptions above for gates inside a shared screen.

### Default permission decisions

Source in `packages/core/src/permissions.ts`. All rows use the shared rules (works, phase 6). A means allowed, R requires a second user with that permission, and – means denied. Owner overrides may change defaults for other roles.

| Permission | owner | pharmacist | dispenser | cashier | stock_clerk | sales_rep | credit_controller |
|---|---|---|---|---|---|---|---|
| sale.create | A | A | A | A | – | – | – |
| sale.discount | A | A | R | R | – | R | – |
| sale.void | A | A | R | R | – | – | – |
| sale.refund | A | A | R | R | – | – | – |
| stock.negative_override | A | A | R | R | – | – | – |
| shift.manage | A | A | A | A | – | – | – |
| catalogue.edit | A | A | A | – | A | – | – |
| catalogue.price | A | A | – | – | – | – | – |
| catalogue.remove | A | A | – | – | – | – | – |
| stock.receive | A | A | A | – | A | – | – |
| stock.adjust | A | A | – | – | A | – | – |
| stock.writeoff | A | A | – | – | R | – | – |
| stock.release | A | A | – | – | R | – | – |
| wholesale.invoice | A | A | A | – | – | A | – |
| wholesale.payment | A | A | A | A | – | – | A |
| wholesale.return | A | A | A | – | – | – | A |
| wholesale.credit_override | A | R | R | – | – | R | R |
| customer.edit | A | A | A | – | – | A | A |
| patients.lookup | A | A | A | A | – | – | – |
| patients.view | A | A | – | – | – | – | – |
| patients.edit | A | A | – | – | – | – | – |
| patients.erase | A | R | – | – | – | – | – |
| alerts.use | A | A | A | A | A | A | A |
| alerts.configure | A | A | – | – | – | – | – |
| duty.sign_in | A | A | – | – | – | – | – |
| audit.view | A | A | – | – | – | – | – |
| costs.view | A | A | – | – | – | – | – |
| reports.view | A | A | – | – | – | – | – |
| settings.manage | A | – | – | – | – | – | – |
| users.manage | A | – | – | – | – | – | – |
| roles.manage | A | – | – | – | – | – | – |
| data.export | A | – | – | – | – | – | – |
| backup.manage | A | – | – | – | – | – | – |

### Ledger settings

All keys from `packages/core/src/settings.ts`. The status covers the shared setting and its dependent feature.

| Key | Android | Phase |
|---|---|---|
| `wholesale.buyerLicenceCheck.classA` | works | 6 |
| `wholesale.buyerLicenceCheck.classB` | works | 6 |
| `wholesale.buyerLicenceCheck.classC2` | works | 6 |
| `wholesale.buyerLicenceCheck.pom` | works | 6 |
| `wholesale.buyerLicenceCheck.otc` | works | 6 |
| `wholesale.signedOrder` | works | 6 |
| `wholesale.creditLimitMode` | works | 6 |
| `wholesale.minShelfLifeMonths` | works | 6 |
| `wholesale.minMarginPercent` | works | 6 |
| `compliance.logOverrides` | works | 6 |
| `compliance.pharmacistOnDuty` | works | 6 |
| `compliance.pharmacistOnDutyScope` | works | 6 |
| `wholesale.returnExcess` | works | 6 |
| `security.autoLockMinutes` | works | 1 |
| `compliance.preset` | works | 6 |
| `stock.separateWholesalePool` | works | 5 |
| `receiving.autoBatchId` | works | 5 |
| `reading.mode` | partly | 5 |
| `backup.overdueAfterHours` | works | 7 |
| `backup.drive.enabled` | partly | 7 |
| `backup.drive.clientId` | partly | 7 |
| `backup.drive.segmentMinutes` | partly | 7 |
| `backup.drive.snapshotHours` | partly | 7 |
| `guidedSale.enabled` | hidden | 10 |
| `guidedSale.defaultMode` | hidden | 10 |
| `guidedSale.taperDays` | hidden | 10 |
| `guidedSale.userModes` | hidden | 10 |
| `guidedSale.ruleLibrary` | hidden | 10 |
| `pos.defaultSaleUnit` | works | 3 |

### Screens and controls

Each heading gives the source, Android status and verification phase. The list includes JSX actions, fields, dialogs, links, option declarations and menu labels. Demo-only pages, tests and the design gallery are outside the till.

#### [App.tsx](../../apps/web/src/App.tsx) · partly · phase 1

- L215 item · `Licensed`
- L217 item · `Grace period`
- L219 item · `Updates ended`
- L221 item · `Read-only`
- L223 item · `Checking licence`
- L225 item · `Licence problem`
- L1293 item · `Sell`
- L1302 item · `Receive`
- L1307 item · `Products`
- L1312 item · `Patients`
- L1323 item · `Wholesale`
- L1335 item · `Dashboard`
- L1342 item · `Reports`
- L1355 item · `Users`
- L1360 item · `Backups`
- L1369 item · `Devices & sync`
- L1374 item · `Licence`
- L1379 item · `Guided sale (experimental)`
- L1390 item · `Audit`
- L1414 Sidebar · `{desk === 'opening_count' ? 'products' : desk}`
- L1442 Button · `New version is ready · app-update-available`
- L1452 Button · `Update Ready (Idle)`
- L1472 StatusDot · `{Licence: ${licenceTone.label}} · licence-pill`
- L1479 Button · `{Alerts (Alt+A), ${String(alerts.unread)} unread} · nav-alerts`
- L1513 Button · `Switch user · session-switch`
- L1525 Button · `Lock · session-lock`
- L1726 BottomBar · `{desk === 'opening_count' ? 'products' : desk}`

#### [StaleVersionBanner.tsx](../../apps/web/src/StaleVersionBanner.tsx) · partly · phase 1

- L48 Button · `Reload · stale-version-reload`

#### [alerts/AlertsView.tsx](../../apps/web/src/alerts/AlertsView.tsx) · works · phase 6

- L56 h2 · `Alerts &amp; notifications`
- L72 button · `{alerts-tab-${id}}`

#### [alerts/CentreTab.tsx](../../apps/web/src/alerts/CentreTab.tsx) · works · phase 6

- L100 button · `alerts-check-now`
- L109 button · `Mark all read · alerts-mark-all-read`
- L129 button · `alerts-copy-summary`
- L144 a · `Share via WhatsApp · alerts-whatsapp`
- L204 button · `Mark read · alert-mark-read`
- L218 button · `Dismiss · alert-dismiss`

#### [alerts/OutboxTab.tsx](../../apps/web/src/alerts/OutboxTab.tsx) · partly · phase 6

- L181 a · `Open in mail app · outbox-mailto`
- L188 button · `Mark as sent · outbox-mark-sent`
- L201 button · `Try again · outbox-retry`

#### [alerts/PrefsTab.tsx](../../apps/web/src/alerts/PrefsTab.tsx) · partly · phase 6

- L42 input · `dynamic`
- L45 input · `{tid('email')}`
- L64 input · `dynamic`
- L69 input · `owner@example.ug · {tid('address')}`
- L82 select · `{tid('delivery')}`
- L88 option · `Immediately`
- L89 option · `Daily digest`
- L90 option · `Weekly digest`
- L97 input · `{tid('digest-time')}`
- L108 select · `{value.digestWeekday}`
- L114 option · `{i}`
- L125 select · `{tid('min-severity')}`
- L131 option · `Everything`
- L132 option · `Warnings and critical`
- L133 option · `Critical only`
- L139 input · `{tid('quiet-start')}`
- L147 input · `{tid('quiet-end')}`
- L156 input · `{(e) => set('quietAllowCritical', e.target.checked)}`
- L230 button · `Try again · {${testId}-load-retry}`
- L333 h3 · `Your mail server (SMTP)`
- L347 input · `smtp.gmail.com · smtp-host`
- L354 input · `smtp-port`
- L361 select · `{security}`
- L366 option · `STARTTLS (port 587)`
- L367 option · `SSL/TLS (port 465)`
- L369 input · `Username · smtp-user`
- L376 input · `{ status?.hasPassword ? 'Password saved (leave blank to keep)' : 'Password or app password' } · s…`
- L389 input · `Send from (address) · smtp-from`
- L396 input · `Sender name (optional)`
- L404 button · `Save mail server · smtp-save`
- L412 input · `Send a test to… · smtp-test-to`
- L419 button · `Send test · smtp-test`
- L439 button · `Remove`
- L550 h3 · `dynamic`
- L563 input · `{pref-override-${t}}`
- L585 button · `Save preferences · prefs-save`

#### [alerts/RulesTab.tsx](../../apps/web/src/alerts/RulesTab.tsx) · works · phase 6

- L261 h3 · `Add or change a rule`
- L265 select · `rule-kind`
- L271 option · `Expiry`
- L272 option · `Low stock`
- L277 select · `rule-scope`
- L287 option · `All products`
- L288 option · `A category`
- L289 option · `One product`
- L295 select · `rule-category`
- L301 option · `Choose…`
- L303 option · `{c}`
- L313 input · `Type 2+ letters · rule-product`
- L327 button · `rule-product-hit`
- L344 input · `rule-months`
- L355 input · `rule-min-qty`
- L366 select · `rule-unit`
- L373 option · `{l}`
- L381 button · `Save rule · rule-save`
- L441 button · `rule-toggle`
- L449 button · `Remove · rule-remove`

#### [auth/ApprovalPrompt.tsx](../../apps/web/src/auth/ApprovalPrompt.tsx) · partly · phase 3

- L171 h3 · `dynamic`
- L196 select · `approval-approver`
- L206 option · `( )`
- L212 input · `Approver's PIN · approval-pin`
- L227 input · `Discount amount (UGX) · approval-discount`
- L240 input · `Reason (required) · approval-reason`
- L250 button · `Cancel · approval-cancel`
- L258 button · `approval-submit`

#### [auth/AuditView.tsx](../../apps/web/src/auth/AuditView.tsx) · works · phase 6

- L124 h2 · `Audit trail`
- L127 select · `audit-category`
- L133 option · `Everything (except alert chatter)`
- L135 option · `{c}`
- L143 select · `audit-actor`
- L149 option · `Anyone`
- L151 option · `{u.id}`
- L158 input · `audit-approved`
- L166 input · `Search the description · audit-text`
- L173 button · `audit-verify`
- L182 button · `Rebuilds every total from the records and compares. Sales wait until it ends. · audit-full-check`
- L308 button · `Older records · audit-more`

#### [auth/AuthProvider.tsx](../../apps/web/src/auth/AuthProvider.tsx) · works · phase 1


#### [auth/AwaitingPharmacyData.tsx](../../apps/web/src/auth/AwaitingPharmacyData.tsx) · works · phase 1

- L18 h1 · `This device has not got the pharmacy&rsquo;s data yet`
- L26 Button · `Try again · awaiting-pharmacy-data-retry`

#### [auth/DutyControl.tsx](../../apps/web/src/auth/DutyControl.tsx) · works · phase 6

- L130 button · `End · duty-end`
- L150 Button · `I am on duty · duty-start-me`
- L155 Button · `Pharmacist sign-in · duty-pick`
- L175 Modal · `Pharmacist on duty`
- L183 h3 · `Pharmacist on duty`
- L188 select · `duty-who`
- L195 option · `( )`
- L200 input · `PIN · duty-pin`
- L218 Button · `Cancel`
- L219 Button · `Sign in on duty · duty-confirm`

#### [auth/FirstRunSetup.tsx](../../apps/web/src/auth/FirstRunSetup.tsx) · works · phase 1

- L77 h1 · `Welcome to`
- L84 input · `fr-name`
- L94 input · `fr-initials`
- L105 input · `fr-password`
- L116 input · `fr-password2`
- L127 input · `fr-pin`
- L139 input · `fr-pin2`
- L155 Button · `fr-submit`

#### [auth/LoginScreen.tsx](../../apps/web/src/auth/LoginScreen.tsx) · works · phase 1

- L171 h1 · `dynamic`
- L180 button · `{login-user-${u.displayName}}`
- L218 select · `login-here-helper`
- L225 option · `{u.id}`
- L240 input · `login-here-password`
- L257 input · `{id}`
- L271 Button · `Set PIN and sign in · login-here-submit`
- L295 input · `login-pin`
- L307 Button · `Sign in · login-submit`

#### [auth/OwnerConfirm.tsx](../../apps/web/src/auth/OwnerConfirm.tsx) · works · phase 1

- L76 input · `Password · owner-confirm-password`
- L85 button · `Open · owner-confirm-submit`

#### [auth/ShortPinBanner.tsx](../../apps/web/src/auth/ShortPinBanner.tsx) · works · phase 1


#### [auth/SignPrompt.tsx](../../apps/web/src/auth/SignPrompt.tsx) · works · phase 1

- L103 h3 · `dynamic`
- L111 input · `Password · sign-password`
- L128 input · `Old password · sign-old-password`
- L146 button · `Cancel · sign-cancel`
- L154 button · `Make the change · sign-submit`

#### [auth/UsersView.tsx](../../apps/web/src/auth/UsersView.tsx) · works · phase 6

- L59 h3 · `My PIN`
- L68 input · `{label} · {id}`
- L80 button · `Change PIN · my-pin-save`
- L249 h3 · `People`
- L261 select · `{Role of ${u.displayName}} · {user-role-${u.displayName}}`
- L269 option · `{r}`
- L274 button · `Set PIN`
- L281 button · `Set password`
- L289 button · `{user-toggle-${u.displayName}}`
- L303 input · `{ reset.kind === 'pin' ? 'New PIN for this till (4-6 digits)' : 'New password (8+)' } · user-rese…`
- L322 button · `Save · user-reset-save`
- L330 button · `Cancel`
- L338 h3 · `Add a person`
- L340 input · `Name · nu-name`
- L347 select · `nu-role`
- L354 option · `{r}`
- L359 input · `Initials`
- L366 input · `PIN (4-6) · nu-pin`
- L376 input · `Password (8+) · nu-password`
- L385 button · `Add · nu-add`
- L397 h3 · `What each role may do`
- L402 select · `role-pick`
- L409 option · `{r}`
- L420 select · `{${PERMISSION_LABELS[p]} for ${ROLE_LABELS[editRole]}} · {perm-${p}}`
- L427 option · `Allowed`
- L428 option · `Needs approval`
- L429 option · `Not allowed`
- L436 button · `Save role · role-save`
- L447 h3 · `Security`
- L450 input · `autolock-minutes`
- L468 select · `duty-mode`
- L474 option · `Off (default: no prompts, nothing recorded)`
- L475 option · `Warn`
- L476 option · `Block`
- L481 select · `duty-scope`
- L488 option · `Class A and B (and controlled)`
- L489 option · `Class A, B and C (and controlled)`
- L537 h2 · `Users &amp; roles`
- L550 input · `Password · users-password`
- L558 button · `Unlock · users-unlock`

#### [background/BackgroundServices.tsx](../../apps/web/src/background/BackgroundServices.tsx) · works · phase 1


#### [backup/BackupChip.tsx](../../apps/web/src/backup/BackupChip.tsx) · works · phase 7

- L40 StatusDot · `{label.text} · backup-chip`

#### [backup/BackupView.tsx](../../apps/web/src/backup/BackupView.tsx) · partly · phase 7

- L88 h2 · `Backups`
- L111 h2 · `Backups`
- L141 button · `backup-now`
- L203 h3 · `Automatic backup to Google Drive`
- L224 button · `Connect Google Drive… · drive-connect-open`
- L239 input · `drive-enabled`
- L254 button · `Back up to Drive now · drive-backup-now`
- L270 button · `Disconnect · drive-disconnect`
- L293 h3 · `Reminders`
- L296 input · `overdue-hours`
- L326 h3 · `Restore from a backup`
- L340 button · `Replace this computer&rsquo;s data from a backup… · restore-open`

#### [backup/DriveConnect.tsx](../../apps/web/src/backup/DriveConnect.tsx) · partly · phase 7

- L63 input · `xxxxxxxx.apps.googleusercontent.com · drive-client-id`
- L73 input · `drive-client-secret`
- L81 button · `Open Google to approve · drive-connect-start`
- L94 button · `open it again · drive-auth-link`
- L107 input · `Google sign-in link · drive-auth-url`
- L115 button · `Copy link · drive-auth-copy`
- L131 textarea · `drive-auth-paste`
- L138 button · `drive-connect-finish`

#### [backup/KeySetup.tsx](../../apps/web/src/backup/KeySetup.tsx) · works · phase 7

- L51 h3 · `Set up encrypted backups`
- L65 input · `bk-pass`
- L76 input · `bk-pass2`
- L95 button · `bk-create-keys`

#### [backup/RecoveryKeySheet.tsx](../../apps/web/src/backup/RecoveryKeySheet.tsx) · partly · phase 4

- L44 h3 · `Recovery key for`
- L82 button · `Print this sheet · recovery-print`
- L92 input · `recovery-saved`
- L100 button · `Continue · recovery-continue`

#### [backup/RestoreCredentialsScreen.tsx](../../apps/web/src/backup/RestoreCredentialsScreen.tsx) · works · phase 7

- L133 h2 · `Your data is back. Now set the owner&rsquo;s sign-in.`
- L145 input · `rc-proof · rc-proof-passphrase`
- L155 input · `rc-proof · rc-proof-recovery`
- L165 input · `rc-pass`
- L173 textarea · `rc-words`
- L182 button · `rc-prove`
- L197 select · `rc-owner`
- L204 option · `{o.id}`
- L219 input · `rc-password`
- L229 input · `rc-password2`
- L239 input · `rc-pin`
- L250 input · `rc-pin2`
- L260 button · `rc-save`

#### [backup/RestoreWizard.tsx](../../apps/web/src/backup/RestoreWizard.tsx) · partly · phase 7

- L89 h3 · `Restore complete`
- L129 button · `Continue: set the owner&rsquo;s PIN and password · restore-continue`
- L143 h3 · `dynamic`
- L170 input · `restore-source · restore-source-file`
- L180 input · `restore-source · restore-source-drive`
- L194 input · `restore-file-input`
- L213 input · `restore-secret · restore-secret-passphrase`
- L223 input · `restore-secret · restore-secret-recovery`
- L233 input · `restore-pass`
- L242 textarea · `Type or paste the 24 words (or the QR text) · restore-words`
- L260 input · `restore-confirm`
- L279 button · `restore-run`
- L289 button · `Cancel · restore-cancel`

#### [backup/SpeedCheck.tsx](../../apps/web/src/backup/SpeedCheck.tsx) · partly · phase 7

- L163 h3 · `Speed check (pilot)`
- L169 button · `speed-check-run`

#### [brand/BrandMark.tsx](../../apps/web/src/brand/BrandMark.tsx) · works · phase 9

- L18 h1 · `brand-wordmark`

#### [components/EditProductModal.tsx](../../apps/web/src/components/EditProductModal.tsx) · works · phase 5

- L118 Modal · `Edit product`
- L121 h3 · `Edit product`
- L124 Button · `Close · edit-product-close`
- L151 Button · `Adjust stock`
- L166 select · `ep-kind · edit-product-kind`
- L179 option · `{k}`
- L195 Button · `Save kind · edit-product-save-kind`
- L221 h4 · `dynamic`
- L269 input · `For example: added by mistake, supplier stopped making it · edit-product-reason`
- L280 input · `{Type ${DISCONTINUE_CONFIRM_PHRASE} to confirm} · edit-product-typed`
- L290 Button · `Reactivate product · edit-product-reactivate`
- L305 Button · `Discontinue product · edit-product-discontinue`
- L321 Button · `Remove product · edit-product-remove`
- L384 select · `ep-class · edit-product-class-select`
- L393 option · `Not set yet`
- L398 option · `{rc.value}`
- L408 Button · `Save class · edit-product-save-class`

#### [components/NdaSuggestList.tsx](../../apps/web/src/components/NdaSuggestList.tsx) · works · phase 5


#### [components/PoweredBy.tsx](../../apps/web/src/components/PoweredBy.tsx) · works · phase 5


#### [components/QuickAddProductModal.tsx](../../apps/web/src/components/QuickAddProductModal.tsx) · works · phase 5

- L302 Modal · `Quick Add Product`
- L305 h3 · `Quick Add Product`
- L306 Button · `Close (Esc)`
- L330 input · `e.g. Panadol Extra: type a brand or generic name · qa-brand`
- L391 button · `Not this one`
- L397 select · `qa-nda-pack`
- L409 option · `{i}`
- L425 button · `Not this one`
- L437 select · `qa-kind · qa-kind`
- L448 option · `{k}`
- L462 input · `piece · qa-base-unit`
- L485 select · `qa-generic · qa-generic`
- L492 option · `— Select Generic —`
- L494 option · `(NDA register)`
- L497 option · `{g.id}`
- L511 select · `qa-form · qa-form`
- L522 option · `{f.code}`
- L538 input · `500 · qa-strength`
- L555 input · `mg`
- L571 select · `qa-class · qa-class`
- L579 option · `{rc.value}`
- L594 input · `2500 · qa-price`
- L607 input · `qa-no-price`
- L625 input · `qa-base-qty · qa-base-qty`
- L653 input · `10 · qa-strip-qty`
- L685 input · `qa-mfr · qa-mfr`
- L700 input · `Scan or type the barcode · qa-barcode`
- L709 CameraScanButton · `Scan · qa-scan-camera`
- L719 Button · `Cancel`
- L720 Button · `qa-submit`

#### [components/SampleDataPanel.tsx](../../apps/web/src/components/SampleDataPanel.tsx) · partly · phase 0

- L55 h2 · `Sample data (test build only)`
- L63 button · `load-sample-data`
- L75 button · `Erase practice data and start again · erase-practice-data`
- L91 input · `{Type ${ERASE_CONFIRM_PHRASE} to confirm} · erase-practice-input`
- L99 button · `Erase everything now · erase-practice-go`
- L114 button · `Cancel`

#### [components/ScreenBoundary.tsx](../../apps/web/src/components/ScreenBoundary.tsx) · works · phase 5

- L39 button · `{() => { this.setState({ failed: false }); this.props.onBack(); }}`
- L49 button · `Reload`
- L59 Modal · `This dialog could not open`

#### [components/TestBuildBanner.tsx](../../apps/web/src/components/TestBuildBanner.tsx) · partly · phase 0


#### [dashboard/DashboardChartCard.tsx](../../apps/web/src/dashboard/DashboardChartCard.tsx) · works · phase 6


#### [dashboard/DashboardView.tsx](../../apps/web/src/dashboard/DashboardView.tsx) · works · phase 6

- L45 h3 · `Cloud sync on this device`
- L50 Button · `Devices &amp; sync`
- L68 h3 · `Last backup in this ledger`
- L78 Button · `Backups`
- L220 h2 · `Dashboard`
- L232 input · `{() => toggleCard(id)}`
- L244 input · `{() => removePin(id)}`
- L259 Button · `Reports`
- L263 Button · `Audit log`
- L272 Button · `Today`
- L280 Button · `Yesterday`
- L289 Button · `Refresh figures`
- L319 h3 · `Net sales`
- L335 h3 · `Completed sales`
- L351 h3 · `Sales by staff`
- L390 Button · `Open Reports for all staff`
- L421 h3 · `Pinned charts`
- L422 Button · `Refresh charts`

#### [db/LedgerOpenError.tsx](../../apps/web/src/db/LedgerOpenError.tsx) · works · phase 1

- L11 button · `Try again · ledger-open-retry`

#### [db/OpenProgressLine.tsx](../../apps/web/src/db/OpenProgressLine.tsx) · works · phase 1


#### [expiry/ExpiryBanner.tsx](../../apps/web/src/expiry/ExpiryBanner.tsx) · works · phase 5

- L58 button · `Review · expiry-banner-review`
- L67 button · `expiry-banner-toggle`
- L88 button · `{expiry-banner-tier-${t}}`

#### [expiry/ExpiryReview.tsx](../../apps/web/src/expiry/ExpiryReview.tsx) · works · phase 5

- L94 button · `{expiry-filter-${t ?? 'all'}}`
- L164 button · `{expiry-act-${a}-${b.batchId}}`

#### [guided-sale/GuidedSalePanel.tsx](../../apps/web/src/guided-sale/GuidedSalePanel.tsx) · hidden · phase 10

- L327 Input · `Condition or complaints · guided-condition-search`
- L340 Pill · `{Remove ${r.rule.name}} · {guided-condition-chosen-${r.rule.id}}`
- L366 button · `{guided-rule-${m.entry.rule.id}}`
- L402 input · `{() => toggleDanger(i)}`
- L423 button · `Go to Ask`
- L479 Button · `{Not now: ${s.label}}`
- L489 Button · `Add`
- L505 button · `Advice summary for the customer · guided-summary-open`
- L520 input · `guided-follow-up`
- L593 button · `guided-sale-toggle`
- L619 button · `{${String(i + 1)}. ${s.label}${done ? ', done' : ''}} · {guided-step-${s.id}}`
- L644 button · `New customer: start the guide again · guided-new-customer`
- L655 button · `{open ? 'Hide the guide' : 'Show the guide'}`
- L674 Button · `Back · guided-step-back`
- L685 Button · `Skip · guided-step-skip`
- L695 Button · `guided-step-done`
- L725 Modal · `Advice summary for the customer`
- L727 h2 · `dynamic`
- L751 Button · `{() => { void navigator.clipboard ?.writeText(counsellingSummaryText(summary)) .then(() => setCop…`
- L762 Button · `Close`

#### [guided-sale/GuidedSaleView.tsx](../../apps/web/src/guided-sale/GuidedSaleView.tsx) · hidden · phase 10

- L83 item · `Settings`
- L84 item · `Rules`
- L87 item · `Coaching`
- L118 h1 · `Guided sale`
- L224 input · `guided-enabled`
- L255 select · `guided-default-mode`
- L262 option · `{m}`
- L270 Input · `{taperDays}`
- L299 select · `{own?.mode ?? 'default'}`
- L306 option · `Same as everyone ( )`
- L308 option · `{m}`
- L335 Button · `Save · guided-settings-save`
- L477 Button · `New rule · guided-rule-new`
- L560 Button · `{() => toggle(r)}`
- L563 Button · `Mark reviewed`
- L566 Button · `Check against the NDA register`
- L570 Button · `Copy and edit`
- L575 Button · `Edit`
- L578 Button · `Delete`
- L671 Modal · `Edit guided-sale rule`
- L676 h2 · `Rule`
- L679 Input · `{name}`
- L684 Input · `{complaints}`
- L688 Input · `{section}`
- L692 textarea · `{ask}`
- L701 textarea · `{danger}`
- L711 textarea · `{recommend}`
- L720 textarea · `{addOns}`
- L729 textarea · `{counsel}`
- L738 Input · `{followUp}`
- L742 Button · `Cancel`
- L743 Button · `Save rule · guided-rule-save`
- L789 Input · `{fromDay}`
- L793 Input · `{toDay}`
- L795 Button · `{() => void run()}`
- L854 h2 · `Same generic, rarely sold, in stock`

#### [licence/ActivationScreen.tsx](../../apps/web/src/licence/ActivationScreen.tsx) · partly · phase 7

- L28 h1 · `brand-wordmark`
- L74 h3 · `1. Send us your activation request`
- L81 button · `Send activation request · send-activation-request`
- L91 button · `copy-activation-code`
- L108 textarea · `Activation request code · activation-request-code`
- L119 h3 · `2. Paste the licence you receive`
- L122 textarea · `Licence file text, or the DAWA-LIC-… code · licence-input`
- L139 button · `licence-install`
- L157 button · `Export all my data · export-data`
- L205 input · `eula-agree`
- L215 input · `eula-name`
- L227 button · `Accept and continue · eula-accept`
- L321 h2 · `Add this device to`
- L339 button · `join-get-licence`
- L348 button · `cancel-join-activation`
- L440 h2 · `This computer is not activated yet`
- L460 button · `Open the free Invoice Reader · free-reader-open`
- L473 h2 · `Licence agreement`
- L478 ExportDataButton · `dynamic`
- L485 button · `Already use this software? Restore from a backup · restore-from-backup-open`
- L516 h2 · `Licence needed`
- L541 ExportDataButton · `dynamic`
- L544 button · `Switch user · recovery-switch-user`

#### [licence/FreeInvoiceReader.tsx](../../apps/web/src/licence/FreeInvoiceReader.tsx) · hidden · phase 7


#### [licence/LicenceBanner.tsx](../../apps/web/src/licence/LicenceBanner.tsx) · works · phase 7

- L51 button · `Licence`

#### [licence/LicenceGate.tsx](../../apps/web/src/licence/LicenceGate.tsx) · works · phase 7


#### [licence/LicencePanel.tsx](../../apps/web/src/licence/LicencePanel.tsx) · partly · phase 7

- L33 h2 · `Licence`
- L79 button · `Accept the licence agreement as`
- L95 h3 · `Renew, re-issue or activate another computer`
- L106 ExportDataButton · `dynamic`

#### [licence/LicenceProvider.tsx](../../apps/web/src/licence/LicenceProvider.tsx) · works · phase 7


#### [main.tsx](../../apps/web/src/main.tsx) · works · phase 1

- L74 h1 · `This page cannot run here`

#### [move-in/MoveInView.tsx](../../apps/web/src/move-in/MoveInView.tsx) · partly · phase 7

- L106 item · `Product name`
- L107 item · `Sell price (UGX)`
- L108 item · `Generic name`
- L109 item · `Strength`
- L110 item · `Form / type`
- L111 item · `Kind`
- L112 item · `Selling unit`
- L113 item · `Wholesale price`
- L114 item · `Barcode`
- L115 item · `Shelf`
- L116 item · `Batch number`
- L117 item · `Expiry date`
- L118 item · `Quantity`
- L119 item · `Cost price`
- L120 item · `Supplier`
- L124 item · `Medicine`
- L125 item · `Medical device / consumable`
- L126 item · `Cosmetic / personal care`
- L127 item · `Supplement`
- L128 item · `Other`
- L208 h3 · `Move in from another system`
- L220 Button · `Move in from another system… · move-in-open`
- L268 item · `Reading file…`
- L366 item · `Reading file…`
- L755 Modal · `Move in from another system`
- L759 h3 · `Move in from another system`
- L764 Button · `Close · move-in-close`
- L789 h4 · `1. Take a backup first`
- L805 Button · `move-in-backup-now`
- L834 Button · `Continue · move-in-continue-before`
- L851 h4 · `2. Choose your file`
- L862 Button · `Try sample stock · move-in-practice`
- L880 input · `move-in-file-input`
- L890 Button · `Download the spreadsheet template · move-in-download-template`
- L898 Button · `Back`
- L937 h4 · `Match your spreadsheet columns`
- L951 select · `{move-in-map-${field.key}}`
- L960 option · `— Not in file —`
- L962 option · `{String(idx)}`
- L1000 Button · `Choose another file`
- L1003 Button · `Continue · move-in-apply-mapping`
- L1013 h4 · `When was this file taken from the old system?`
- L1029 Button · `Choose another file`
- L1044 input · `move-in-as-of-input`
- L1073 Button · `Back`
- L1076 Button · `move-in-to-review`
- L1155 input · `ws-list-mode`
- L1166 select · `{reviewState.selectedWholesalePriceListId ?? ''}`
- L1182 option · `{pl.id}`
- L1189 input · `ws-list-mode`
- L1216 button · `{move-in-tab-${t.id}}`
- L1255 Button · `Untick all in this group · {move-in-untick-${group.key}}`
- L1284 Button · `Medicine · {move-in-cat-med-${cat.key}}`
- L1295 Button · `Other · {move-in-cat-other-${cat.key}}`
- L1331 input · `{(e) => setReviewState((prev) => prev ? { ...prev, selectedProducts: { ...prev.selectedProducts, …`
- L1363 input · `Sell price UGX · {move-in-fix-price-${pid}}`
- L1395 input · `{edit?.brandName ?? p.suggestedName ?? p.brandName}`
- L1417 Button · `Keep as`
- L1444 input · `Barcode`
- L1466 Button · `Clear barcode`
- L1521 input · `{(e) => setReviewState((prev) => prev ? { ...prev, selectedLots: { ...prev.selectedLots, [lk]: e.…`
- L1558 input · `{move-in-fix-expiry-${lk}}`
- L1583 select · `{linkedPid ?? ''}`
- L1603 option · `— Pick product —`
- L1605 option · `{p.productId}`
- L1614 input · `Whole qty · {move-in-fix-qty-${lk}}`
- L1681 Button · `Medicine`
- L1691 Button · `Other`
- L1702 select · `{cat.kind ?? ''}`
- L1713 option · `— Choose —`
- L1715 option · `{opt.value}`
- L1729 Input · `Search products…`
- L1735 select · `{productFilter}`
- L1744 option · `All`
- L1745 option · `To bring`
- L1746 option · `Left out`
- L1747 option · `Already in DawaTill`
- L1753 input · `move-in-include-inactive`
- L1782 input · `{(e) => setReviewState((prev) => prev ? { ...prev, selectedProducts: { ...prev.selectedProducts, …`
- L1830 input · `{(e) => setReviewState((prev) => prev ? { ...prev, productEdits: { ...prev.productEdits, [p.produ…`
- L1872 Input · `Search stock batches…`
- L1889 input · `{(e) => setReviewState((prev) => prev ? { ...prev, selectedLots: { ...prev.selectedLots, [l.lotKe…`
- L1937 Input · `Search suppliers…`
- L1950 input · `{(e) => setReviewState((prev) => prev ? { ...prev, selectedSuppliers: { ...prev.selectedSuppliers…`
- L1998 Input · `Enter your PIN · move-in-pin`
- L2013 Button · `Back`
- L2016 Button · `Check and import · move-in-start`
- L2041 h4 · `dynamic`
- L2068 Button · `Continue`
- L2071 Button · `Close for now`
- L2077 Button · `Cancel · move-in-cancel`
- L2127 h4 · `All done`
- L2143 h4 · `dynamic`
- L2167 Button · `Try again · move-in-try-again`
- L2179 h4 · `dynamic`
- L2211 Button · `Save report (.xlsx) · move-in-save-report`
- L2229 Button · `Open Products &amp; stock · move-in-spot-check`

#### [packscan/PackPhoto.tsx](../../apps/web/src/packscan/PackPhoto.tsx) · partly · phase 5

- L44 Button · `{${testId}-camera}`
- L52 button · `or choose a picture file · {${testId}-choose}`
- L62 PhoneLinkButton · `Send pack photo from phone · {${testId}-phone}`
- L72 input · `{${testId}-input}`
- L81 input · `{${testId}-file}`
- L128 Button · `{${testId}-use}`

#### [patients/ContactPanel.tsx](../../apps/web/src/patients/ContactPanel.tsx) · partly · phase 6

- L67 Button · `Record consent to be contacted · contact-record-consent`
- L90 select · `contact-template · contact-template`
- L103 option · `{t.id}`
- L113 textarea · `contact-text · contact-text`
- L126 Button · `WhatsApp · contact-whatsapp`
- L138 a · `WhatsApp · contact-whatsapp`
- L153 a · `SMS · contact-sms`
- L165 Button · `contact-copy`

#### [patients/OwedErasuresBanner.tsx](../../apps/web/src/patients/OwedErasuresBanner.tsx) · works · phase 6

- L49 Button · `Retry now · owed-erasures-retry`

#### [patients/PatientDetails.tsx](../../apps/web/src/patients/PatientDetails.tsx) · works · phase 6

- L202 h3 · `patient-title`
- L217 input · `pd-name · pd-name`
- L228 input · `0772 123 456 · pd-phone`
- L253 Button · `Save name and phone · pd-save-basics`
- L265 h4 · `Contact`
- L305 h4 · `Health and personal details`
- L310 Button · `Open health details · pd-open-details`
- L340 h4 · `Purchase history`
- L346 Button · `Show purchase history · pd-open-history`
- L383 h4 · `Prescriptions`
- L385 Button · `Photograph prescription · pd-photograph-rx`
- L396 Button · `Show prescriptions · pd-open-rx`
- L423 Button · `View photo · {pd-rx-photo-${r.id}}`
- L441 h4 · `Copy of this record`
- L446 Button · `Save this patient’s record · pd-download`
- L462 h4 · `Erase this patient`
- L468 Button · `Erase on request · pd-erase`
- L480 Modal · `Prescription photo · pd-rx-photo-modal`
- L486 Button · `Close · pd-rx-photo-close`
- L601 h4 · `Health and personal details`
- L605 select · `pd-sex · pd-sex`
- L613 option · `Not recorded`
- L615 option · `{s}`
- L625 input · `pd-age · pd-age`
- L635 input · `pd-dob · pd-dob`
- L647 input · `pd-age-only`
- L660 input · `pd-address · pd-address`
- L678 input · `pd-allergies · pd-allergies`
- L694 button · `{Remove ${c}}`
- L707 input · `Add a class · pd-class-input`
- L725 option · `{s}`
- L734 input · `pd-conditions · pd-conditions`
- L745 textarea · `pd-notes · pd-notes`
- L755 Button · `Save details · pd-save-details`
- L807 h4 · `Consents`
- L817 select · `pd-consent-how · pd-consent-how`
- L824 option · `verbally`
- L825 option · `in writing`
- L826 option · `on this screen`
- L856 Button · `Withdraw · {consent-${kind}-withdraw}`
- L865 Button · `Record consent · {consent-${kind}-give}`
- L921 Modal · `Erase patient · erase-dialog`
- L922 h4 · `Erase ?`
- L937 select · `erase-basis`
- L943 option · `The patient asked`
- L944 option · `The patient withdrew consent`
- L945 option · `Other`
- L950 input · `erase-confirm · erase-confirm`
- L964 Button · `Cancel`
- L965 Button · `Erase patient · erase-submit`

#### [patients/PatientsView.tsx](../../apps/web/src/patients/PatientsView.tsx) · works · phase 6

- L67 h2 · `Patients`
- L74 Button · `Add patient · patients-add`
- L93 input · `Jane, or 0772… · patients-search`
- L109 button · `patients-row`
- L205 h3 · `New patient`
- L213 input · `np-name · np-name`
- L224 input · `0772 123 456 · np-phone`
- L247 Button · `Save patient · np-save`
- L250 Button · `Cancel`

#### [patients/PrescriptionFlow.tsx](../../apps/web/src/patients/PrescriptionFlow.tsx) · partly · phase 6

- L343 Modal · `Prescription · rx-flow`
- L349 h3 · `Prescription`
- L350 Button · `Close · rx-close`
- L361 input · `rx-file`
- L375 Button · `rx-take`
- L394 button · `{Remove photo ${String(i + 1)}}`
- L419 Button · `Read online · rx-read`
- L427 Button · `Enter by hand · rx-by-hand`
- L459 Button · `Photo`
- L565 h4 · `Medicines`
- L595 Button · `Remove line`
- L607 Button · `Add a medicine · rx-add-item`
- L645 h4 · `Is it a valid prescription? (s.20)`
- L650 input · `rx-tick-indelible`
- L659 input · `rx-tick-signed`
- L673 input · `rx-tick-not-supplied`
- L722 h4 · `Update ’s record?`
- L728 input · `{rx-update-${s.field}}`
- L751 Button · `Keep as manual entry · rx-keep-manual`
- L767 Button · `Confirm and save the prescription · rx-confirm`
- L775 Button · `Cancel (nothing is saved)`
- L800 Button · `Add items to cart · rx-add-to-cart`
- L808 Button · `Done · rx-finish`
- L841 input · `{id} · {testId ?? id}`

#### [patients/RxMatchStep.tsx](../../apps/web/src/patients/RxMatchStep.tsx) · works · phase 6

- L95 h4 · `Match each medicine to a product`
- L123 input · `{rx-match-${String(i)}} · {rx-match-${String(i)}-${c.productId}}`
- L150 select · `{rx-match-unit-${String(i)}}`
- L157 option · `Choose a unit`
- L159 option · `{u.level}`
- L167 Button · `{rx-match-use-${String(i)}}`
- L176 Button · `{rx-match-skip-${String(i)}}`
- L184 Button · `Change`
- L193 Button · `Add confirmed items to cart · rx-match-add`
- L201 Button · `Back`

#### [patients/SellPatientBar.tsx](../../apps/web/src/patients/SellPatientBar.tsx) · partly · phase 3

- L103 input · `Customer`
- L145 Button · `Photograph prescription · pos-photograph-rx`
- L154 Button · `Done`
- L188 Button · `+ Add “ ” as a new patient · pos-patient-new`
- L210 input · `pos-np-name · pos-np-name`
- L222 input · `pos-np-phone · pos-np-phone`
- L231 Button · `Save patient · pos-np-save`
- L240 Button · `Cancel`

#### [phone-count/PhoneCountApp.tsx](../../apps/web/src/phone-count/PhoneCountApp.tsx) · partly · phase 5

- L376 h1 · `DawaTill · Phone count`
- L413 input · `pc-pack · pc-pack-file`
- L429 Input · `pc-counter · pc-counter`
- L441 Input · `e.g. Shelf A, Fridge, Back store · pc-section`
- L449 Button · `Start counting · pc-start`
- L471 Input · `Find the item · pc-search`
- L491 CameraScanButton · `Scan · pc-scan`
- L505 button · `pc-suggestion-product`
- L518 button · `pc-suggestion-nda`
- L538 button · `New item: “ ” · pc-new-item`
- L564 Input · `Name of the item · pc-new-name`
- L576 Button · `Cancel`
- L599 Button · `pc-save`
- L607 h2 · `Counted on this phone`
- L639 Button · `Edit · pc-edit`
- L647 Button · `Delete · pc-delete`
- L664 Button · `Send count · pc-send`
- L682 Button · `Start a new section · pc-new-section`

#### [phone-link/LinkScanner.tsx](../../apps/web/src/phone-link/LinkScanner.tsx) · partly · phase 5


#### [phone-link/PhoneLinkApp.tsx](../../apps/web/src/phone-link/PhoneLinkApp.tsx) · partly · phase 5

- L372 h1 · `DawaTill · Phone link`
- L416 input · `link-photo-input`
- L434 Button · `Photograph invoice page · link-btn-invoice`
- L447 Button · `Photograph pack label · link-btn-pack`
- L460 Button · `Scan barcodes · link-btn-scan`
- L477 h2 · `dynamic`
- L487 Button · `Retake · link-retake`
- L498 Button · `{() => dropPage(p.id)}`
- L508 Button · `link-add-page`
- L521 Button · `link-send`
- L534 Button · `Cancel · link-cancel`
- L568 Input · `Or type the barcode number · link-manual-code`
- L576 Button · `Send · link-manual-send`
- L580 Button · `Done`

#### [phone-link/PhoneLinkButton.tsx](../../apps/web/src/phone-link/PhoneLinkButton.tsx) · partly · phase 5

- L43 Button · `{label} · {testId}`

#### [phone-link/PhoneLinkPanel.tsx](../../apps/web/src/phone-link/PhoneLinkPanel.tsx) · partly · phase 5

- L65 Modal · `{label} · phone-link-panel`
- L68 h3 · `dynamic`
- L69 Button · `Close`
- L85 Button · `Try again`
- L96 Button · `Make a new QR code · phone-link-restart`
- L118 Button · `Retry ending link`
- L169 Button · `End phone scan link · phone-link-disconnect`
- L176 Button · `Done`

#### [phone-link/PhoneLinkWatcher.tsx](../../apps/web/src/phone-link/PhoneLinkWatcher.tsx) · partly · phase 5


#### [pos/CartLineRow.tsx](../../apps/web/src/pos/CartLineRow.tsx) · works · phase 3

- L72 Pill · `Set qty`
- L77 li · `{() => actions.onSelect(idx)}`
- L86 button · `{() => actions.onToggleOpen(line.lineKey)}`
- L128 Pill · `Use new price · cart-line-use-new-price`
- L170 Button · `Cycle unit (Tab)`
- L179 Button · `Disc · cart-line-discount`
- L192 Button · `Decrease quantity`
- L201 Button · `Increase quantity`
- L222 input · `Dose e.g. 1x3x5`
- L231 Pill · `{() => actions.onPreset(line.lineKey, preset.code)}`
- L247 Pill · `{warn-${code}-${String(idx)}}`

#### [pos/CartTotalsBar.tsx](../../apps/web/src/pos/CartTotalsBar.tsx) · works · phase 3

- L35 Button · `exact-cash-btn`
- L46 Button · `open-tender-btn`

#### [pos/NotInYourProducts.tsx](../../apps/web/src/pos/NotInYourProducts.tsx) · works · phase 3

- L48 Button · `Add product · pos-not-in-products-add`

#### [pos/PhoneVoiceSetup.tsx](../../apps/web/src/pos/PhoneVoiceSetup.tsx) · works · phase 3

- L49 Modal · `Voice sale on this phone · phone-voice-setup`
- L51 h3 · `Voice sale on this phone`
- L72 Button · `Turn off · phone-voice-off`
- L76 Button · `Turn on · phone-voice-on`
- L80 Button · `Close · phone-voice-close`

#### [pos/PrintStatusBar.tsx](../../apps/web/src/pos/PrintStatusBar.tsx) · partly · phase 4

- L58 Button · `Show receipt · print-show`
- L62 Button · `Reprint · print-reprint`

#### [pos/RetailPos.tsx](../../apps/web/src/pos/RetailPos.tsx) · partly · phase 3

- L2560 h2 · `Sell`
- L2562 Button · `Voice sale`
- L2624 Button · `shift-zreport-btn`
- L2652 PopoverButton · `Keyboard shortcuts · pos-help-btn`
- L2691 item · `Print setup`
- L2697 item · `Customer (optional)`
- L2704 item · `Scan a barcode photo`
- L2712 item · `Connect phone`
- L2722 item · `Voice sale on this phone`
- L2731 input · `pos-scan-photo-input`
- L2774 select · `print-label-size`
- L2787 option · `None: print dose slips on the receipt`
- L2789 option · `mm labels`
- L2797 input · `blank = write-in line · print-initials`
- L2899 Button · `Dismiss rescan reminder`
- L2930 Button · `Sell from the next batch (FEFO) · unknown-batch-sell`
- L2943 Button · `Cancel · unknown-batch-cancel`
- L2964 Pill · `{parked-cart-${pc.id}}`
- L2993 Input · `{ isAndroidShell() ? 'Search' : isPhone ? 'Scan or type a name…' : 'USB scanner or product name…'…`
- L3051 Button · `No match? Add product`
- L3076 h3 · `Active Cart ( )`
- L3077 Button · `Park · park-cart-btn`
- L3151 Modal · `Shift & Z-Report`
- L3158 h3 · `Shift &amp; Z-Report`
- L3159 Button · `Close`
- L3180 input · `{openingFloatStr}`
- L3188 Button · `Open Shift`
- L3225 input · `{countedCashStr}`
- L3233 Button · `Close Shift`
- L3248 h4 · `Recent Sales`
- L3262 Button · `Refund · sale-refund-btn`
- L3273 Button · `Void · sale-void-btn`

#### [pos/SearchResultsList.tsx](../../apps/web/src/pos/SearchResultsList.tsx) · works · phase 3

- L39 li · `{() => onPick(prod.id)}`
- L77 button · `Suggest alternative`

#### [pos/SellScanControl.tsx](../../apps/web/src/pos/SellScanControl.tsx) · partly · phase 3

- L31 Button · `Scan with camera · scan-camera-btn`
- L51 Button · `pos-phone-link`
- L60 PopoverButton · `Scan options · pos-scan-options`
- L70 button · `{() => { close(true); setDialog('phone'); }}`
- L82 button · `This camera · scan-camera-btn`

#### [pos/TenderDialog.tsx](../../apps/web/src/pos/TenderDialog.tsx) · works · phase 3

- L52 Modal · `Tender Payment`
- L61 h3 · `Tender Payment`
- L62 select · `Cash rounding step`
- L68 option · `Rounding: None`
- L69 option · `Round 50 UGX`
- L70 option · `Round 100 UGX`
- L71 option · `Round 500 UGX`
- L108 Button · `+`
- L116 Button · `Use remaining for mobile money · momo-remaining`
- L133 select · `{p.momoMethod}`
- L138 option · `MTN MoMo`
- L139 option · `Airtel Money`
- L144 input · `{p.momoAmountStr}`
- L154 input · `TXN ID`
- L164 Button · `Add`
- L182 Button · `Remove payment`
- L198 Button · `Cancel (Esc)`
- L201 Button · `Complete Sale · complete-sale-btn`

#### [pos/VoiceOrder.tsx](../../apps/web/src/pos/VoiceOrder.tsx) · works · phase 8

- L280 Modal · `Voice sale`
- L315 Button · `Exit voice`
- L322 Button · `Cancel`
- L335 input · `{(e) => { const file = e.target.files?.[0]; if (file) { set('Installing…'); void install(file) .t…`
- L355 button · `{listening ? 'Stop & review' : 'Start recording'}`
- L383 h2 · `dynamic`
- L403 h2 · `Review order`
- L421 Button · `Put back`
- L456 input · `{'Quantity ' + String(i + 1)}`
- L465 select · `{'Unit ' + String(i + 1)}`
- L472 option · `dynamic`
- L474 option · `{u.level}`
- L479 Button · `{() => { select(edit === i ? -1 : i); search(''); }}`
- L498 Button · `{'Remove line ' + String(i + 1)}`
- L511 input · `Search products`
- L531 button · `· · in stock`
- L564 Button · `{() => void record()}`
- L567 Button · `+ Item`
- L577 Button · `Add to cart`
- L580 Button · `Review payment`
- L601 Button · `Review payment`

#### [print/DirectPrintSetup.tsx](../../apps/web/src/print/DirectPrintSetup.tsx) · hidden · phase 4

- L68 select · `print-receipt-printer`
- L74 option · `Use the Windows print dialog`
- L76 option · `{p}`
- L82 button · `Test receipt · print-test-receipt`
- L93 select · `print-label-printer`
- L99 option · `Use the Windows print dialog`
- L101 option · `{p}`
- L109 select · `print-label-language`
- L115 option · `TSPL (Xprinter XP-365B, TSC, most label printers)`
- L116 option · `ESC/POS`
- L119 button · `Test label · print-test-label`

#### [print/PhonePaperButtons.tsx](../../apps/web/src/print/PhonePaperButtons.tsx) · partly · phase 4

- L49 button · `{${testId}-print}`
- L59 button · `Share as PDF · {${testId}-share}`

#### [print/PhonePrinterSetup.tsx](../../apps/web/src/print/PhonePrinterSetup.tsx) · partly · phase 4

- L59 select · `{${testId}-by}`
- L69 option · `Not connected: show it on screen`
- L70 option · `Bluetooth`
- L71 option · `Wi-Fi or network cable`
- L72 option · `USB cable`
- L77 button · `{${testId}-find}`
- L88 select · `{testId}`
- L94 option · `Choose your printer…`
- L96 option · `{savePhonePrinter(p)}`
- L107 input · `192.168.1.50 · {${testId}-address}`
- L223 h3 · `Receipt printer`
- L228 select · `print-receipt-model`
- L238 option · `Choose your printer…`
- L242 option · `{m.ids[0]}`
- L250 select · `print-paper-width`
- L256 option · `58 mm (narrow roll)`
- L257 option · `80 mm (wide roll)`
- L273 button · `Test receipt · print-test-receipt`
- L286 h3 · `Label printer, if you have one`
- L299 select · `print-label-language`
- L307 option · `TSPL (Xprinter XP-365B, TSC, most label printers)`
- L308 option · `ESC/POS`
- L311 button · `Test label · print-test-label`

#### [print/PrinterModelSetup.tsx](../../apps/web/src/print/PrinterModelSetup.tsx) · partly · phase 4

- L62 select · `print-receipt-model`
- L68 option · `Choose a model…`
- L70 option · `( mm)`
- L79 input · `print-receipt-cols`
- L101 select · `print-receipt-codepage`
- L110 option · `{c}`
- L118 select · `print-receipt-cut`
- L124 option · `Cut (partial)`
- L125 option · `Cut (full)`
- L126 option · `No cutter: tear off by hand`
- L131 select · `print-cash-drawer`
- L137 option · `None`
- L138 option · `Open on a cash sale (pin 2, the usual)`
- L139 option · `Open on a cash sale (pin 5)`
- L144 input · `For example: Open Mon to Sat, 8 am to 8 pm · print-receipt-footer`
- L162 select · `print-label-model`
- L168 option · `Choose a model…`
- L170 option · `{p.id}`
- L175 option · `{unsupported:${l.id}}`
- L183 select · `print-label-dpi`
- L189 option · `203 dpi (most printers)`
- L190 option · `300 dpi`

#### [products/AdjustStockModal.tsx](../../apps/web/src/products/AdjustStockModal.tsx) · works · phase 5

- L170 Input · `{Counted quantity for batch ${b.number}}`
- L194 Input · `{b.batchNo}`
- L204 Input · `{b.expiryDate}`
- L214 Input · `{b.qty}`
- L226 Button · `Remove row`
- L240 Button · `Add found batch`
- L254 select · `{reason}`
- L261 option · `Choose a reason`
- L263 option · `{key}`
- L271 Input · `{note}`
- L283 Button · `dynamic`
- L344 Modal · `{title}`
- L347 h3 · `dynamic`
- L351 Button · `Close`

#### [products/ProductsView.tsx](../../apps/web/src/products/ProductsView.tsx) · partly · phase 5

- L239 item · `Give every product without a barcode one`
- L246 item · `Print stickers for in-store barcodes`
- L253 item · `Print the scan book (A4), in-store barcodes`
- L259 item · `Print the scan book (A4), every product`
- L272 h2 · `Products`
- L281 Button · `count-opening-stock-btn`
- L287 Button · `Add product · quick-add-product-btn`
- L313 Button · `Give barcodes · assign-all-go`
- L321 Button · `Cancel`
- L343 Button · `Print stickers · print-new-stickers`
- L353 Button · `Print the scan book · print-new-scanbook`
- L360 Button · `Dismiss`
- L375 Button · `Try again`
- L385 Input · `Find a product · products-search`
- L397 CameraScanButton · `dynamic`
- L402 PhoneLinkButton · `products-phone-link`
- L406 input · `show-discontinued`
- L426 Button · `No match? Add product`
- L566 item · `Edit product…`
- L569 item · `Adjust stock`
- L581 item · `Make an in-store barcode`
- L587 item · `Print barcode sticker`

#### [products/StockReviewPanel.tsx](../../apps/web/src/products/StockReviewPanel.tsx) · works · phase 5

- L57 h3 · `Stock Review`
- L72 Button · `Review batch`

#### [reading/ReadingSettings.tsx](../../apps/web/src/reading/ReadingSettings.tsx) · partly · phase 5

- L67 h3 · `Reading`
- L76 select · `reading-shop-mode`
- L89 option · `cloud`
- L90 option · `offline`
- L95 select · `reading-device-mode`
- L106 option · `Same as the shop`
- L107 option · `cloud`
- L108 option · `offline`
- L113 select · `reading-device-provider`
- L124 option · `Let DawaTill choose`
- L125 option · `Gemini (Google)`
- L126 option · `DeepSeek`
- L132 input · `reading-device-max`

#### [reading/ReadingToggle.tsx](../../apps/web/src/reading/ReadingToggle.tsx) · partly · phase 5

- L60 button · `{TITLE[m]} · {${testId}-mode-${m}}`
- L78 button · `Make this my default · {${testId}-make-default}`

#### [reading/useReadingFlow.tsx](../../apps/web/src/reading/useReadingFlow.tsx) · partly · phase 5

- L102 Modal · `You are offline · reading-offline-prompt`
- L103 h2 · `You&apos;re offline`
- L109 Button · `Cancel · reading-cancel`
- L112 Button · `Read on this computer · reading-use-offline`
- L125 Modal · `Cloud reading is part of DawaTill Plus · reading-upgrade-prompt`
- L130 h2 · `Cloud reading is part of DawaTill Plus`
- L140 Button · `Cancel · reading-cancel`
- L143 Button · `Read on this computer instead · reading-use-offline`
- L156 Modal · `About cloud reading · reading-notice`
- L157 h2 · `Cloud reading, online`
- L166 button · `Switch this computer to offline reading · reading-notice-offline`
- L176 Button · `Cancel · reading-cancel`
- L179 Button · `OK, use cloud reading · reading-notice-ok`

#### [receiving/BatchMergeNote.tsx](../../apps/web/src/receiving/BatchMergeNote.tsx) · works · phase 5

- L69 button · `Add to the existing batch (keep ) · {grn-line-merge-existing-${id}}`
- L79 button · `Correct this line&apos;s expiry · {grn-line-merge-correct-${id}}`
- L88 button · `Receive as a different batch · {grn-line-merge-separate-${id}}`

#### [receiving/GrnRecordPanel.tsx](../../apps/web/src/receiving/GrnRecordPanel.tsx) · works · phase 5

- L88 button · `Download CSV · grn-record-csv`

#### [receiving/ReceivingView.tsx](../../apps/web/src/receiving/ReceivingView.tsx) · partly · phase 5

- L244 textarea · `Item description`
- L1607 h2 · `Receive stock`
- L1616 input · `grn-csv-input`
- L1627 button · `Upload CSV / XLSX`
- L1641 button · `Try sample invoice · grn-practice-invoice`
- L1660 input · `grn-pdf-input`
- L1671 button · `Upload PDF (T0)`
- L1679 input · `grn-photo-input`
- L1691 button · `Read invoice photo`
- L1698 PhoneLinkButton · `Send invoice photo from phone · grn-phone-link`
- L1706 input · `grn-photo-next-page-input`
- L1718 button · `+ Next page (photo) · grn-photo-next-page`
- L1730 button · `+ New product · grn-new-product-btn`
- L1740 button · `+ Add Line · grn-add-line-btn`
- L1800 select · `{grn-photo-col-${String(ci)}}`
- L1818 option · `{k}`
- L1827 button · `Read again with these columns · grn-photo-columns-apply`
- L1835 button · `Columns are right: remember for this supplier · grn-photo-columns-save`
- L1866 button · `Use scanned batch (replace line ) · grn-scan-use-scanned`
- L1876 button · `Add scanned batch as new line · grn-scan-add-line`
- L1885 button · `Keep line as is · grn-scan-keep`
- L1920 select · `grn-supplier-select`
- L1927 option · `-- Select Supplier --`
- L1929 option · `{s.id}`
- L1934 button · `+ · grn-new-supplier-toggle`
- L1945 input · `Supplier name (TIN optional) · grn-new-supplier-name`
- L1953 button · `Save · grn-new-supplier-save`
- L1967 input · `e.g. INV-2026-0418 · grn-invoice-no`
- L1980 input · `grn-invoice-date`
- L1998 input · `Scan a box with a USB scanner · grn-scan-tick`
- L2020 CameraScanButton · `grn-scan-camera`
- L2026 PhoneLinkButton · `grn-scan-phone`
- L2038 h3 · `dynamic`
- L2045 button · `Cancel`
- L2071 select · `{wizardMap[key] ?? -1}`
- L2082 option · `(None)`
- L2084 option · `Col :`
- L2093 button · `Apply Mapping &amp; Import Row(s) · grn-wizard-apply`
- L2126 input · `{markupPct}`
- L2182 input · `{Verify line ${String(idx + 1)}} · {grn-line-verify-${String(idx)}}`
- L2212 button · `{Undo row-number removal, line ${String(idx + 1)}} · {grn-line-was-undo-${String(idx)}}`
- L2223 select · `{grn-line-product-${String(idx)}}`
- L2251 option · `+ New product…`
- L2253 option · `-- Match Catalogue Product --`
- L2255 option · `{p.id}`
- L2271 button · `{${sg.source === 'nda' ? 'NDA register' : 'Common item'} \u2022 ${String(Math.round(sg.score * 10…`
- L2289 button · `Suggest names from the NDA register · {grn-line-suggest-${String(idx)}}`
- L2312 select · `{grn-line-unit-${String(idx)}}`
- L2321 option · `Unit: ( base)`
- L2344 input · `{line.packText}`
- L2359 input · `{line.noBatchOnInvoice ? 'From the pack' : 'Batch No'} · {grn-line-batch-${String(idx)}}`
- L2389 input · `{grn-line-nobatch-${String(idx)}}`
- L2412 input · `{line.noExpiry ? 'No expiry' : 'YYYY-MM-DD or MM/YY'} · {grn-line-expiry-${String(idx)}}`
- L2436 PackPhotoButton · `Photo · {grn-photo-${String(idx)}}`
- L2492 input · `{grn-line-noexpiry-${String(idx)}}`
- L2508 input · `Invoiced qty · {grn-line-qty-${String(idx)}}`
- L2521 input · `Received qty`
- L2533 input · `Free qty · {grn-line-free-${String(idx)}}`
- L2548 select · `{line.discrepancyReason ?? ''}`
- L2559 option · `Discrepancy reason...`
- L2560 option · `Short delivery`
- L2561 option · `Damaged`
- L2562 option · `Wrong item`
- L2563 option · `Over delivery`
- L2568 input · `{grn-line-cost-${String(idx)}}`
- L2601 input · `{(e) => setAcceptedSellPrices((prev) => ({ ...prev, [rowKey]: e.target.checked ? suggestedSell : …`
- L2615 button · `✕`
- L2685 input · `capture-kit-consent`
- L2696 select · `Capture source kind · capture-kit-source-kind`
- L2705 option · `Invoice`
- L2706 option · `Pack Photo`
- L2708 button · `Export Bundle · capture-kit-export-btn`
- L2720 button · `grn-post-btn`
- L2736 h3 · `Recent Posted GRNs`

#### [reports/ReportChartView.tsx](../../apps/web/src/reports/ReportChartView.tsx) · works · phase 6

- L166 rect · `{() => setSelected(i)}`
- L243 h3 · `{headingId}`

#### [reports/ReportsView.tsx](../../apps/web/src/reports/ReportsView.tsx) · partly · phase 6

- L73 item · `Today`
- L74 item · `Yesterday`
- L75 item · `Last 7 days`
- L76 item · `Last 30 days`
- L78 item · `Last 90 days`
- L80 item · `This month`
- L83 item · `Last month`
- L87 item · `Last 12 months`
- L92 button · `{rpt-preset-${p.id}}`
- L142 h4 · `dynamic`
- L210 button · `Show all rows`
- L413 h2 · `Reports`
- L425 button · `{rpt-pick-${r.kind}}`
- L450 button · `Table`
- L458 button · `Chart`
- L474 select · `{salesMetric}`
- L480 option · `{option}`
- L490 select · `{trendStyle}`
- L495 option · `Line`
- L496 option · `Columns`
- L504 input · `rpt-from`
- L515 input · `rpt-to`
- L536 input · `rpt-day`
- L558 select · `rpt-groupby`
- L564 option · `Day`
- L565 option · `Product`
- L566 option · `Category`
- L567 option · `Staff member`
- L568 option · `Channel`
- L575 select · `rpt-channel`
- L581 option · `Retail and wholesale`
- L582 option · `Retail only`
- L583 option · `Wholesale only`
- L590 select · `rpt-valuation-group`
- L596 option · `Category`
- L597 option · `Product`
- L604 select · `rpt-horizon`
- L611 option · `months`
- L622 button · `Pin to Dashboard`
- L631 button · `Refresh · rpt-refresh`
- L639 button · `rpt-export-xlsx`
- L648 button · `rpt-export-pdf`
- L695 h3 · `dynamic`

#### [setup/SetupTemplatePanel.tsx](../../apps/web/src/setup/SetupTemplatePanel.tsx) · partly · phase 7

- L87 h3 · `Setup template`
- L95 button · `Save setup template · setup-export`
- L106 input · `setup-import`
- L147 button · `Load it · setup-apply`
- L156 button · `Cancel`

#### [spikes/SpikeHarness.tsx](../../apps/web/src/spikes/SpikeHarness.tsx) · hidden · phase 10


#### [start-over/StartOverView.tsx](../../apps/web/src/start-over/StartOverView.tsx) · partly · phase 7

- L49 h3 · `Data`
- L52 Button · `Leave this pharmacy and erase this device…`
- L65 Button · `Start over…`
- L127 Modal · `Start over`
- L130 h3 · `Start over`
- L131 Button · `Close`
- L139 input · `start-over-mode`
- L149 input · `start-over-mode`
- L160 h4 · `Save a backup`
- L166 Button · `Back up now to a file`
- L186 input · `Confirm saved backup file`
- L210 input · `{(e) => setSkipBackup(e.target.checked)}`
- L238 h4 · `Confirm`
- L247 Input · `{typedName}`
- L256 Input · `{pin}`
- L267 Button · `Erase and start over`
- L325 h1 · `dynamic`
- L334 Button · `{() => window.location.reload()}`

#### [stock/CountLineFields.tsx](../../apps/web/src/stock/CountLineFields.tsx) · works · phase 5

- L80 Input · `oc-qty · oc-qty`
- L93 select · `oc-unit · oc-unit`
- L101 option · `{u.level}`
- L111 Input · `{values.noExpiry ? 'No expiry' : '06/2028'} · oc-expiry`
- L133 input · `oc-no-expiry`
- L147 Input · `{autoBatchAllowed ? 'None on pack: automatic' : 'From the pack'} · oc-batch`
- L173 Input · `oc-cost · oc-cost`

#### [stock/OpeningCountView.tsx](../../apps/web/src/stock/OpeningCountView.tsx) · works · phase 5

- L631 h2 · `Count opening stock`
- L639 Button · `Finish section · oc-finish-section`
- L649 Button · `Back to products · oc-close`
- L677 Input · `e.g. Shelf A, Fridge, Back store · oc-label`
- L688 Button · `Start counting · oc-start`
- L703 Button · `Resume · {oc-resume-${s.id}}`
- L750 item · `Switch to another section`
- L765 Input · `Find the item · oc-search`
- L802 CameraScanButton · `dynamic`
- L812 PhoneLinkButton · `oc-phone-link`
- L815 PackPhotoButton · `Photo of the pack · oc-photo`
- L902 Button · `Create “ ” · oc-create-typed`
- L940 Button · `Pick another item`
- L968 PackPhotoButton · `oc-photo`
- L998 Button · `(Enter) · oc-save`
- L1007 h3 · `This section`
- L1040 Button · `Edit · oc-edit`
- L1049 Button · `Delete · oc-delete`

#### [stock/PhoneCountExport.tsx](../../apps/web/src/stock/PhoneCountExport.tsx) · partly · phase 5

- L83 h3 · `Count with phones`
- L90 Button · `Close · pc-export-close`
- L110 Button · `Save count pack · pc-export-save`
- L120 Button · `Share to a nearby phone… · pc-export-share`

#### [stock/PhoneCountImport.tsx](../../apps/web/src/stock/PhoneCountImport.tsx) · partly · phase 5

- L237 h3 · `Import a phone count`
- L243 Button · `Close · pc-import-close`
- L256 input · `pc-import-file`
- L285 input · `{Accept ${name}} · pc-import-accept`
- L305 select · `Counted in · pc-import-unit`
- L314 option · `Pick a unit`
- L316 option · `{u.level}`
- L352 Button · `Create this product… · pc-import-create`
- L371 Button · `Import line · pc-import-go`
- L406 Button · `{() => { setResult(null); if (result.finished) setFile(null); }}`

#### [stock/PhoneCountLauncher.tsx](../../apps/web/src/stock/PhoneCountLauncher.tsx) · partly · phase 5

- L25 Button · `Count with phones · pc-open-export`
- L32 Button · `Import a phone count · pc-open-import`

#### [sync/CloudWipeBanner.tsx](../../apps/web/src/sync/CloudWipeBanner.tsx) · works · phase 2

- L23 Button · `Cancel · cloud-wipe-cancel`
- L80 Modal · `Cancel deleting the cloud copy · cancel-wipe-panel`
- L95 input · `Owner PIN · cancel-wipe-pin`
- L111 Button · `Keep the cloud copy · cancel-wipe-confirm`
- L120 Button · `Close`

#### [sync/DevicesView.tsx](../../apps/web/src/sync/DevicesView.tsx) · partly · phase 2

- L259 h2 · `Devices &amp; sync`
- L273 h3 · `This device`
- L286 Button · `Sync now · sync-now`
- L306 Button · `Retire this device · retire-device`
- L316 Button · `Change the sync key · change-sync-key`
- L354 Button · `Done, the key was changed · sync-contested-dismiss`
- L370 h3 · `Needs attention`
- L385 h3 · `Devices on this licence ( of seats)`
- L389 Button · `Add a phone or another computer · add-device`
- L424 Button · `Cancel`
- L444 Button · `Remove this device · {remove-device-${r.deviceId}}`
- L688 Modal · `Add a phone or another computer · add-device-panel`
- L722 Button · `Show a new code`
- L773 textarea · `Link to add a device · add-device-link`
- L790 Button · `Close · add-device-close`

#### [sync/FreshStartScreens.tsx](../../apps/web/src/sync/FreshStartScreens.tsx) · works · phase 2

- L15 h2 · `Scan the pharmacy&rsquo;s code`
- L22 Button · `Use this device on its own · await-join-alone`
- L42 h2 · `Setting up as a new device did not finish`
- L48 Button · `Try again`
- L62 h2 · `DawaTill could not open its keys`
- L74 Button · `Try again`

#### [sync/JoinLinkScreens.tsx](../../apps/web/src/sync/JoinLinkScreens.tsx) · partly · phase 2

- L18 h2 · `This link is incomplete`
- L24 Input · `The whole link · join-link-paste`
- L41 Button · `Join · join-link-paste-go`
- L62 Button · `Use this device on its own · join-link-alone`

#### [sync/JoinRefusal.tsx](../../apps/web/src/sync/JoinRefusal.tsx) · works · phase 2

- L28 Button · `Erase this device and join`
- L38 Button · `Yes, erase this device · join-erase-confirm`
- L53 Button · `OK · join-refused-ok`

#### [sync/KeyRestoredBanner.tsx](../../apps/web/src/sync/KeyRestoredBanner.tsx) · works · phase 2

- L30 Button · `Seen · key-restored-seen`

#### [sync/PhoneJoin.tsx](../../apps/web/src/sync/PhoneJoin.tsx) · works · phase 2

- L38 h1 · `Connect to your pharmacy`
- L130 Button · `Discard unused network code`
- L144 h3 · `This phone has its own practice data`
- L152 Input · `Type RESET · phone-reset-word`
- L159 Button · `Erase this test phone`
- L166 Button · `Keep my data`
- L179 h2 · `Join ?`
- L185 Button · `Join pharmacy · phone-confirm-join`
- L192 Button · `Cancel`
- L215 Button · `Scan join code · phone-scan`
- L228 Button · `phone-paste`
- L247 Input · `Join link · phone-link`
- L256 Button · `Check link · phone-check`
- L266 Button · `Use this phone on its own · phone-alone`

#### [sync/RemovalRequestBanner.tsx](../../apps/web/src/sync/RemovalRequestBanner.tsx) · works · phase 2

- L31 Button · `Cancel · removal-request-cancel`
- L103 Modal · `Cancel the removal · cancel-removal-panel`
- L118 input · `Owner PIN · cancel-removal-pin`
- L134 Button · `Cancel the removal · cancel-removal-confirm`
- L143 Button · `Close`

#### [sync/RemoveDeviceModal.tsx](../../apps/web/src/sync/RemoveDeviceModal.tsx) · works · phase 2

- L130 Modal · `Change the sync key · change-key-panel`
- L138 h3 · `Change the sync key`
- L159 Button · `change-key-confirm`
- L168 Button · `{onClose}`
- L179 input · `Owner PIN · remove-device-pin`
- L339 Modal · `Remove this device · remove-device-panel`
- L341 h3 · `Remove`
- L366 input · `remove-reason · {remove-reason-${r}}`
- L396 Button · `remove-device-confirm`
- L418 Button · `remove-device-next`
- L426 Button · `remove-device-close`
- L498 Modal · `{title} · retire-device-panel`
- L506 h3 · `dynamic`
- L519 Input · `{typed}`
- L533 Button · `retire-device-confirm`
- L541 Button · `Cancel`

#### [sync/RemovedGate.tsx](../../apps/web/src/sync/RemovedGate.tsx) · works · phase 2

- L40 h2 · `dynamic`
- L108 Button · `Back up this device to a file`
- L112 Modal · `Back up this device`
- L116 Button · `Save backup file`
- L157 Input · `{pin}`
- L164 Button · `Continue`
- L171 Button · `Close`
- L195 Button · `Set up as a new device · fresh-start-open`
- L199 Modal · `Set up as a new device · fresh-start-confirm`
- L201 h2 · `Set up as a new device`
- L214 Input · `fresh-start-input`
- L224 Button · `Cancel · fresh-start-cancel`
- L234 Button · `Clear and set up · fresh-start-go`

#### [sync/SyncChip.tsx](../../apps/web/src/sync/SyncChip.tsx) · works · phase 2

- L17 StatusDot · `{d.label} · sync-chip`

#### [sync/SyncProvider.tsx](../../apps/web/src/sync/SyncProvider.tsx) · works · phase 2

- L310 h1 · `Getting &rsquo;s data`
- L337 Button · `Try again now`

#### [sync/lan/LocalNetworkCard.tsx](../../apps/web/src/sync/lan/LocalNetworkCard.tsx) · partly · phase 2

- L28 h3 · `Local network`
- L57 Button · `Try again · lan-firewall-retry`
- L78 Button · `Start the local network afresh · lan-start-afresh`
- L107 textarea · `Link to the local network · lan-link`
- L116 Button · `Copy · lan-copy-link`
- L132 Button · `lan-hub-switch`
- L147 select · `lan-tills-per-address`
- L160 option · `{n}`
- L179 Button · `Stop using this PC · lan-forget-hub`
- L192 Button · `Scan the code on the PC · lan-scan`
- L210 input · `Local network link`
- L218 Button · `Connect to PC`

#### [ui/AppearanceMenu.tsx](../../apps/web/src/ui/AppearanceMenu.tsx) · works · phase 1

- L15 item · `System`
- L16 item · `Light`
- L17 item · `Dark`
- L20 item · `Auto`
- L21 item · `On`
- L22 item · `Off`
- L41 button · `{${testId}-${o.id}}`
- L103 Button · `Appearance · appearance-btn`

#### [ui/CameraScanner.tsx](../../apps/web/src/ui/CameraScanner.tsx) · partly · phase 3

- L210 Modal · `{title} · camera-scanner`
- L213 h3 · `dynamic`
- L214 Button · `Close camera`
- L246 input · `camera-file`
- L289 Button · `{label} · {testId}`

#### [ui/Icon.tsx](../../apps/web/src/ui/Icon.tsx) · works · phase 1


#### [ui/InfoTip.tsx](../../apps/web/src/ui/InfoTip.tsx) · works · phase 1

- L19 PopoverButton · `{label}`

#### [ui/Popover.tsx](../../apps/web/src/ui/Popover.tsx) · works · phase 1

- L81 Button · `{label} · {testId}`
- L139 PopoverButton · `{label}`
- L149 button · `{e.testId}`

#### [ui/Shell.tsx](../../apps/web/src/ui/Shell.tsx) · works · phase 1

- L18 button · `{item.ariaLabel ?? item.label} · {item.testId}`
- L49 PopoverButton · `More · nav-more`
- L61 button · `{it.testId}`
- L103 NavButton · `dynamic`
- L108 MoreMenu · `{value}`
- L132 NavButton · `dynamic`
- L135 MoreMenu · `{value}`
- L162 button · `{label} · {testId}`

#### [ui/components.tsx](../../apps/web/src/ui/components.tsx) · works · phase 1

- L90 button · `{it.ariaLabel} · {it.testId}`
- L132 button · `dynamic`
- L165 button · `dynamic`
- L231 input · `dynamic`

#### [updates/UpdatePanel.tsx](../../apps/web/src/updates/UpdatePanel.tsx) · hidden · phase 9

- L106 h3 · `Updates`
- L118 Button · `update-check`
- L129 input · `update-notify`
- L172 Button · `Update now · update-now`
- L183 Button · `Yes, back up and update · update-confirm`
- L191 Button · `Not now · update-cancel`

#### [wholesale/CustomersPanel.tsx](../../apps/web/src/wholesale/CustomersPanel.tsx) · works · phase 6

- L172 h3 · `dynamic`
- L173 input · `Business name * · ws-cust-name`
- L181 select · `ws-cust-type`
- L188 option · `{t}`
- L193 input · `Contact person`
- L199 input · `Phone`
- L205 input · `Route / area`
- L212 input · `Delivery address`
- L221 input · `TIN · ws-cust-tin`
- L228 input · `Licence no. · ws-cust-licence`
- L235 input · `Licence expiry`
- L245 select · `ws-cust-pricelist`
- L251 option · `No price list (product prices)`
- L253 option · `{p.id}`
- L258 input · `Credit limit (UGX, blank = none) · ws-cust-credit-limit`
- L267 select · `{form.termsDays}`
- L273 option · `{d}`
- L278 input · `Min shelf life (months) · ws-cust-min-shelf`
- L299 button · `Save customer · ws-cust-save`
- L308 button · `Cancel`
- L319 h3 · `Customers ( )`
- L324 button · `{() => edit(c)}`

#### [wholesale/DocumentPreview.tsx](../../apps/web/src/wholesale/DocumentPreview.tsx) · partly · phase 4

- L177 button · `Invoice · ws-doc-tab-invoice`
- L185 button · `Delivery note · ws-doc-tab-delivery`
- L205 button · `Print · ws-doc-print`
- L214 button · `ws-doc-close`
- L235 h3 · `dynamic`

#### [wholesale/InvoiceBuilder.tsx](../../apps/web/src/wholesale/InvoiceBuilder.tsx) · works · phase 6

- L182 item · `Wholesale draft`
- L665 select · `ws-customer-select`
- L671 option · `Walk-in (cash)`
- L673 option · `{c.id}`
- L692 button · `Repeat last order · ws-repeat-last`
- L705 input · `Type product, Enter to add · e.g. 5*amox (cartons/boxes by default) · ws-search-input`
- L736 button · `{() => addProduct(h, parseQtyPrefixedSearch(query).qty)}`
- L832 input · `{Reason for sending stock with < ${String(minShelf)} months} · ws-short-reason`
- L844 select · `{item.unitLevel}`
- L850 option · `{u.level}`
- L857 input · `ws-qty-input`
- L866 input · `ws-price-input`
- L882 input · `ws-discount-input`
- L892 button · `Remove item`
- L926 input · `ws-ack-warn`
- L936 input · `Reason (logged: compliance.logOverrides is on)`
- L966 input · `{label} · {ws-signed-${k}}`
- L990 input · `ws-pay-mode · {ws-pay-${m}}`
- L1001 select · `ws-pay-method`
- L1007 option · `Cash`
- L1008 option · `MTN MoMo`
- L1009 option · `Airtel Money`
- L1010 option · `Card`
- L1014 input · `Amount paid now · ws-part-paid`
- L1028 input · `Payment ref`
- L1040 input · `ws-due-date`
- L1066 button · `Manager PIN · ws-credit-pin-btn`
- L1100 button · `Issue invoice + delivery note (Ctrl+Enter) · ws-issue-btn`

#### [wholesale/PriceListsPanel.tsx](../../apps/web/src/wholesale/PriceListsPanel.tsx) · works · phase 6

- L121 input · `New price list name · ws-pl-name`
- L128 select · `{kind}`
- L133 option · `Wholesale`
- L134 option · `Contract`
- L135 option · `Retail`
- L137 button · `Create · ws-pl-create`
- L145 select · `ws-pl-select`
- L151 option · `Select a price list…`
- L153 option · `( )`
- L162 h3 · `Add / change a quantity break`
- L165 button · `×`
- L177 input · `Search product · ws-pl-search`
- L188 button · `ws-pl-hit`
- L206 select · `{unitLevel}`
- L213 option · `{u.level}`
- L218 input · `Min qty · ws-pl-minqty`
- L227 input · `Price (UGX) · ws-pl-price`
- L236 button · `Save break · ws-pl-add`
- L274 button · `remove`

#### [wholesale/ReceivablesPanel.tsx](../../apps/web/src/wholesale/ReceivablesPanel.tsx) · works · phase 6

- L167 select · `ws-recv-customer`
- L173 option · `Select…`
- L175 option · `{c.id}`
- L191 h3 · `Open invoices`
- L207 button · `View / print · ws-recv-view`
- L227 input · `Amount received · ws-pay-amount`
- L236 select · `ws-pay-method`
- L242 option · `Cash`
- L243 option · `MTN MoMo`
- L244 option · `Airtel Money`
- L245 option · `Card`
- L247 input · `Reference`
- L253 button · `Receive payment (oldest invoice first) · ws-pay-submit`
- L274 h3 · `Statement`
- L302 button · `View / print · ws-stmt-view`

#### [wholesale/RecentInvoices.tsx](../../apps/web/src/wholesale/RecentInvoices.tsx) · works · phase 6

- L44 h3 · `Recent invoices`
- L62 button · `View / print · ws-recent-view`

#### [wholesale/ReturnsPanel.tsx](../../apps/web/src/wholesale/ReturnsPanel.tsx) · works · phase 6

- L320 select · `ws-ret-customer`
- L329 option · `Select…`
- L330 option · `Walk-in`
- L332 option · `{c.id}`
- L340 select · `ws-ret-invoice`
- L346 option · `Select…`
- L348 option · `·`
- L383 input · `ws-ret-qty`
- L400 input · `Return reason (required) · ws-ret-reason`
- L412 select · `What to do with the part the invoice no longer owes · ws-ret-excess`
- L419 option · `Pay back any excess`
- L420 option · `Keep any excess as account credit`
- L424 select · `How to pay back · ws-ret-method`
- L432 option · `{v}`
- L438 button · `Post return to quarantine · ws-ret-submit`
- L474 h3 · `Quarantine (awaiting inspection)`
- L483 button · `Release to stock · ws-q-release`
- L491 button · `Write off`

#### [wholesale/SettingsPanel.tsx](../../apps/web/src/wholesale/SettingsPanel.tsx) · works · phase 6

- L69 h3 · `Buyer licence checks`
- L71 button · `Compliance mode preset · ws-preset-on`
- L79 button · `Turn all off · ws-preset-off`
- L98 select · `{ws-set-licence-${key}}`
- L104 option · `Off`
- L105 option · `Warn`
- L106 option · `Require`
- L113 h3 · `Signed orders (Class A / B / C-II)`
- L118 select · `ws-set-signed-order`
- L124 option · `Off`
- L125 option · `Follow up within 24 h`
- L126 option · `Require before completing`
- L130 h3 · `Credit and stock guards`
- L134 select · `ws-set-credit-mode`
- L140 option · `Manager PIN override`
- L141 option · `Warn only`
- L142 option · `Block`
- L149 select · `ws-set-return-excess`
- L155 option · `Pay the excess back (default)`
- L156 option · `Keep the excess as account credit`
- L163 input · `ws-set-shelf`
- L179 input · `ws-set-margin`
- L197 h3 · `Selling at the till`
- L200 select · `ws-set-sale-unit`
- L206 option · `The strip (default)`
- L207 option · `The whole pack`
- L208 option · `One tablet or capsule`
- L218 h3 · `Receiving`
- L220 input · `ws-set-auto-batch`
- L236 h3 · `Override logging`
- L238 input · `ws-set-log-overrides`

#### [wholesale/WholesaleDesk.tsx](../../apps/web/src/wholesale/WholesaleDesk.tsx) · works · phase 6

- L137 h2 · `Wholesale Desk`
- L147 button · `{ws-tab-${id}}`
