# Pilot runbook: installing at Titanium Family Medicare

A step-by-step guide for the product owner. You do not need to be technical. Where a step needs a
computer person (the "vendor computer" steps), it says so. Everything else is done at the pilot
pharmacy, on the pilot PC.

**The pilot PC:** Windows 10 (64-bit), 4 GB memory, USB barcode scanner, 80 mm receipt printer,
optionally a label printer (50×30 or 60×40 mm). The internet may be slow or absent: the system is
designed to work with none.

**What this guide covers**

| § | What | Who | Time |
|---|---|---|---|
| 1 | Before the visit: licence key, installer, pilot licence | You, on your own computer | 1 h, once |
| 2 | Installing on the pilot PC (and the Windows warning) | You | 15 min |
| 3 | Activating the licence | You and your computer helper | 10 min |
| 4 | First start: owner account | You | 5 min |
| 5 | Staff accounts and what each role may do | You | 20 min |
| 6 | Settings to check | You | 10 min |
| 7 | Printers and labels | You | 30 min |
| 8 | Barcode scanners | You | 5 min |
| 9 | Backups: passphrase, recovery key, Google Drive | You | 30 min |
| 10 | The data capture kit (40 invoices, 60 pack photos) | Staff | ongoing |
| 11 | Measurements to take on the pilot PC | You or your helper | 45 min |
| 12 | Troubleshooting | | |
| 13 | Windows code signing (to remove the warning later) | You | when you buy a certificate |
| A | Demo script (10 minutes) | | |

**Golden rules for the pilot**

1. **Never lose your two secrets:** the backup passphrase and the printed recovery key. If both
   are lost, no backup can be opened by anyone, including us (§9).
2. **Never share your licence private key** (§1) and never put it on GitHub or e-mail.
3. **Take a backup to a USB stick before and after every visit**, and at least weekly.
4. **Do not switch on compliance rules unless you want them.** They are all OFF. With a rule off
   there is no prompt and nothing is recorded (§6).

---

## 1. Before the visit (on YOUR computer, not at the pharmacy)

You need: a computer with internet, [Node.js 22](https://nodejs.org) and
[pnpm](https://pnpm.io), and access to the `EdwinK-UG/pharmacy` repository on GitHub.

### 1.1 Make your licence signing key (offline, once)

The licence is a small file that says "this pharmacy may use this software". You sign it with a
**private key that only you hold**. The installer only ever contains the matching **public** key,
which can be shared.

```bash
git clone https://github.com/EdwinK-UG/pharmacy.git && cd pharmacy
pnpm install --frozen-lockfile
pnpm --filter @dawa/licensing build
node packages/licensing/dist/cli.js keygen --out ~/dawa-vendor-keys
```

It prints a long line of 64 letters and numbers: that is the **public key**. Copy it.

- The file `licence-signing.secret.hex` in `~/dawa-vendor-keys` is the **private key**. Copy that
  folder to a USB stick and keep it somewhere safe. **Never put it in the repository, in GitHub,
  in e-mail or on the pharmacy PC.** (The tool refuses to write it inside the repository folder.)
- If you lose the private key you cannot issue or renew licences. If someone else gets it they
  can issue licences. Treat it like the key to the safe.

### 1.2 Tell GitHub which public key to trust

On GitHub: repository **Settings → Secrets and variables → Actions → Variables → New repository
variable**.

- Name: `LICENCE_PUBLIC_KEYS`
- Value: the public key from §1.1 (64 characters; more than one can be separated by commas).

Without this the installer is built with a throw-away key and **cannot sell**.

### 1.3 Build the branded installer

GitHub → **Actions → Windows Desktop Build (Tauri 2) → Run workflow**:

- `brand`: `titanium`
- leave the other boxes empty (the public key comes from the variable above).

After about 15 minutes, open the finished run and download the artifact
**`dawa-pos-windows-installer-titanium`**. Inside is one `.exe` file named after the brand: this is
the installer. Copy it to a USB stick.

(The logo is still pending: the installer shows the pharmacy name as a text logo. When you have the
logo, put `icon.ico`/`icon.png` in `brand/titanium/` and build again.)

### 1.4 Issue the pilot licence

```bash
node packages/licensing/dist/cli.js issue \
  --key ~/dawa-vendor-keys/licence-signing.secret.hex \
  --type perpetual --maintenance-until 2027-12-01 \
  --legal-name "TITANIUM FAMILY MEDICARE LIMITED" \
  --trading-name "Titanium Family Medicare" \
  --premises-licence-no "NDA/PRE/WHP/0020" \
  --address "Masanafu, Sentema Road, Kampala" \
  --profile wholesale_and_retail --seats 2 \
  --brand brand/titanium.json --out titanium.licence.json
```

- **No TIN**: leave `--tin` out. The system never needs one.
- `--seats 2` means two computers may use it (the pilot PC and a spare).
- A **perpetual** licence never stops selling, even after the maintenance date. A **subscription**
  (`--type subscription --valid-until DATE`) goes read-only 30 days after it ends; exporting your
  data always works. See `docs/pilot/LICENSING.md` for the full table.

Copy `titanium.licence.json` to the USB stick too. Check it any time:

```bash
node packages/licensing/dist/cli.js verify --pub <public key> titanium.licence.json
```

(Exit code 0 and "can sell: true" means it is valid.)

### 1.5 Optional, once: mirror the OCR models inside GitHub (one click)

The invoice-photo reader needs two small model files. The build downloads them and checks their
fingerprints; it prefers a copy stored in this repository's GitHub Releases and falls back to the
original website. To make builds independent of that website (recommended), copy the files into
GitHub once. No computer skills needed:

1. On GitHub open the repository, then the **Actions** tab.
2. In the list on the left click **Mirror OCR models**.
3. Click **Run workflow** (grey button on the right), leave the branch as it is, and click the green
   **Run workflow**.
4. After about a minute the run shows a green tick. (A red cross means a downloaded file did not
   match its fingerprint: nothing was published; tell the vendor.)
5. **Check:** on the repository's main page, on the right, click **Releases**. There must be a release
   called **OCR models v1 (PP-OCRv6 tiny ONNX)** with two `.tar` files.

Running it again is harmless: it only replaces the two files and checks them again. The pilot works
without this step; it only protects future builds if the original website is down.

---

## 2. Installing on the pilot PC

1. Close other programs. Plug in the USB stick.
2. Double-click the installer `.exe`.
3. **Windows will probably warn you** ("Windows protected your PC", "Unknown publisher"). This is
   because the installer is not yet *code signed* (§13). It is expected and does not mean the file
   is bad. To continue:
   1. Click **More info**.
   2. Click **Run anyway**.
4. Follow the installer (Next, Install, Finish). The shortcut **Titanium Family Medicare** appears
   on the desktop.
5. If an antivirus program removes the installer: ask your computer helper to allow it, or sign
   the installer (§13). Never turn the antivirus off for good.
6. If Windows says it needs **WebView2** and the PC has no internet, install the "Microsoft Edge
   WebView2 Runtime (Evergreen Standalone Installer)" from a USB first. Most Windows 10 PCs that
   are up to date already have it.

> **Do not install over the top of a newer version.** The app refuses to open data that a newer
> version has changed, and tells you to install the newest version.

---

## 3. Activating the licence

The licence is tied to this one PC. This is done by exchanging short codes, so the PC does not need
internet.

1. Open the app. The **activation** screen shows an **activation request code** that starts with
   `DAWA-REQ-`.
2. Send that code to your computer helper by WhatsApp, SMS or phone (about 450 characters).
3. **On your own computer:**

   ```bash
   node packages/licensing/dist/cli.js sign-activation \
     --key ~/dawa-vendor-keys/licence-signing.secret.hex \
     --licence titanium.licence.json --request "<the code>" --out titanium.licence.json
   ```

   It writes the updated licence and prints it as a code starting `DAWA-LIC-`. Send that code
   back (or the file by USB).
4. At the pharmacy, paste it into the same screen and click to install.
5. Read and accept the licence agreement. (The text is a **DRAFT** until a lawyer replaces it:
   this is expected for the pilot.)

If the screen says the licence is invalid, check the `LICENCE_PUBLIC_KEYS` variable (§1.2) matches
the key that signed it, and that you built the installer *after* setting it.

Later, the **Licence** page shows the licence state, lets the owner install a renewed licence, and
exports the data (export always works, even if the licence has lapsed).

---

## 4. First start: the owner account

After activation the app asks you to create the **owner**:

1. Your name.
2. A **password** (long; used for the admin screens and for owner and pharmacist sign-in checks).
3. A **PIN** (4 to 6 digits; used for quick sign-in at the till). Choose one you can remember and
   others cannot guess.

You are then signed in on the **Retail POS** (the home screen). The **Wholesale Desk** is one key
away (**Alt+W**); **Alt+R** returns to the retail POS.

The till **locks itself** after 5 idle minutes (you can change it, §6). The cart is kept; any user's
PIN unlocks.

---

## 5. Staff accounts and roles

Open **Users** (the password is asked again as a safety step).

1. **Add user**: name, role, PIN. Owner and pharmacist roles also need a password.
2. The default roles (you can edit every role except Owner):

   | Role | Can do |
   |---|---|
   | Owner | Everything |
   | Pharmacist-in-charge | Everything except users, roles and settings; credit override by approval; reports |
   | Dispenser | Sell, receive stock, wholesale desk. Discounts, voids, refunds and selling below zero stock need an approver |
   | Cashier | Sell, take payment, shifts. Voids, refunds, discounts and below-zero stock need an approver |
   | Stock clerk | Receive, count, catalogue. Write-offs need an approver; **cannot** release a recalled or quarantined batch without approval |
   | Sales rep | Wholesale invoices and customers |
   | Credit controller | Payments, returns, customers |

3. **An approver** is a *different* active user who is allowed the action outright: they pick their
   name and type **their own PIN**.
4. **Reports (important).** Only the owner and pharmacist-in-charge can open **Reports** by default.
   If you have **customised a role** (for example the pharmacist), tick **"Open business reports"**
   for it in the role editor, or that person will not see the Reports page. Seeing cost and profit
   is a separate permission (`costs.view`): without it the figures show as blank.
5. A user who leaves is **switched off** (Users → Switch off), not deleted: their history stays in the audit trail.
   Only an owner can add, promote, change or reset another owner.
6. **Audit** shows who did what, built from the ledger.

---

## 6. Settings to check

All regulatory rules are **off** and nothing is recorded for them. You can switch any on later.

| Where | Setting | Pilot value |
|---|---|---|
| **Users → settings** | Lock the till after N idle minutes | 5 |
| **Users → settings** | Pharmacist on duty for restricted medicines | **Off** (Warn or Block when you want it) |
| **Users → settings** | Which medicines need a pharmacist | Class A and B (and controlled) by default; Class C joins if you choose "A, B and C". Only matters when the rule above is on |
| **Wholesale Desk → Settings** | Buyer licence checks, signed orders | Off |
| **Wholesale Desk → Settings** | A return worth more than the invoice still owes | **Pay the excess back** (default). Choose "Keep as account credit" to make credit the default. Each return can still choose |
| **Wholesale Desk → Settings** | Credit limit exceeded | Manager PIN override |
| **Wholesale Desk → Settings** | Minimum shelf life when picking | 6 months (warns, can be overridden with a reason) |

**How a wholesale return works (so staff can explain it):** the credit first cancels whatever the
customer still owes on that invoice. Anything left over is paid back, in cash from the open shift
or by the original method (MTN MoMo, Airtel Money, card), unless you choose to keep it as credit
on their account. A walk-in customer has no account, so is always paid back.

**Pharmacist on duty:** if you switch the rule on, a pharmacist can sign in **on duty** (the **pharmacist on duty** control in the top bar, which appears only while the rule is on). That duty session **stays open until the pharmacist signs out of duty**; it does not end
when the till locks or another person signs in. Remind them to sign out at close.

---

## 7. Printers and labels

The Phase 1 build prints through the **Windows print dialog** at the exact paper size. A receipt
or label is built once and sent in the background, so printing never holds up the next sale; if a
print fails, the POS shows it and **Reprint**.

### 7.1 Receipt printer (80 mm)

1. Install the printer's Windows driver and make a test page from Windows.
2. In Windows, set it as the **default printer** for the pilot PC.
3. Make a sale in the POS. A print dialog opens for the receipt. Confirm: the text fits the width
   (42 characters across on 80 mm paper), long item names wrap rather than being cut off, and the
   paper cuts (or can be torn) after the last line.

### 7.2 Label printer (optional)

1. In the POS click **Print setup** and choose **Label printer on this device**:
   - **None: print dose slips on the receipt** (one tear-off slip per dispensed item below the
     receipt; use this with no label printer), or
   - **50 × 30 mm labels** or **60 × 40 mm labels**.
2. Set **Dispenser initials** (used only if a user has no initials of their own).
3. A dispensing label always shows the pharmacy name and address, the patient name if one was
   typed (a phone number is never printed), the drug, quantity, date, initials, dose and warnings.
   The dose text comes only from the dosage shorthand typed at the till (for example `1x3x5` means
   1 tablet, 3 times a day, 5 days). The system never invents a dose.
4. **Confirm the real geometry.** Print a label with a long drug name and a long dose. Record, for
   your printer model:

   | Check | Expected | Actual |
   |---|---|---|
   | 50×30: characters per line | 42 | |
   | 50×30: lines per label | 11 | |
   | 60×40: characters per line | 49 | |
   | 60×40: lines per label | 15 | |
   | Resolution (dpi) | 203 | |
   | Label gap sensor or black mark? | gap | |
   | Does the text start and end inside the label, nothing cut off? | yes | |

   If the numbers differ, send them to the vendor: they are one constant per label size
   (`LABEL_SPECS` in `packages/print/src/label.ts`) and the printed samples are re-checked.
5. **Two print dialogs.** With a receipt printer and a label printer both going through the browser
   print path, each sale opens two dialogs (receipt, then labels). Until direct printing is wired
   (§7.3), choose "None: print dose slips on the receipt" if the double dialog slows the counter.

### 7.3 Direct (raw) printing, for the vendor at the pilot

Many thermal printers print faster and without dialogs when sent ESC/POS bytes directly. The
formatting and the `RawBytesTransport` already exist (`packages/print`); what is left is the small
**device writer**, which needs the real printer:

1. Note how the printer connects (USB, serial or network) and its Windows printer name.
2. On the desktop app, add a Tauri command that writes the bytes to the printer through the Windows
   print spooler as RAW data, and pass it to `new RawBytesTransport((bytes, target) => ...)` in
   `apps/web/src/print/queue.ts` (use a `RoutingPrinterTransport` for two printers).
3. Print a test receipt and label; compare with the browser print. The browser path stays as the
   fallback if the printer is not found.

---

## 8. Barcode scanners

USB scanners behave like a keyboard that types very fast and presses Enter. The POS recognises
them by their speed, so **the cursor need not be in the search box**.

1. Plug in the scanner. Open the POS and scan any box: the line is added at once.
2. A GS1 DataMatrix code (the square code on many packs) picks the exact **batch** and checks its
   expiry. An expired code is **blocked with a red message**; this block cannot be turned off.
3. If a scanner adds a prefix or suffix, or types too slowly (some Bluetooth models), tell the
   vendor which model it is.
4. A photo of a code can be read too: the **Scan Image** button in the POS takes a picture or an image file.

---

## 9. Backups (do this on day one)

### 9.1 Set the passphrase and the recovery key

Sign in as the owner, open **Backups**.

1. Choose a **passphrase** (at least 10 characters; four ordinary words is best). Write it on paper
   and keep it somewhere other than this PC.
2. The app shows a **recovery key**: 24 words and a QR code. **Print the sheet** and keep it
   safely (in a different place from the passphrase). The app will not show it again.
3. **If you lose BOTH the passphrase and the recovery key, your backups cannot be restored.** Nobody
   can open them for you, not even the people who built this software. Either one alone works.

### 9.2 Back up to a file (no internet)

**Back up now to a file** saves an encrypted `.dawabak`. The note shows how long it took and how
big it was. Copy it to a USB stick. The app warns if the last backup is more than 48 hours old
(owner setting).

### 9.3 Back up to Google Drive (optional, needs internet)

Do this once, with someone who can use a Google account. Nothing leaves the PC unless you do.

1. Go to the Google Cloud Console (console.cloud.google.com). Create a project for the pharmacy.
2. **APIs & Services → Library**: enable the **Google Drive API**.
3. **OAuth consent screen**: user type External, app name "Titanium backups", add your own Google
   account as a **test user**; add only the scope `.../auth/drive.file`.
4. **Credentials → Create credentials → OAuth client ID**, type **Desktop app**. Copy the **Client ID**
   (and the client secret Google shows; for a desktop client it is not confidential).
5. In the app: **Backups → Connect Google Drive**, paste the Client ID (and secret), click
   **Open Google to approve**, sign in and allow.
6. The browser then shows "can't reach this page" or a similar error. **That is expected.** Copy the
   whole address from the address bar and paste it into the app.
7. **One live test:** click back up to Drive, then open Google Drive in a browser and check that a
   folder **Dawa backups** contains `dawa-snapshot-….dawabak`. Write the date and time of this
   test in the table in §11.
8. After that, changes are sent every 15 minutes and a full copy once a day, always encrypted. With
   no internet it catches up when the internet returns.

### 9.4 Restore test (do once, on a spare PC or a second profile)

1. Install the app on a second PC. On the first screen choose **Restore from a backup**.
2. Pick the `.dawabak` file (or Google Drive) and enter the passphrase (or the 24 words).
3. The app checks the restored data. It then asks the owner for a **new PIN and password**
   (backups never contain them) and for the licence of the new PC (§3).
4. Set the other users' PINs again from **Users**. Note the restore time shown on the screen.

---

## 10. The data capture kit (40 invoices and 60 pack photos)

Real supplier invoices and pack photos make the reading of invoices and packs better. **With the
tick-box consent, only**: the pharmacy chooses what to share. Nothing is sent anywhere automatically.

**For each supplier invoice** (aim for 40, from as many different suppliers as possible):

1. **Receiving (GRN)** → choose the supplier → take a **photo** of the invoice (or load a PDF or
   spreadsheet). Take it flat, in good light, one page at a time.
2. Check and correct the lines in the grid (this is the normal receiving job). The invoice
   total must agree.
3. Tick **"Consent to export redacted invoice + verified JSON"**, leave the type on **Invoice**, and
   click **Export Bundle**. A file `capture-<invoice number>.json` is downloaded.
4. Post the GRN as usual.

**For each pack photo** (aim for 60): in the same screen choose the type **Pack Photo**, photograph
the front and the batch/expiry side of the pack, link it to the product, tick consent and export.

**Where the files go.** Copy the downloaded `capture-….json` files to a USB stick. They are put in
the vendor's `data/fixtures-private/` folder, which is **git-ignored**: real invoices, photos,
prices and patient or customer data **must never be committed to the repository or put on GitHub**.
Keep a tally: ____ of 40 invoices, ____ of 60 pack photos.

---

## 11. Measurements to take on the pilot PC

The automated tests measure the speed budgets on a development computer. They slow only the
screen's main thread (4×), **not** the database and search work that runs in the background, so they
do not prove the 4 GB PC: the weakest budget is the **cold start** (about 9 s if the whole PC were 4×
slower than the test computer, against a 4 s budget). **The only real proof is the pilot PC itself.**

> **Go / no-go before go-live: rows 1 to 5 below.** If search or scan feels slow (over 50 ms or
> 100 ms), the 3-item sale is over 10 s, the cold start is over 3 s (the pilot runs the desktop app; 4 s is the budget for the browser version), or the Speed check marks a row
> red, do **not** go live: send the numbers to the vendor, who has a cheap fix for cold start
> (building the search index before sign-in) and can lighten the rest.

Do these once, with nothing else running, and write the numbers in. Send the page back to the vendor.

| # | What | How | Budget | Measured |
|---|---|---|---|---|
| 1 | Search while typing | POS: type `pcm`, then `amox 500` slowly; results should be on screen before the next key | < 50 ms (feels instant) | |
| 2 | Scan to line | Scan 10 packs, one after another | < 100 ms each (line appears as the beep ends) | |
| 3 | 3-item cash sale | Stopwatch: scan 3 packs, press **F9** (exact cash), receipt starts printing | < 10 s, at most 12 keystrokes/scans | |
| 4 | Cold start | Close the app. Stopwatch: open it, sign in, search works | < 3 s desktop | |
| 5 | **Speed check** | **Backups → Speed check → Run**. Write each row: PIN check, 20,000-product search build and p95, backup passphrase (Argon2id), the 2-year report groupings, stock valuation | PIN check < 0.5 s; search p95 < 50 ms; Argon2id < 10 s; reports < 5 s | PIN ___ ms · search ___ ms · Argon2id ___ s · sales by day ___ s · by product ___ s · by category ___ s · by staff ___ s · valuation ___ s |
| 6 | Snapshot time | **Back up now to a file** and read the time and size in the note | note the number | ___ s, ___ MB |
| 7 | Restore time | The restore test (§9.4): the "Restore complete" page shows the seconds | note the number | ___ s |
| 8 | Upgrade step | Install a newer build over the pilot data: note how long the first start takes | note the number | ___ s |
| 9 | Largest export | **Reports → Sales by product, last 2 years → Excel** and **→ PDF**, stopwatch, note the file sizes | < 30 s each | Excel ___ s ___ MB · PDF ___ s ___ MB |
| 10 | Pull-the-plug | Start a sale (3 items in the cart, not paid), also complete one. Pull the power plug (desktop PC) or hold the power button. Restart | The completed sale is in today's sales; the unpaid cart is back | ✓ / ✗ |

Notes:

- **PIN check.** The PIN uses a deliberately slow check (scrypt) so a stolen database cannot be
  cracked quickly. If it is over 0.5 s on this PC tell the vendor: the cost can be lowered
  (`PIN_SCRYPT_PARAMS`), but only with a note.
- **Argon2id** is paid once when you set the passphrase and once on a restore (about 3 s in Node;
  the browser figure on this PC is what we need).
- **Not in the first minute.** The sales ledger is safe at every instant, but the browser keeps a few
  first-run settings (this PC's licence key, the backup key set and the ledger's device id) in its own small store, which it
  writes to disk several seconds late. If the power is cut within seconds of activating or of
  creating the backup keys, the app can forget them: it then shows **Licence needed** (the owner
  re-installs the licence, §12) or asks for the backup keys again (use the printed recovery key), or
  starts a new device number on the same data (a shift left open before cannot be closed: tell the
  vendor; no sales are lost).
  So after activation and after backup set-up, wait about a minute before switching the PC off, and
  do the pull-the-plug test (10) later, not on day one at the first start.
- The pull-the-plug check (10) is the one test the automatic tests cannot do: they kill the program
  but cannot cut the power. Do it once, on the pilot PC, after the data capture has started.

---

## 12. Troubleshooting

| Problem | What to do |
|---|---|
| Windows warns when installing | Expected until the installer is signed: **More info → Run anyway** (§2, §13) |
| "Licence needed" after sign-in | The licence row was lost or the PC changed. The **owner** sends the request code shown on that screen (§3). Data is not lost; the owner can still export |
| "This database is newer than this app" | An older installer was run over newer data. Install the newest installer |
| Activation says the licence is invalid | The installer's trusted key (§1.2) differs from the key that signed it. Rebuild the installer after setting `LICENCE_PUBLIC_KEYS` |
| Cannot sell, banner says read-only | A subscription ended more than 30 days ago. Install the renewed licence on the **Licence** page (works even when read-only). Exports still work |
| "SAFETY BLOCK" on a scan | The batch is expired, recalled, quarantined or damaged. This is deliberate. Take it off the shelf. Releasing a quarantined batch needs a user with the "release stock" permission |
| Search finds nothing | Check **Caps Lock**, try the generic name, or **Alt+N** to add the product. Newly added products appear at once |
| Scanner types into the wrong place | Click the search box once. If it still fails, note the scanner model for the vendor |
| Receipt prints nothing | **Print setup** → check the Windows default printer; use **Reprint** on the POS. The sale itself is saved either way |
| Receipt prints twice | Two print dialogs: see §7.2 (5) |
| Labels cut off or shifted | Record the geometry (§7.2) and tell the vendor |
| I forgot a user's PIN | The owner resets it from **Users** (asks for the owner's password). A forgotten **owner** PIN can be reset only by another owner. With a single owner, make a second owner account at the start (§5) so this cannot lock you out. The last resort is to restore a backup, which asks for a new owner PIN and password (§9.4) |
| Wholesale return: "Pay the customer back UGX …" | The invoice is already paid, so the return value must be paid back (cash needs an open shift; or choose MoMo/card). Or choose "Keep any excess as account credit" |
| Wholesale return: "Nothing to pay back" | The invoice still owes money; the credit just reduces it. Leave the pay-back at zero |
| Backup says "overdue" | Make a backup (§9). The warning clears itself |
| Backup restore says wrong passphrase | Try the 24-word recovery key. Passphrases are case-sensitive |
| Reports page missing for a user | Their role lacks **"Open business reports"** (§5) |
| PC very slow | Close other programs. Check free disk space (needs at least 2 GB). Run the **Speed check** (§11) and send the numbers |
| Power cut during a sale | Restart. A sale that was completed is there; a half-built cart is restored |
| Anything else | Do not delete data. Make a backup (§9.2), note the exact message, and call the vendor |

---

## 13. Windows code signing (removes the warning)

Until the installer is **code signed**, Windows SmartScreen warns on first run (§2). Everything works
with the warning; signing is about trust, not function. When you want to remove it:

1. **Buy a code-signing certificate** from a certificate authority (an *OV* or *EV* certificate for
   Windows). EV certificates remove the SmartScreen warning immediately; OV certificates build
   reputation over weeks. Expect an identity check on the company (Titanium Family Medicare
   Limited) and a yearly fee. The certificate is delivered as a `.pfx` file (or on a hardware
   token, which needs a different, local signing step: ask the vendor).
2. **Encode the file** on your computer: `base64 -w0 titanium.pfx > titanium.pfx.b64` (on Windows
   PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("titanium.pfx"))`).
3. On GitHub: **Settings → Secrets and variables → Actions → Secrets**, add:
   - `WINDOWS_CERTIFICATE`: the base64 text
   - `WINDOWS_CERTIFICATE_PASSWORD`: the certificate's password
   - optionally the variable `WINDOWS_TIMESTAMP_URL` (default: DigiCert's free timestamp server,
     contacted **only while the installer is being built**; the app never calls it)
4. Run the **Windows Desktop Build** workflow again. With the secrets present it imports the
   certificate on the build machine, signs the installer, and **checks the signature**; without
   them it builds unsigned, as before. The `.pfx` is deleted from the build machine at once and is
   never stored in the repository.
5. Delete the `.pfx` and the base64 text from your computer when done, keeping the original in your
   safe place.

---

## A. Demo script (10 minutes)

Use this to show the owner, staff or a visitor. Do it on a **demo copy** (a second PC or after a
backup), not in the middle of a real trading day.

1. **Start (30 s).** Open the app and sign in with the PIN. Point out: it works with no internet.
   (Pull the network cable or turn off Wi-Fi.)
2. **Retail sale (2 min).** Type `pcm` and press **Enter**; scan a pack with the scanner; type
   `3*amox` for three. Press **F9** for exact cash. The receipt prints; the next customer can
   start at once. Show **F4** (park a cart) and recall it.
3. **A safety block (30 s).** Scan an expired pack: the red **SAFETY BLOCK** message. Say: expired,
   recalled and quarantined stock can never be sold.
4. **A dispensing label (1 min).** Add a medicine, type the dose shorthand `1x3x5`, sell. The label
   (or tear-off slip) reads "1 tablet three times a day for 5 days", with the pharmacy name and the
   patient. No dose is ever invented.
5. **Receiving stock (2 min).** **Receiving (GRN)** → pick a supplier → load a photo or file of an
   invoice → correct the grid → **Post**. Show the new batches and expiry dates, and FEFO (the
   oldest expiry is sold first automatically).
6. **Wholesale (1 min).** **Alt+W** → an invoice for a customer with a batch and expiry on every
   line, a delivery note, and a credit sale. Make a return: the goods go to **quarantine**; show the
   pay-back choice.
7. **Alerts and reports (1 min).** **Alt+A** for expiry and low-stock alerts. **Reports** → sales
   and gross profit for the month, stock value, expiry at risk. Export to Excel.
8. **Users and audit (30 s).** A cashier tries a discount: it asks for a manager's PIN. Show
   **Audit** listing who did what.
9. **Backup (1 min).** **Backups → Back up now to a file.** Say the file is encrypted and opens
   only with the passphrase or recovery key.
10. **Close (30 s).** Say what is next: collecting 40 invoices and 60 pack photos with consent
    (§10), and the speed measurements (§11).
