# DawaTill on Android

## Voice sale in review

Phase 8, moved forward at Edwin's request. On Sell, open **More actions**, then **Voice sale on this
phone** and **Turn on**. The app tries the engine first and says how long a short order takes. After
that **Voice sale** shows on Sell as on the computer. It is off until an owner turns it on, and each
phone has its own switch.

It is the same engine as on Windows, built into the app, with the same checks against stock. It reads in
the pauses while the person still speaks, so less is left to do after **Stop & review**. It works
offline and keeps no recordings. It needs a 64-bit phone with at least 3 GB of memory; other phones
say why not. On phones with 4 GB or more it uses about 90 MB more memory and reads faster: 2.6 instead of
10.3 seconds for a short order in the emulator. See [ADR-043](../adr/043-android-voice-sale.md).

The emulator turns it on with the network off, refuses and then allows the microphone, and puts a
computer-spoken order in the cart and sells it. It also ends the engine between two orders and in the
middle of one, and makes it hang: the till goes on, says so, and reads the next order. A second order
that is spoken while the engine reads the first one is heard too. The emulator
has an Intel processor and no microphone. The engine for phones (ARM) starts in the app in an emulator
that translates it, and the same code with the same settings reads an order on an ARM server. **No
real phone has run it yet**, and real speech and the time an order takes there are not measured.

## Phase 4 in review

**Printing.** On Sell, open **More actions**, then **Print setup**. It asks three things:

1. **Which printer do you have?** A small Bluetooth printer, Xprinter 58 mm, Xprinter 80 mm, Epson
   80 mm, Rongta or Gprinter 80 mm, or another printer.
2. **Paper width**: 58 or 80 mm.
3. **How is it connected?** Bluetooth lists the printers paired in the phone's own settings. For Wi-Fi
   or a network cable, type the printer's address. For a USB cable, plug it in with an OTG adapter.
   Android then asks at the first print, and again each time the printer was switched off or unplugged.

**Test receipt** and **Test label** never open the drawer. Characters per line, cutter, drawer, footer
and label settings are under **More printer settings**. Labels are TSPL or ESC/POS, at 203 or 300 dpi.

Each job is sent once. If the printer is off or stops, the sale stays as it is, the receipt shows on
screen with the reason, and only **Reprint** prints it again: recorded, with the drawer shut. See
[ADR-042](../adr/042-android-printing.md).

**Print** and **Share as PDF** work for the scan book, wholesale documents and reports through
Android's own screens. The recovery-key sheet has **Print** only.

The emulator prints to a pretend network, Bluetooth and USB printer, turns them off or pulls the
cable, breaks the connection after the first bytes, prints 37 stickers, and takes a two-page scan book, a
wholesale invoice and a report to Android's print or sharing screen. Printing the recovery-key sheet
is covered by unit tests only. No real printer has been tested. Next is phase 5, receiving, products
and stock.

## Older phones in review

The app installs on Android 7 and later, on 64-bit and 32-bit phones. The page runs in the phone's
**Android System WebView**, which the Play Store updates separately, so its version matters more
than Android's:

| Android System WebView | What the app does |
|---|---|
| 97 or later | Opens with no warning. All parts of the app can run |
| 83 to 96 | Sells, and reads supplier PDFs. It cannot read barcodes with the camera (the app says so when it opens) or an invoice photo offline |
| Below 83 | Does not open. The app explains how to update WebView |

Checked in the emulator on every pull request that touches the app:

| Android | WebView | Phone type | Check |
|---|---|---|---|
| 16 (API 36) | 162, as new as the Play Store's | 64-bit Intel | Sign in, sale, receipt, printer, A4 page, barcode photo, typed barcode, supplier PDF |
| 15 (API 35) | its own | 64-bit Intel | The full run: sale, restart, rotation, supplier PDF, pairing, sync |
| 11 (API 30) | 83, its own | ARM, 32-bit and 64-bit: the phone APK itself | Warning, sign in, sale, receipt, typed barcode, supplier PDF |
| 7 (API 24) | 52, its own | 32-bit Intel | The "update" message |
| 7 (API 24) | 101 | 32-bit Intel | Sign in, sale, receipt, barcode photo, typed barcode, supplier PDF |

"Typed barcode" is the key presses a paired scanner sends, not a real scanner. Android 8 to 10,
12 to 14 and 17 are allowed but not checked. The ARM code runs in an emulator that translates it, not on a
real ARM processor. ARM on Android 7 is not checked. WebView stops at version 119 on Android 7 and
at 138 on Android 8 and 9. Reading an invoice photo offline is not checked on an older phone. The
oldest versions look more cramped, because they ignore some of the spacing.

The page for the APK is built for Chrome 83: `scripts/lib/old-webview-css.mjs` rewrites the
stylesheet and `apps/web/src/old-webview.ts` adds what the browser lacks. The PDF reader's ordinary
build needs a newer browser than most phones have, so the APK holds its build for older ones. Other
builds do not change. Raising the oldest version is Edwin's decision.

## Phase 3 in review

**Sell** keeps the shared register, stock checks, approvals and shift ledger. On Android,
pair a keyboard-mode scanner in system settings, use **Scan with camera** or open **More
actions** to use a photo or **Connect phone**. In **Pay**, **Use remaining for mobile money**
fills the balance. Confirm approvals with the button. **Share as PDF** sends the receipt
and any tear-off slips to the Android chooser. **Reprint** records the existing audit event
and reopens the same preview without a drawer command.

Use practice sales only. Check camera focus and Bluetooth scanner timing on real hardware.
Voice Sale stays gated for phase 8.

## Phase 2 in review

The phone can join before the first catalogue or test licence is created. On a fresh phone,
choose **Scan join code** or **Paste join link**. On the desktop, open **Devices & sync** and
**Add a phone or another computer**. Keep the desktop online and its code open until it lists
the phone. Confirm the pharmacy on the phone, tap **Get my licence**, accept the agreement and
wait for the users. Choose your name and use your password to set a separate PIN.

A phone already set up on its own must not upload an unrelated ledger. On a standalone TEST
phone, the owner can scan under **Devices & sync**, save anything needed first, then explicitly
confirm a phone-only reset and rescan. Never erase a shared device to join. For an existing
pharmacy on the same Wi-Fi, use the second code under **Local network** after pairing.

The TEST app is for practice data with a TEST desktop on the staging relay. The live Worker
remains off. The x86 emulator uses a separate local relay. No schema, operation or protocol
changes. Next is phase 3, selling on the phone.

## Phase 1 in review

The secure storage and shell branch builds on #317. It adds Android Keystore storage,
native Back and keyboard handling, early draft saves and TEST import examples. The emulator
scenario now rotates the screen, restarts the app with an unpaid cart and completes the sale.
The next phase is pharmacy pairing and sync. Production distribution stays undecided.

## Phase 0 in review

The starting point is the Android TEST shell in #307 at `94a94d9` with
`dev/phase-1` at `0f28506`. See [the decision](../adr/041-android-app.md) and
[the inventory](PARITY.md). [The brief](BRIEF.md) and [working agreements](RULES.md)
record the original project background. Recheck the current code and CI before each phase.

The phone artifact covers 64-bit and 32-bit ARM. A separate emulator job exercises a fresh
x86_64 install. Passing that test covers one synthetic checkout. Camera, storage, offline
restart, sync, performance and physical printing still need their own checks.

## Roadmap

0. **Inventory and base.** Start your branch from PR #307's branch and merge today's
   `dev/phase-1` into it (one conflict expected, in `apps/web/src/pos/RetailPos.tsx`; keep both
   sides' behaviour). Commit the brief as `docs/android/BRIEF.md`, and the sections "How you work",
   "Hard rules" and "Stop and ask Edwin" of this prompt, word for word, as `docs/android/RULES.md`,
   so later tasks follow the same rules. Build `docs/android/PARITY.md`
   from the code, not from the brief: every screen, menu item, button, setting, role rule and
   experiment flag in the Windows and Chrome app, each with its file path, its Android status
   (works, partly, missing, hidden) and the phase that will cover it. Check the content security
   policy blocker described in the brief (§2) and fix it for TEST builds only. Write
   `docs/adr/0NN-android-app.md` (next free number) for the approach. Add the Android emulator
   workflow (install, open, sign in with test data, make a sale). Ends with an APK.
1. **Secure storage and the Android shell.** Android Keystore backend for the shell's secret store
   (the same names as `secrets.rs`) and for the mail password; no plain-storage fallback outside TEST
   builds; data extraction rules; per-platform Tauri capabilities; native confirmation before
   erasing; back button, rotation, and a cart that survives the app being killed.
2. **Join one pharmacy and sync.** **Scan join code** on the first screen and on **Devices &
   sync**, through the existing join path (ADR-025 §6). Activation, Get my licence, first sync
   progress, setting a PIN on the phone, sync status, conflicts, device removal and key change,
   joining a PC's local-network hub. Test against the staging Worker and the local Worker the
   existing sync tests use, including a join in the emulator. Measure the first sync and a replay on
   a low-memory phone profile.
3. **Selling on the phone.** Camera scanning in the app, Bluetooth barcode scanners, the whole Sell
   screen, tender, shifts, approvals, void and refund, receipts on screen with share as PDF, reprint
   that never opens the cash drawer.
4. **Printing.** Bluetooth, network (port 9100) and USB receipt and label printers through
   `packages/print` (ESC/POS, TSPL 300 dpi), printer presets, **Test receipt** and **Test label**,
   barcode stickers, and PDF plus Android's print and share screens for A4 documents and the
   recovery-key sheet. Bring back every Print button #307 hid.
5. **Receiving, products and stock.** Invoice photos from the camera and files, offline reading and
   cloud reading (including Max where the server allows it), PDF and spreadsheet supplier files
   (parsed in a worker), pack photos, Quick Add, product edit, barcodes, stock adjust, stock review,
   opening count, phone count, write-offs, expiry banner and review. Measure offline reading time
   and memory on a phone profile.
6. **Patients, wholesale, reports, dashboard, alerts, users and audit.** Files saved to
   `Downloads/DawaTill` or shared; patient contact links; prescription photo reading stays off;
   wholesale documents as PDF; mail alerts with the password in the Keystore.
7. **Backups, move-in, start over and licence.** Drive backup (keep the current sign-in working),
   file backups and restore, recovery key, move in from another system, setup template, start over,
   activation request and licence install, data export.
8. **Voice Sale.** Shared matching code only, the engine as the brief §9 says, behind an Android
   switch that is off by default, microphone asked for only on use, timings from the emulator as a
   lower bound, and steps for Edwin to time it on his phone.
9. **Distribution and updates.** An ADR with the options for distribution, per-brand apps and
   Android in-app updates, then stop for Edwin's decision. After his decision, build it with a
   release workflow that runs only when Edwin starts it, using signing keys from a GitHub
   Environment he sets up. You don't run it.
10. **Hardening and speed.** Search under 50 ms at p95 and a scan adding a line under 100 ms on the
    20k-product test catalogue on a phone profile, cold start, memory, battery, APK size (OCR models
    downloaded on first use with a checksum, if Edwin agrees), oldest supported Android and WebView
    versions, 32-bit and 64-bit ARM, accessibility, and a full parity check against
    `docs/android/PARITY.md`.
