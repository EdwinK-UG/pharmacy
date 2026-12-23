# ADR-042 · Printing from the Android app

- **Status:** Proposed (Android phase 4, TEST builds only)
- **PLAN references:** §4 (printing), §4.1 and §4.3 (background print queue)

## Context

The Android WebView has no print dialog and the phone has no Windows spooler, so the phone app
showed receipts and labels on screen only (ADR-041). Pharmacies use small Bluetooth receipt
printers, network receipt printers and TSPL label printers. `@dawa/print` already makes the bytes
for all of them.

A phone loses its printer more often than a till does: it walks out of range, Wi-Fi drops, the
paper runs out. A job that stops half way must not print, charge or open the drawer twice.

## Decision

1. **The bytes stay shared.** Receipts, labels and stickers come from `RawBytesTransport` in
   `@dawa/print`, as on Windows. Only the way to the printer is new. Print settings keep their two
   printer fields; on a phone they hold `bluetooth:<address> <name>` or `network:<address>`, and
   stay on the device.
2. **Network printers** are written to by the Rust shell on raw TCP port 9100. Only private and
   link-local IPv4 addresses are accepted, and the port is fixed.
3. **Bluetooth printers** are written to over the serial port profile. The app lists devices already
   paired in the phone's settings and never searches, so it asks for no location or scanning
   permission. Android 12 and later ask for "Nearby devices" when the person taps **Find Bluetooth
   printers**; earlier versions grant the older permission at install.
4. **A job is sent once.** The shell answers `sent`, `notSent` or `uncertain`, with a fixed reason
   word. `notSent` means no byte left the phone. Anything after the first byte is `uncertain`. No
   layer sends a job again. The document shows on screen with the reason, and printing it again is
   the person's choice through **Reprint**, which is recorded and leaves the drawer shut (ADR-034).
   A printer that breaks the connection right after the last byte also counts as `uncertain`: it may
   have thrown the job away. If a real printer always ends that way, its receipts come out whole and
   the till still says to check the paper. That is safe but tiresome, so look for it on real printers.
5. **"Sent" is not "printed".** Neither connection reports paper, so the app says "sent to the
   printer" and asks the person to check the paper after a test.
6. **Every wait has a limit.** The shell ends a job within 13 minutes at most (15 seconds when the
   printer takes no data), and the queue waits 15, so it never offers a job again while the printer
   is still working on it. A second job for a busy printer is refused, not queued behind the first.
7. **A4 documents** become a PDF first, through the WebView's own print adapter, then open Android's
   print screen or the sharing screen. The PDF is held in memory under a one-time ticket that lapses
   after a minute, so what is printed cannot change if the till locks. Printing writes no file.
   Sharing follows the receipt PDF's rules (ADR-041, phase 3). The recovery-key sheet can be printed
   and never shared by the app.

## Consequences

- No change to the schema, ops, sync or the Windows and browser printing paths. The new code is
  used only behind `isAndroidShell()`.
- One new Android permission, `BLUETOOTH_CONNECT` (`BLUETOOTH` up to Android 11). No new library.
- Android's print screen offers **Save as PDF**. The recovery-key sheet can be saved that way by the
  person who holds the phone.
- A printer that accepts data and then fails (paper out after the last byte) still counts as sent.
- USB printers, Bluetooth Low Energy printers and AirPrint-style discovery of receipt printers are
  not covered.
- Checked in CI against a pretend network printer in the Android emulator, and with Rust tests for a
  printer that is off, stalls or breaks the connection. The emulator has no Bluetooth printer: that
  path and real paper need a physical check.
