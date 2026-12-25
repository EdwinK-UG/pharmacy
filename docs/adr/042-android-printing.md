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
   printer fields; on a phone they hold `bluetooth:<address> <name>`, `network:<address>` or
   `usb:<maker>:<model> <name>`, and stay on the device. Print setup on the phone asks three things:
   which of five kinds of printer it is (or another one), 58 or 80 mm paper, and how it is connected.
   The kinds are groups of the same presets as on Windows; the finer settings are under **More
   printer settings**.
2. **Network printers** are written to by the Rust shell on raw TCP port 9100. Only private and
   link-local IPv4 addresses are accepted, and the port is fixed.
3. **Bluetooth printers** are written to over the serial port profile. The app lists devices already
   paired in the phone's settings and never searches, so it asks for no location or scanning
   permission. Android 12 and later ask for "Nearby devices" when the person taps **Find Bluetooth
   printers**; earlier versions grant the older permission at install.
4. **USB printers** (added 24 December 2026, asked for by the owner) are written to through Android's
   own USB host support. Only devices that call themselves printers are listed. Android itself asks
   about each printer after it is plugged in, when the first job goes to it, and a question nobody
   answers ends after a minute with nothing printed. Android forgets the answer whenever the printer
   disappears: when the cable is pulled, and normally also when the printer is switched off. So a shop
   that switches its printer off at night is asked at the first receipt each morning. Android can
   remember a yes for an app that also opens by itself when the printer appears. That is left out for
   now. A printer is known by its maker's and model's numbers and its name. Two of the same are
   refused, because nothing tells them apart.
5. **A job is sent once.** The shell answers `sent`, `notSent` or `uncertain`, with a fixed reason
   word. `notSent` means no byte left the phone. Anything after the first byte is `uncertain`. No
   layer sends a job again. The document shows on screen with the reason, and printing it again is
   the person's choice through **Reprint**, which is recorded and leaves the drawer shut (ADR-034).
   Reprint waits until the printer is done with that sale's own receipt and labels. It records the
   reprint first, as on every platform, so a printer that is off or busy with another job can leave a
   record without paper. The document opens only for the person whose job it was. From the
   screen a receipt goes to an A4 printer once, and not at all when some of it may be on paper.
   A printer that breaks the connection right after the last byte also counts as `uncertain`: it may
   have thrown the job away. The Android 11 and 15 emulators sometimes showed this with a pretend
   printer that hung up at once, most likely their own network rather than Android, so the checks use
   a printer that stays connected for a moment. If a real printer always ends that way, its receipts come out whole and
   the till still says to check the paper. That is safe but tiresome: check it first on real
   printers.
6. **"Sent" is not "printed".** No connection reports paper, so the app says "sent to the
   printer" and asks the person to check the paper after a test. For a network printer, "sent" means
   the printer's side confirmed every byte: an ordinary receipt fits in the phone's own buffer, so
   writing it proves nothing. A job that is given up is also thrown away on the phone, so it cannot
   come out later. Android gives no such confirmation for Bluetooth. There the app waits a moment
   that grows with the job before it hangs up, and a printer that vanishes in that moment is still
   called "sent". The words on screen and the paper are the only check. Over USB, Android says when the
   printer has taken each piece, so there "sent" means that the printer has all of it.
7. **Every wait has a limit.** The shell ends a job within 14 minutes at most (15 seconds when the
   printer takes no data), and the queue waits 15, so it never offers a job again while the printer
   is still working on it. A second job for a busy printer is refused, not queued behind the first:
   a receipt sold during a long sheet of stickers on the same printer shows on screen, with Reprint.
   A page that does not become a PDF within a minute is given up. If the WebView never answers, that
   try keeps one thread and one pipe until the app closes.
8. **A4 documents** become a PDF first, through the WebView's own print adapter, then open Android's
   print screen or the sharing screen. Pages are A4 with 8 mm margins, asked for at 72 dots an inch,
   because the WebView mixes up two units at any other number. The PDF is held in memory under a one-time ticket that lapses
   after a minute, so what is printed cannot change if the till locks. Printing writes no file.
   Sharing follows the receipt PDF's rules (ADR-041, phase 3). The recovery-key sheet can be printed
   and never shared by the app.

## Consequences

- No change to the schema, ops, sync or the Windows and browser printing paths. The new code is
  used only behind `isAndroidShell()`.
- One new Android permission, `BLUETOOTH_CONNECT` (`BLUETOOTH` up to Android 11). USB needs none, only
  the statement that the app can also do without a USB port. No new library in
  the app: `libc` 0.2.191 (MIT or Apache-2.0), which Rust's own network code already brought in, is
  now named directly, to ask how much of a job a printer confirmed.
- On Android 16, **Back** in the moment that Android's own print screen opens makes that screen crash,
  and Android then closes DawaTill with it. The sale is already saved. The app cannot prevent this.
  The recovery-key sheet is the exception: its 24 words are shown once, on any device, so an app that
  closes there loses them. The passphrase still opens the backups. Offering a new recovery key until
  the first one is confirmed is a follow-up for every platform.
- Android's print screen offers **Save as PDF**. The recovery-key sheet can be saved that way by the
  person who holds the phone.
- A printer that accepts data and then fails (paper out after the last byte) still counts as sent.
- Android 17 asks the person before an app may reach devices on the local network, but only for apps
  built for Android 17. This one is built for Android 16. Raising that later needs the question added.
- Bluetooth Low Energy printers, USB printers that do not call themselves printers, and AirPrint-style
  discovery of receipt printers are not covered. A phone needs USB host support (OTG) and an adapter,
  and most cannot charge from the same socket while the printer is in it.
- Checked in CI against a pretend network, Bluetooth and USB printer in the Android
  emulator, and with Rust tests for a printer that is off, stalls, confirms only part of the job or
  breaks the connection. Real radio and real paper need a physical check.
