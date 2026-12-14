# Pilot runbook: installing DawaTill at the pilot pharmacy

A step-by-step guide for the product owner. **DawaTill** is the product name (the pharmacy POS and
inventory system); the installer and the Windows shortcut carry the pharmacy's own name (for the
pilot, the pilot brand's app name). You do not need to be technical. Where a step needs a
computer person (the "vendor computer" steps), it says so. Everything else is done at the pilot
pharmacy, on the pilot PC.

**The pilot PC:** Windows 10 (64-bit), 4 GB memory, USB barcode scanner, 80 mm receipt printer,
optionally a label printer (50×30 or 60×40 mm). The internet may be slow or absent: the system is
designed to work with none.

**What this guide covers**

| § | What | Who | Time |
|---|---|---|---|
| 1 | Before the visit: licence key, installer, pilot licence, Windows dry run | You, on your own computer | 1 h, once; dry run 45 min |
| 1.7 | Optional: try the real app in a browser first (Cloudflare) | You | 30 min, once |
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
| 14 | Onboarding a pharmacy with no records (count the shelves, in-store barcodes, no-batch invoices) | You and staff | 2 to 3 days |
| 15 | Updating the app (one click, from inside DawaTill) | You | 5 min |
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

> **Which branch? (read this first.)** The repository's *default* branch is, for now, a
> documentation-only branch: it holds these guides but **not the program**. The program (and the
> installer workflow) lives on the branch **`dev/phase-1`** until the final Phase 1 work is merged
> into the default branch (pull request #5). So:
>
> - **Until that merge:** use `-b dev/phase-1` when you clone (§1.1), and choose **`dev/phase-1`**
>   in the "Use workflow from" box when you click **Run workflow** (§1.3, §1.5). The *Mirror OCR
>   models* workflow (§1.5) may not be listed in the Actions tab at all until it is on the default
>   branch: it is optional, skip it until then.
> - **After that merge:** a plain `git clone` is enough and the default branch is already selected
>   in **Run workflow**. Scheduled jobs (the nightly speed measurement) also only start after the
>   merge: GitHub runs schedules only from the default branch.
>
> Every step below that says "clone" or "Run workflow" assumes one of these two cases.

### 1.1 Make your licence signing key (offline, once)

The licence is a small file that says "this pharmacy may use this software". You sign it with a
**private key that only you hold**. The installer only ever contains the matching **public** key,
which can be shared.

```bash
# before the final merge (the program is on dev/phase-1):
git clone -b dev/phase-1 https://github.com/EdwinK-UG/pharmacy.git && cd pharmacy
# after the final merge, a plain "git clone https://github.com/EdwinK-UG/pharmacy.git" is enough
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

Without this the installer is built with a throw-away key and **cannot sell**. The generic `default`
brand always uses a throw-away key (it is the build that the automatic Windows launch test runs on);
the pilot installer is the `pilot` one, which uses this variable. It also needs the pilot's own app name and
update channel as secrets (docs/pilot/BRAND_OVERRIDE.md): without them a pilot release build stops.

### 1.3 Build the branded installer

> **Two kinds of installer.** The **public installer** on the website (downloads.dawatill.app) is built
> automatically by the workflow "Publish public installer" and is **generic**: the pharmacy's name comes from
> its licence, and it trusts the real licence key. A **client-branded** installer (the client's name and logo
> in the window) is still built per client, here, with the brand pack
> (docs/hosting/CLOUDFLARE.md, "Public installer"). Both say "Powered by DawaTill".

GitHub → **Actions → Windows Desktop Build (Tauri 2) → Run workflow**:

- **Use workflow from:** `dev/phase-1` until the final merge (§1 note), the default branch after it.
- `brand`: `pilot`
- leave the other boxes empty (the public key comes from the variable above).

**Version number.** Each build you will install on a PC that already holds data must carry a
**higher version** than the one installed, or Windows treats it as the same program. The version is
`0.3.0` today, kept in `apps/desktop/src-tauri/tauri.conf.json`, `apps/desktop/src-tauri/Cargo.toml`
(and its lock file) and `apps/desktop/package.json`. Ask your computer helper to raise all four
together before a release build; a check (`pnpm test:scripts`) fails when they disagree.

After about 15 minutes, open the finished run and download the artifact
**`dawa-pos-windows-installer-pilot`**. (This is the **first** install. Once a pharmacy runs a build
that contains the updater, later versions arrive from inside the app: §15.) Inside is one `.exe` file named after the brand: this is
the installer. Copy it to a USB stick.

(The logo is still pending: the installer shows the pharmacy name as a text logo. When you have the
logo, put `icon.ico`/`icon.png` in `brand/pilot/` and build again.)

### 1.4 Issue the pilot licence

```bash
node packages/licensing/dist/cli.js issue \
  --key ~/dawa-vendor-keys/licence-signing.secret.hex \
  --type perpetual --maintenance-until 2027-12-01 \
  --legal-name "<legal name>" \
  --trading-name "<trading name>" \
  --premises-licence-no "<premises licence no.>" \
  --address "<address>" \
  --profile wholesale_and_retail --seats 3 \
  --brand brand/pilot.json --out pilot.licence.json
```

- **No TIN**: leave `--tin` out. The system never needs one.
- `--seats 3` means three computers may use it: the pilot PC, a spare, and the second PC you use for
  the restore test (§9.4). Each PC that is activated takes a seat. To give a seat back (a PC that
  was replaced or tested), see §12, "All 3 seat(s) are in use".
- The signing key is always read from a **file** (`--key <file>`) or the `DAWA_LICENCE_SECRET_KEY`
  environment variable. The tool refuses a key typed on the command line, because it would stay in
  the shell history.
- A **perpetual** licence never stops selling, even after the maintenance date. A **subscription**
  (`--type subscription --valid-until DATE`) goes read-only 30 days after it ends; exporting your
  data always works. See `docs/pilot/LICENSING.md` for the full table.

Copy `pilot.licence.json` to the USB stick too. Check it any time:

```bash
node packages/licensing/dist/cli.js verify --pub <public key> pilot.licence.json
```

It prints the licence status as text with `"canSell": true` and `"state": "active"` (or
`maintenance_lapsed` for a perpetual licence past its maintenance date, which still sells). Exit
code 0 means the licence is valid **and can sell**; exit code 1 means it cannot.

### 1.5 Optional, once: mirror the OCR models inside GitHub (one click)

The invoice-photo reader needs two small model files. The build downloads them and checks their
fingerprints; it prefers a copy stored in this repository's GitHub Releases and falls back to the
original website. To make builds independent of that website (recommended), copy the files into
GitHub once. No computer skills needed:

1. On GitHub open the repository, then the **Actions** tab.
2. In the list on the left click **Mirror OCR models**. (If it is not listed, the workflow is not on
   the default branch yet, see the note at the top of §1: skip this step until the final merge.)
3. Click **Run workflow** (grey button on the right), leave the branch as it is (the default
   branch), and click the green **Run workflow**.
4. After about a minute the run shows a green tick. (A red cross means a downloaded file did not
   match its fingerprint: nothing was published; tell the vendor.)
5. **Check:** on the repository's main page, on the right, click **Releases**. There must be a release
   called **OCR models v1 (PP-OCRv6 tiny ONNX)** with two `.tar` files.

Running it again is harmless: it only replaces the two files and checks them again. The pilot works
without this step; it only protects future builds if the original website is down.

### 1.6 Windows dry run (before the visit, on a Windows PC you can spare)

The installer is built and tested by a robot on a Windows machine on every change (it installs the
app, starts it, activates a test licence, makes a sale, exports a report and a data-capture file,
backs up to a file and restores it on a fresh install, and prints to a test printer). That robot is
**not a person**: it cannot tell you the receipt looks right or that the label printer feeds
correctly. So, before you go to the pharmacy, do this once on any Windows 10 or 11 PC (a spare
laptop is fine), with the **real installer** from §1.3, the **real licence** from §1.4, and the
**real printers** if you can borrow them. Allow 45 minutes. Tick each line.

| # | Check | Expected | OK |
|---|---|---|---|
| 1 | Run the installer (More info, Run anyway, §2). Open the app from the desktop shortcut. | The window opens with the pharmacy's name; no error. A WebView2 download may start on a PC without it. | |
| 2 | Activate with the real licence (§3) using the code exchange. | "Licence active"; the agreement screen follows. | |
| 3 | Create the owner (§4). Add one product with a price and receive some stock (Receiving, add a line; for a product that is not in the catalogue yet choose **+ New product…** in the line's product list). | The product is found in the POS when you type its first letters. | |
| 4 | Open a shift and make a sale: type the name, **Enter**, **F9**. | A receipt prints (or the print dialog opens: **Cancel** is fine for this test). The cart empties and the next scan works at once. | |
| 5 | **Print setup**: choose the receipt printer in the list, press **Test receipt**. Do the same for the label printer with **Test label**. | Paper comes out with "DawaTill, Test print"; the label shows an outline and "TOP edge is here". If a printer is not in the list, it is not installed in Windows. | |
| 6 | Reports, Sales and profit, **Excel**. Then Receiving, tick the consent box, **Export Bundle**. | Each screen says "saved to C:\Users\...\Downloads\DawaTill\...". Open the Excel file: it opens in Excel. | |
| 7 | Backups: set the passphrase and print the recovery key (§9.1), then **Back up now to a file**. | The note says where the `.dawabak` file was saved. Copy it to a USB stick. | |
| 8 | Close the app and open it again, sign in with the PIN. | Your product and the sale are still there. | |
| 9 | Click **Print** on the recovery sheet (Backups) or on a wholesale document. | The Windows print window opens at once and **Cancel** closes it; the app is not stuck. | |
| 10 | Restore test (§9.4) on a second PC, or after uninstalling and deleting the data folder. | "Restore complete"; the product and the sale are back. | |
| 11 | Uninstall from Windows Settings, Apps. | The shortcut disappears. Your data folder is kept unless you delete it. | |

If any line fails, write down the number and the message on the screen and send it to the vendor
before the visit. Do not take an installer to the pharmacy that has not passed this table.

---

### 1.7 Optional: try the app in a browser first (Cloudflare)

Before the visit you can open the **real app** in a browser, with no installer, on your own address.
Cloudflare builds it from GitHub, so it uses none of your GitHub build minutes:

- **Staging** and **every pull request** open as a **TEST BUILD**: a red banner, a built-in test
  licence (so you can sell at once, no activation) and `TEST — NOT FOR SALE` on every receipt,
  label, report and export. A **Load sample data** button fills it with **every product in the NDA register** (about 5,100:
  human, herbal and local traditional, registrations that are no longer current too, and the built-in
  non-drug items), each with made-up price, stock and batch, and 60 days of made-up sales on about 600
  of them (the well-known best-sellers such as Panadol Extra, Coartem, Augmentin, Septrin and ORS
  first). It takes about a minute and shows its progress (measured on the PR: 5,098 products in 59 s, 42 MB
  of browser storage, Sell search p95 26 ms with the processor slowed 4 times; `pnpm test:testbuild`
  prints these and fails if search p95 passes 50 ms). Batches are numbered `DEMO-…` and barcodes
  are in-store ones.
  To start again, press **Erase practice data and start again** under it, type `ERASE` and confirm:
  everything this browser holds for the site is deleted and you land on the first screen. (Only test
  builds have it; the real app never does.)
- On **Sell**, typing something that is not in your products but is in the NDA register shows a quiet
  line **Not in your products: Panadol Extra With Optizorb (NDA) · Add product**; it opens Add
  product filled from the register. Nothing is created and no stock is added: receive or count the
  stock afterwards. A cashier sees **Not found. Ask the owner to add it.** instead. (Real app too, not
  only test builds.)
- **Production** accepts only real licences (your `LICENCE_PUBLIC_KEYS`), exactly like the installer.

Steps to click through (about 30 minutes, once): [docs/hosting/CLOUDFLARE.md](../hosting/CLOUDFLARE.md).
A test build can never be used as a real till: the real app refuses the test licence
([ADR-016](../adr/016-cloudflare-hosting-and-test-licence.md)).

## 2. Installing on the pilot PC

1. Close other programs. Plug in the USB stick.
2. Double-click the installer `.exe`.
3. **Windows will probably warn you** ("Windows protected your PC", "Unknown publisher"). This is
   because the installer is not yet *code signed* (§13). It is expected and does not mean the file
   is bad. To continue:
   1. Click **More info**.
   2. Click **Run anyway**.
4. Follow the installer (Next, Install, Finish). The shortcut with the pilot brand's app name (the
   pharmacy's name and "POS", as the installer file is named) appears on the desktop.
5. If an antivirus program removes the installer: ask your computer helper to allow it, or sign
   the installer (§13). Never turn the antivirus off for good.
6. If Windows says it needs **WebView2** and the PC has no internet, install the "Microsoft Edge
   WebView2 Runtime (Evergreen Standalone Installer)" from a USB first. Most Windows 10 PCs that
   are up to date already have it.

> **Do not install over the top of a newer version.** The app refuses to open data that a newer
> version has changed, and tells you to install the newest version.

**Always use the same Windows account for DawaTill.** DawaTill installs for the Windows user who
ran the installer, and keeps its records in that user's own folder. If someone signs in to Windows
with another account on the same PC, DawaTill there starts empty, and activating it takes another
licence seat (§12). Use one Windows account for the shop, every day.

**Where the records are kept.** The records (products, stock, sales, users) are in this folder on
this PC:

`%APPDATA%\ug.dawa.pharmacy.pos\`

(type that line in the address bar of File Explorer and press Enter). The main file is
`dawa-ledger.sqlite3`; the files beside it with the same name and `-wal` or `-shm` at the end are
part of it, and the `lan-hub` files belong to the local network (§16).

DawaTill also keeps this PC's keys (its licence, sync and backup keys) and some settings (printing,
the screen, the local network switch) in a second folder:

`%LOCALAPPDATA%\ug.dawa.pharmacy.pos\`

Never delete that folder either: it is not a cache. Without it the PC must be activated again
(which takes another licence seat) and loses its sync and backup keys.

- **Never delete, move or rename these folders or their files.** They are the pharmacy's whole
  record.
- **Antivirus:** if the antivirus slows DawaTill down or blocks its files, ask your computer helper
  to leave both folders out of scanning (an exclusion). Do not turn the antivirus off.
- **Backups are made with Back up now (§9), not by copying files.** Only if DawaTill will not open
  at all and the vendor asks for it: close DawaTill, then copy **both folders** to a USB stick.

**Uninstalling.** You normally never need to: a new installer goes over the old one and keeps the
records. If DawaTill is ever uninstalled, Windows shows a box **"Delete the application data"**.
**Never tick it.** It deletes both folders above, with every record and key in them.

---

## 3. Activating the licence

> **Release gate:** the app's **Send activation request** button opens `https://dawatill.app/activate/`.
> Do not hand out an installer that has this button until that address shows the DawaTill request
> form (docs/hosting/CLOUDFLARE.md, "Marketing site and app.dawatill.app", steps M1 to M7). Otherwise
> the pharmacist lands on the app's own activation screen. "Copy code" always works.

The licence is tied to this one PC. This is done by exchanging short codes, so the PC does not need
internet.

1. Open the app. The **activation** screen shows an **activation request code** that starts with
   `DAWA-REQ-`.
2. Send that code to your computer helper by WhatsApp, SMS or phone (about 450 characters).
3. **On your own computer:**

   ```bash
   node packages/licensing/dist/cli.js sign-activation \
     --key ~/dawa-vendor-keys/licence-signing.secret.hex \
     --licence pilot.licence.json --request "<the code>" --out pilot.licence.json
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

   Choose **Chart** beside **Table** in Sales and profit, Expiry at risk or Receivables ageing.
   In Sales, pick net sales, completed transactions or top products. Use **Last 7 days**,
   **Last 30 days**, **Last 90 days**, or enter your own **From** and **To** dates. Sales trends offer
   **Line** and **Columns**, and **View chart values** gives exact values for every plotted date or
   date range. A comparison appears when the period ends before today and the preceding period of
   the same length has a positive total for the metric. Expiry and receivables charts show the
   time of the local snapshot and the date used to group it, in Kampala. **Excel** and **PDF**
   export the filtered report table.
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
| **Wholesale Desk → Settings → Receiving** | Allow automatic batch ids when an invoice and its pack show no batch | **On** (§14.5). Switch it off if you would rather block such lines |

**How a wholesale return works (so staff can explain it):** the credit first cancels whatever the
customer still owes on that invoice. Anything left over is paid back, in cash from the open shift
or by the original method (MTN MoMo, Airtel Money, card), unless you choose to keep it as credit
on their account. A walk-in customer has no account, so is always paid back.

**Pharmacist on duty:** if you switch the rule on, a pharmacist can sign in **on duty** (the **pharmacist on duty** control in the top bar, which appears only while the rule is on). That duty session **stays open until the pharmacist signs out of duty**; it does not end
when the till locks or another person signs in. Remind them to sign out at close.

---

## 7. Printers and labels

DawaTill prints through the **Windows print dialog** at the exact paper size, or, in the desktop app,
**straight to a printer you name** (§7.3). A receipt or label is built once and sent in the
background, so printing never holds up the next sale; if a print fails, the POS shows it and
**Reprint**.

### 7.0 Choose the printer model first

In the POS open **… (More) → Print setup**. At the top, pick the **Receipt printer model** and the
**Label printer model** from the list. Choosing a model fills in sensible settings for it, and you can
change any of them afterwards:

| What it sets | For |
|---|---|
| Characters per line (58 mm is about 32, 80 mm is 42 to 48), code page | the receipt |
| At the end of a receipt: cut (partial or full), or **No cutter** (tear off by hand) | the receipt |
| Cash drawer: opens only on a sale that includes cash (pin 2 is the usual; pin 5 for a few drawers) | the receipt |
| Receipt footer: a line of your own words above "Thank you" (optional, up to 120 characters) | the receipt |
| Language (TSPL), resolution (203 dpi, or 300) and label size | the label printer |

- **Receipt (ESC/POS):** Xprinter XP-58, XP-80 / XP-80C, XP-Q80; Epson TM-T20, TM-T82; Rongta RP80,
  RP58; Gprinter GP-58, GP-80; HPRT TP805; or **Generic 58 mm / Generic 80 mm** for any other. **Generic
  80 mm** is exactly what the app did before models existed (42 characters, partial cut, no drawer).
- **Label (TSPL):** Xprinter XP-365B, XP-420B; TSC TE200; Gprinter GP-1324D; or **Generic label printer
  (TSPL)**. Only 50 x 30 and 60 x 40 mm labels are offered. **Zebra (ZPL) is listed as "not supported
  yet"** and cannot be chosen.
- The values are the models' usual ones, not a promise: always press **Test receipt** / **Test label**
  (§7.3) and fix what is off. The test receipt prints a line of the chosen width, so you can see if the
  right edge is cut, and it opens the cash drawer if one is set up. A test shows the same thing on every
  printer: if a model's cut or width is wrong, correct it in the boxes below the picker.
- This is a setting of **this computer** (kept in the browser or the desktop app); it is not shared
  with another till.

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
5. **Two print dialogs.** With a receipt printer and a label printer both going through the Windows
   print dialog, each sale opens two dialogs (receipt, then labels). Use direct printing (§7.3) to
   remove them, or choose "None: print dose slips on the receipt" if you have no label printer.

### 7.3 Direct (raw) printing: no print window, much faster

By default the app prints through the **Windows print dialog**. In the desktop app you can instead
send the receipt, and the dispensing labels, **straight to a named printer** in the printer's own
language (ESC/POS for receipt printers, TSPL for label printers such as the Xprinter XP-365B). No
window opens, and the cashier is ready for the next customer at once.

1. Install each printer in Windows (its driver, §7.1) and note its **Windows name** (Windows
   Settings, Printers). A USB, network or serial printer all work, because the app hands the bytes
   to the Windows print queue as RAW data.
2. In the POS click **Print setup**. Under **Receipt printer (direct)** pick the printer from the
   list, and press **Test receipt**: a short test slip must come out ("DawaTill, Test print").
3. Under **Label printer (direct)** pick the label printer and set **Label printer speaks** to
   **TSPL** (Xprinter XP-365B, TSC and most label printers) or **ESC/POS** (a receipt printer used
   for labels). Choose the label size above, then press **Test label** (§7.4).
4. Make a real sale. The receipt (and any labels) print without a window.
5. **Fallback.** If the printer is off, unplugged or not found, the app prints that job through the
   Windows print dialog instead and shows a yellow note under Print setup saying why. Leave a
   printer on "Use the Windows print dialog" to keep the old behaviour for it. The setting is per
   PC; it is not part of the shop's data.

If a printer does not appear in the list, it is not installed in Windows (or it is a network printer
that is switched off). The printer name is also kept if typed by an earlier visit.

### 7.4 Label printer test (TSPL, Xprinter XP-365B or similar)

Label printers differ in three settings the app cannot know. The **Test label** prints an outline
box, the size, the print direction and the words "TOP edge is here" and "BOTTOM", on a label of the
size chosen in Print setup (50 x 30 mm or 60 x 40 mm). Check, and write down:

| Check | Expected | Actual |
|---|---|---|
| The outline touches none of the label edges and is not cut off | yes | |
| "TOP edge is here" is at the top, the right way up | yes (if it is upside down, tell the vendor: the print **direction** setting is flipped for your model) | |
| One label per press; the printer stops at the next gap | yes (if it prints a blank label or drifts, run the printer's own gap-calibration, then tell the vendor if it persists: the **gap or black-mark** setting) | |
| Text is dark enough to read | yes (if too light or too dark, tell the vendor: the **density** setting) | |

Then make a real sale with a dose typed (`1x3x5`) and check the dispensing label as in §7.2 step 4.
If a long dose does not fit one label it **continues on a second label** that says so: nothing is
cut off.

### 7.5 Setup template: configure a new client in one step

**Users → (your password) → Setup template** (owner):

- **Save setup template** writes one small file (`dawatill-setup.json`) with: the printer models and their
  settings, the receipt footer, the alert levels (global and per-category rules) and the roles you changed.
  It holds **no people, sales, products, stock, customers, licence, printer names or dispenser initials**,
  so it can be e-mailed. Check the receipt footer first: it is your own wording (a phone number, for example).
- **Load a setup template…** on the new install: pick the file, read the summary (printers, number of alert
  rules, and for every role exactly which permissions it would gain or lose, sensitive ones marked) and press **Load it**. Alert rules and roles go through the normal steps (they appear in the
  audit trail, and need the signed-in person's permission); the printer part is stored on that computer, which
  keeps its own Windows printer names. A file from another version of DawaTill, or anything that is not a
  setup template, is refused with a plain message and changes nothing.
- Typical order for a new client: install, activate (§1), create the owner, **load the setup template**,
  choose the Windows printers in Print setup (§7.3), press the two test buttons.

---

## 8. Barcode scanners

USB scanners and Bluetooth scanners in keyboard mode behave like a keyboard that types the code
and presses Enter. On Sell the POS recognises a fast scan even when the search box is unfocused.
On Products, Receive and Opening count, click the barcode or search box before scanning.

1. Plug in the scanner. Open the POS and scan any box: the line is added at once.
2. A GS1 DataMatrix code (the square code on many packs) picks the exact **batch** and checks its
   expiry. An expired code is **blocked with a red message**; this block cannot be turned off.
3. If a scanner adds a prefix or suffix, or types too slowly (some Bluetooth models), tell the
   vendor which model it is.
   **Test scan for the square code:** on Opening count, scan the square code of a pack that shows
   a batch, an expiry and a serial number. If the batch or expiry shows **from the pack code: check
   it** in amber, the scanner is leaving out the code's separators (often called GS or FNC1). The
   app then splits the code by a guess. Turn on "transmit GS / FNC1" in the scanner's setup (from
   its manual's setup codes, or ask the vendor) and scan again until the note is grey.
4. On Sell on a computer, use **Connect phone** to pair a phone for scanning. The dropdown next to
   it offers **This camera** to use the computer's camera or read a barcode from a photo. On Sell
   on a phone, tap **Scan with camera**. On Products, Receive and Opening count, use **Other phone**
   or **This camera**. Pairing for scans sends barcodes and photos to the computer. Use
   **Devices & sync** to set up a device that can see pharmacy records.
5. A pack with **no barcode** gets an in-store one that the scanner reads like any other (§14.3).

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

**Back up now to a file** saves an encrypted `.dawabak`. In the desktop app it is saved with no
questions asked into **Downloads\DawaTill** and the note shows the full path, how long it took and
how big it was (a second backup the same day gets "(2)" in its name and never replaces the first).
Copy it to a USB stick. Exports (Excel, PDF, "Export all my data") are saved the same way. The app warns if the last backup is more than 48 hours old
(owner setting).

### 9.3 Back up to Google Drive (optional, needs internet)

Do this once, with someone who can use a Google account. Nothing leaves the PC unless you do.

1. Go to the Google Cloud Console (console.cloud.google.com). Create a project for the pharmacy.
2. **APIs & Services → Library**: enable the **Google Drive API**.
3. **OAuth consent screen** (in the newer console: **Google Auth Platform → Branding / Audience /
   Data Access**): user type **External**, app name "<pharmacy name> backups", add only the scope
   `.../auth/drive.file`.
4. **Publish the app: Audience → Publish app → In production.** Do not skip this. An app left in
   **Testing** makes Google **expire the sign-in after 7 days**, so the backups would quietly stop
   after one week and the "backup overdue" warning would be the first sign. With only the
   `drive.file` scope (the app can see just the files it creates), publishing needs **no Google
   review**: confirm the pop-up and the status must read **In production**. Add your own account
   as a test user as well if Google asks.
5. **Credentials → Create credentials → OAuth client ID**, type **Desktop app**. Copy the **Client ID**
   (and the client secret Google shows; for a desktop client it is not confidential).
6. In the app: **Backups → Connect Google Drive**, paste the Client ID (and secret), click
   **Open Google to approve**. In the desktop app this opens your **normal browser** (Edge, Chrome).
   If it does not, or you want to sign in on **another computer or phone**, press **Copy link**, send
   or paste the link there, and sign in and allow.
7. The browser then shows "can't reach this page" or a similar error. **That is expected.** Copy the
   whole address from the address bar and paste it into the app (from another computer too: type or
   send the address).
8. **One live test:** click back up to Drive, then open Google Drive in a browser and check that a
   folder **Dawa backups** contains `dawa-snapshot-….dawabak`. Write the date and time of this
   test in the table in §11.
9. After that, changes are sent every 15 minutes and a full copy once a day, always encrypted. With
   no internet it catches up when the internet returns. **A week later, check once more** that the
   last Drive backup is recent (Backups page): if it stopped after 7 days, the app in step 4 is still
   in Testing.

### 9.4 Restore test (do once, on a spare PC or a second profile)

1. Install the app on a second PC. On the first screen choose **Restore from a backup**.
2. Pick the `.dawabak` file (or Google Drive) and enter the passphrase (or the 24 words).
3. The app checks the restored data. It then asks the owner for a **new PIN and password**
   (backups never contain them) and for the licence of the new PC (§3).
4. Set the other users' PINs again from **Users**. Note the restore time shown on the screen.
5. **If it says "Update the app first":** the backup was made by a newer version of DawaTill than
   the one you installed (or holds records this version does not know). Nothing was changed.
   Install the newest installer on this PC, then restore again.

---

## 10. The data capture kit (40 invoices and 60 pack photos)

Real supplier invoices and pack photos make the reading of invoices and packs better. **With the
tick-box consent, only**: the pharmacy chooses what to share. Nothing is sent anywhere automatically.

**For each supplier invoice** (aim for 40, from as many different suppliers as possible):

1. **Receiving (GRN)** → choose the supplier → take a **photo** of the invoice (or load a PDF or
   spreadsheet). Take it flat, in good light, one page at a time.
2. Check and correct the lines in the grid (this is the normal receiving job). The invoice
   total must agree. A line whose item is not in the catalogue yet shows **BLOCKED: select a
   catalogue product, or choose + New product**. In that line's product list choose
   **+ New product…** (or use **+ New product** at the top of the screen). The Quick Add form opens
   with the name, pack and barcode taken from the line. **Start typing the brand or generic name:**
   the offline drug dictionary (the NDA register of human medicines) suggests matches; pick one and
   the brand, generic, strength, dosage form, pack units and manufacturer are filled in (§14.1).
   Check every field, set the **price** yourself, and **Save Product**: the line is matched to the new
   product and the block goes away. The register only suggests: nothing is saved until you save.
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
> red, do **not** go live: send the numbers to the vendor, who can lighten the rest. (The search index
> and the product list already load **while the PIN is typed**, and are kept when you switch
> screens; a sale updates the shelf at once and re-reads only the products sold. So the stopwatch
> in row 4 is the honest test.)
>
> **The Speed check is not the go / no-go for the report rows.** On a new pharmacy the ledger is
> nearly empty, so the **report rows are timed "on your current data"** and look fast whatever
> happens later. They are marked so on the screen. What the Speed check really measures on the PC
> itself is the PIN check, the 20,000-product search and the backup passphrase. Reports over two
> years of trading are proven separately by the automatic tests on a generated 2-year ledger, and
> row 9 below re-checks them on the pilot's own data once it exists.

Do these once, with nothing else running, and write the numbers in. Send the page back to the vendor.

| # | What | How | Budget | Measured |
|---|---|---|---|---|
| 1 | Search while typing | POS: type `pcm`, then `amox 500` slowly; results should be on screen before the next key | < 50 ms (feels instant) | |
| 2 | Scan to line | Scan 10 packs, one after another | < 100 ms each (line appears as the beep ends) | |
| 3 | 3-item cash sale | Stopwatch: scan 3 packs, press **F9** (exact cash), receipt starts printing | < 10 s, at most 12 keystrokes/scans | |
| 4 | Cold start | Close the app. Stopwatch: open it, sign in, search works | < 3 s desktop | |
|  | (cold start, in the app) | After that start, open **Backups, Speed check**: the line **This start-up** shows the seconds to the sign-in screen and to a ready Sell search on this PC. Send it with the stopwatch time. | sign-in screen < 1.8 s | |
| 4b | Receipt to next scan | After a sale's receipt starts printing, scan the next pack at once | the line appears at once (< 1 s) | |
| 5 | **Speed check** | **Backups → Speed check → Run**. Write each row: PIN check, 20,000-product search build and p95, backup passphrase (Argon2id); the report rows are "on your current data" (a small ledger now: note them, do not treat green as proof) | PIN check < 0.5 s; search p95 < 50 ms; Argon2id < 10 s; reports < 5 s | PIN ___ ms · search ___ ms · Argon2id ___ s · sales by day ___ s · by product ___ s · by category ___ s · by staff ___ s · valuation ___ s |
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
| DawaTill asks to be activated again, or starts empty, on a PC that already had it | Most often someone signed in to **another Windows account**: sign out and use the shop's usual account, where the records are (§2). Do not activate it on the second account: that takes another seat |
| Activation says the licence is invalid | The installer's trusted key (§1.2) differs from the key that signed it. Rebuild the installer after setting `LICENCE_PUBLIC_KEYS` |
| Activation says "All 3 seat(s) are in use. Remove a device first" | A licence allows a fixed number of PCs (`--seats`, 3 for the pilot). Each activated PC takes one, including a test PC or a PC that was reinstalled (it gets a new device identity). To free one: on your computer run `node packages/licensing/dist/cli.js remove-device --key ~/dawa-vendor-keys/licence-signing.secret.hex --licence pilot.licence.json --device-id <the old PC's id> --out pilot.licence.json`. The device ids are listed inside the licence file (`devices`). Then re-sign the new PC's request (§3). Or issue the licence with more seats. |
| Cannot sell, banner says read-only | A subscription ended more than 30 days ago. Install the renewed licence on the **Licence** page (works even when read-only). Exports still work |
| "SAFETY BLOCK" on a scan | The batch is expired, recalled, quarantined or damaged. This is deliberate. Take it off the shelf. Releasing a quarantined batch needs a user with the "release stock" permission |
| Search finds nothing | Check **Caps Lock**, try the generic name, or **Alt+N** to add the product. Newly added products appear at once |
| Receiving says "BLOCKED: select a catalogue product, or choose + New product" | The item is not in the catalogue. In that line's product list choose **+ New product…**, check the form, **Save Product** (§10 step 2). The line is matched to the new product. A product already in the catalogue is chosen from the same list |
| Receiving says "BLOCKED: … batch number is required" | Neither the invoice nor the pack was read. Type the batch from the invoice or the pack, **scan the pack**, or tick **No batch on invoice** on that line (§14.5). The expiry is still required |
| Receiving says "marked No batch on invoice, but there is no batch yet" | The owner switched off automatic batch ids. Scan or type the batch from the pack, or ask the owner to switch them on again (Wholesale Desk → Settings → Receiving) |
| Opening count says "N unit(s) from this batch were sold after it was counted" | You tried to delete or correct a counted line that has since sold. Leave the line and fix the number with a stock adjustment (§14.2) |
| Scanner types into the wrong place | Click the search box once. If it still fails, note the scanner model for the vendor |
| Receipt prints nothing | **Print setup** → check the Windows default printer; use **Reprint** on the POS. The sale itself is saved either way |
| Receipt prints twice | Two print dialogs: see §7.2 (5) |
| Labels cut off or shifted | Record the geometry (§7.2) and tell the vendor |
| I forgot a user's PIN | The owner resets it from **Users** (asks for the owner's password). A forgotten **owner** PIN can be reset only by another owner. With a single owner, make a second owner account at the start (§5) so this cannot lock you out. The last resort is to restore a backup, which asks for a new owner PIN and password (§9.4) |
| Wholesale return: "Pay the customer back UGX …" | The invoice is already paid, so the return value must be paid back (cash needs an open shift; or choose MoMo/card). Or choose "Keep any excess as account credit" |
| Wholesale return: "Nothing to pay back" | The invoice still owes money; the credit just reduces it. Leave the pay-back at zero |
| Backup says "overdue" | Make a backup (§9). The warning clears itself |
| Restore says "Update the app first" | The backup was made by a newer DawaTill than the one on this PC, or holds records this version cannot read. Nothing was changed. Install the newest installer, then restore (§9.4) |
| Backups to Google Drive stopped after a week | The Google app is still in **Testing**: set it to **In production** (§9.3 step 4), then connect again |
| A report says a date before today is not available | Stock value, expiry at risk and receivables show **the position now**; they cannot show how it stood on a past day. Choose today (a later date projects the same figures forward) |
| An alert e-mail never arrives for someone | E-mail goes only to people who are switched on and whose role has "Use the notification centre"; and the **value at cost** is shown only to people with "See costs and profit" (§5) |
| Receipt printer is chosen but prints through the Windows window | The app could not reach the named printer (off, unplugged, renamed) and used the print dialog instead; the yellow note under **Print setup** says why (§7.3) |
| Backup restore says wrong passphrase | Try the 24-word recovery key. Passphrases are case-sensitive |
| Reports page missing for a user | Their role lacks **"Open business reports"** (§5) |
| PC very slow | Close other programs. Check free disk space (needs at least 2 GB). Run the **Speed check** (§11) and send the numbers |
| Power cut during a sale | Restart. A sale that was completed is there; a half-built cart is restored |
| Updates: "Updates from inside the app are not set up in this copy" | This copy was built without the update key (older or test build). Install the newest installer once (§15.2); after that **Update now** works |
| Updates: "The backup before the update did not work, so the update was NOT started" | Nothing changed. Fix the backup first (§9: passphrase set? disk space?), then try again |
| Updates: "The update did not pass the safety check" | The file was not signed with DawaTill's key (or was damaged on the way). Nothing was installed. Try again later; if it repeats, tell the vendor |
| Updates: "Could not reach the update server" | The PC is offline or the internet is blocking downloads.dawatill.app. Selling is not affected; try again when online |
| Update stays at the same percentage for several minutes | Close DawaTill and open it again, then press **Update now** again. Nothing is lost (§15.1) |
| DawaTill does not open after an update | Run the installer from the USB stick over the top; the records are kept. See §15.1, "If DawaTill does not open after an update" |
| Sync dot: "Offline, N changes waiting" | No internet on this device (no data bundle?). Keep selling: everything is sent when it is online again. Nothing is lost |
| Sync dot: "Sync stopped: Another device has a newer version of the app" | Update this device (§15), then it continues where it stopped |
| Sync dot: "Sync stopped: … tamper check" or "two different histories" | Do not reset anything. Make a backup (§9.2) and call the vendor with the message on **Devices & sync** |
| Sync dot: "The cloud refused this device" | The licence no longer includes cloud sync, or the cloud refused it for the reason shown. Check with the vendor; selling on this device is not affected |
| Sync dot: "This device is no longer on the pharmacy's licence" | The vendor removed it (a lost or replaced till). Changes made on it and not yet sent stay on it. To use it again: **Add a phone or another computer** from the PC, or ask the vendor to add it back. **A lost, stolen or replaced device still holds the sync key: the owner changes the sync key (rekey) after the removal** |
| Sync dot: "Changes from other devices show when the till is free" | Normal. Another device's changes need the database for a few seconds; this waits until no cart is open and nobody has typed for 30 s, or press **Sync now** on Devices & sync with no cart open. It also happens at each shift close |
| Devices & sync: "Barcode … was given to two products" | Two devices gave one barcode to different products while offline. Scanning it adds neither: search the product by name. Fix it on the Products screen: give the other product its own barcode |
| A new phone says "Not ready yet" | The vendor has not added it to the licence yet, or the PC has not synced since. Wait a minute and press **Get my licence** again, or paste the licence |
| A restored PC is slow to sync the first time | After a restore the PC downloads everything once more (§9.4). Leave it online |
| Anything else | Do not delete data (the folder in §2). Make a backup (§9.2), note the exact message, and call the vendor |

---

## 13. Windows code signing (removes the warning)

Until the installer is **code signed**, Windows SmartScreen warns on first run (§2). Everything works
with the warning; signing is about trust, not function. When you want to remove it:

1. **Buy a code-signing certificate** from a certificate authority (an *OV* or *EV* certificate for
   Windows). EV certificates remove the SmartScreen warning immediately; OV certificates build
   reputation over weeks. Expect an identity check on the company (the pilot pharmacy's
   legal name) and a yearly fee. The certificate is delivered as a `.pfx` file (or on a hardware
   token, which needs a different, local signing step: ask the vendor).
2. **Encode the file** on your computer: `base64 -w0 pilot.pfx > pilot.pfx.b64` (on Windows
   PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("pilot.pfx"))`).
3. On GitHub: **Settings → Secrets and variables → Actions → Secrets**, add:
   - `WINDOWS_CERTIFICATE`: the base64 text
   - `WINDOWS_CERTIFICATE_PASSWORD`: the certificate's password
   - optionally the variable `WINDOWS_TIMESTAMP_URL` (default: DigiCert's free timestamp server,
     contacted **only while the installer is being built**; the app never calls it)
4. Run the **Windows Desktop Build** workflow again. With the secrets present it imports the
   certificate on the build machine, signs the installer, and **checks the signature**; without
   them it builds unsigned, as before. The `.pfx` is deleted from the build machine at once and is
   never stored in the repository. Only builds of `dev/phase-1` or the default branch are signed;
   pull request builds, and runs started from any other branch, are always unsigned.
5. Delete the `.pfx` and the base64 text from your computer when done, keeping the original in your
   safe place.

---

## 14. Onboarding a pharmacy with no records

For a pharmacy that opens on DawaTill with **no stock list at all**, some packs with **no barcode**,
and some supplier invoices with **no batch numbers**. Everything below works with no internet, and
**selling keeps working the whole time**: you do not close the shop to count.

**The order that works** (the same advice, in steps):

1. Day 1, morning: set up as in §2 to §9. Sign in as the **owner**.
2. Create products by **typing a name** and picking from the drug dictionary (§14.1). Never type a
   whole product by hand if the dictionary has it.
3. **Count the stock section by section** while you sell (§14.2; with staff phones and no scanner, §14.2a). **Fast movers first**: the shelf
   behind the counter and the fridge, the 50 or so items sold every day. Those are the ones the
   till needs most.
4. **The rest over the next two or three days**: one shelf at a time, five to ten minutes at a time
   between customers. A shelf not counted yet is simply not in the system yet; selling it still
   works (below).
5. New **deliveries** go through **Receive** from day one (§10 and §14.5), not through the count.
   The count is for what was already on the shelves.
6. Print **in-store barcodes** for the packs that have none (§14.3) and keep the **scan book** at
   the counter (§14.4).

### 14.1 The drug dictionary (autocomplete)

DawaTill carries a copy of the NDA registers: human medicines (the November 2026 list, plus the
February 2024 registrations that are no longer in it), human herbal medicines and local traditional
herbal products (5,095 entries in all). It works offline, and it is a **reference, not your catalogue**: it never creates a product or any stock
by itself.

- Wherever a product is created (**Add product**, **+ New product…** on Receive, and the count
  screen), type a brand or generic name. Matching register entries appear under the box.
- Pick one: the **brand, generic, strength, form, pack units** (box, strip or blister, tablet) and
  **manufacturer** are filled in, with the NDA number kept on the product. A line "From the NDA
  register" shows where they came from; **Not this one** clears it.
- **You still confirm every field and set the price.** Where the register has several pack sizes,
  choose the one you stock. The register does not give a price or a regulatory class, so those are
  yours.
- A note on pack sizes: the register writes a tablet blister pack as for example `1x10x12` (a box of
  10 blisters of 12 tablets, 120 tablets in all). The total is always right; if the strip or blister
  size shown looks wrong for your pack, correct **Units per strip / blister**: the field is always
  editable.
- A suggestion marked **Not in the current NDA register** comes from the older 2024 list. It is
  there because you may still hold stock of it; check the pack before you use it. Herbal entries
  have no generic name or strength: nothing is invented, so those fields stay empty for you to fill.
- A newer register (NDA publishes one now and then): see §14.7.

### 14.2 Count opening stock, shelf by shelf

**Products → Count opening stock** (owner, pharmacist and stock clerk may use it; a cashier cannot).

1. Type a **section name** (Shelf A, Fridge, Back store). It is optional. **Start counting**.
2. For each item on the shelf: **scan its barcode**, or type its name. You see your own products
   first, then register entries that are not yet in your catalogue (marked **New · from NDA
   register**). A product that is not in the catalogue is created right there, prefilled from the
   register (§14.1) and with its price set by you.
   **A pack with a 2D code (GS1 DataMatrix)**: scan the 2D code instead of typing. It finds the
   product by its barcode and fills the **batch** and **expiry** from the pack; both are marked
   *from the pack code* and stay editable (editing one removes its mark). The serial number in the
   code is never used as a batch. The same happens on **Receive**: scan the box in *Scan-to-tick* and
   a blank batch or expiry on the matching line is filled and marked.
3. Enter the **quantity** in any unit (boxes, strips, pieces), the **expiry** (required: type
   `06/2028`), the **batch** if the pack shows one, and the **cost** if you know it (both optional).
   **Enter** adds the line. A pack with no batch number gets an **automatic batch id** (§14.5).
4. The list under the box shows everything counted in this section. **Edit** or **Delete** a line
   until you press **Finish section** (a line whose batch has since sold cannot be deleted: adjust
   the stock instead). **Finish section** closes it; start the next shelf.
5. **If the PC restarts or the power goes in the middle**, open the count again: every line already
   added is saved, and the section is waiting under **Not finished yet**.

What the count does (so the numbers make sense): each line becomes a batch with an **opening
stock** movement, like a delivery with no supplier. The product page then shows the quantity. You
**do not** need to enter old sales: if something was sold before you counted it (the till let you
sell it on "no stock"), the count already reflects it, because you count what is on the shelf **now**.
Anything sold between the moment you counted an item and the moment you pressed Enter is taken off
the new batch automatically. The screen tells you how many were already sold before the count.

If the same product is already counted, or already holds stock, the screen warns you before you add
more. Count each product once per shelf; a second shelf of the same product is a second line.

**If a product is kept in more than one place (the shelf and the back store), count both places in
the same sitting, while the shop is quiet.** A sale made after the shelf was counted is taken from
the counted batch even if the pack really came from the back store; counting the back store later
then subtracts it a second time. Counting every place of the same product together avoids this.

**Expired stock** you find during the opening count is counted too (so it is on the books), with a
note that it cannot be sold. Use **Expiry review** to quarantine or write it off.

**Correct stock after the opening count.** In **Products**, open the product’s menu or edit
screen and choose **Adjust stock**. Enter the quantity you counted in the unit shown for each
batch. For stock in a new batch, choose **Add found batch**, enter the pack’s batch number and
expiry, and enter the quantity. Medicines need an expiry. A found batch takes the product’s
last known non-zero batch cost, or zero if there is no recorded cost.

Choose a reason and add a note if you select **Other**. Check the difference on each row and
the total, then save. The audit shows who made and approved the change and what they counted.
An adjustment that empties a batch or changes more than UGX 50,000 of stock at cost requires
an owner or pharmacist-in-charge with stock adjustment permission to approve it. If they are not
the person making the adjustment, they enter their own PIN. Ordinary adjustments can reduce expired or blocked stock. Reopen the form
and check the quantities if stock changes while you are counting.

**Review offline changes.** In **Products → Stock Review**, each affected batch appears once.
If a till could not tell whether a shelf count included activity on another till, the combined
ledger balance can temporarily differ from the shelf count or become negative. The till keeps the
original sale and count records. If two tills found the same product, batch number and expiry
offline, the row shows the combined ledger balance for both receipts. Check the observed count
and activity on the row, count the physical batch again, and choose **Confirm shelf count**. The same approval rule applies to the correction.
The audit records the confirmation even if the ledger quantity was already correct. A later
offline change that the confirmation could not account for can open the batch for review again.

The ledger stays at version 1. Older tills continue to apply the same stock movements and sales.
The Stock Review screen and the extra count details in the audit require the updated app.

### 14.2a Count with staff phones (no scanners needed)

Use this when several people count at once and you have no barcode scanner. Each person uses their
**own Android phone** (Chrome) to scan packs with the camera. The phones **do not need the licence,
the internet (after the first time) or a cable**, and they **cannot sell, print receipts or change a
price**: they only count. The count travels as a small file that you send to the computer and
review there. Several phones can count different shelves at the same time.

**On the computer** (owner or pharmacist), **Products → Count opening stock → Count with phones**:

1. **Save count pack.** This makes one small file with your product names, barcodes and pack sizes.
   It has **no prices, no sales, no customers and no stock numbers**. Send it to each phone by
   WhatsApp, Bluetooth or a USB cable. (On some Windows PCs a **Share to a nearby phone** button also
   appears.)
2. The same screen shows a **QR code** and a web address. On each phone, open Chrome and scan the
   code with the camera (or type the address), **while the phone has internet, once**. Then use
   Chrome's menu **Add to Home screen**. After that the page opens with no internet at all.

**On each phone** (the person counting):

1. Open the page, press **Open the count pack file** and pick the file you were sent.
2. Type **your name** and the **shelf or section** you are counting. **Start counting**.
3. **Scan** each pack with the camera (**Scan**), or type the name or barcode. Enter the **quantity**,
   the **expiry** (`06/2028`) and the **batch** if the pack shows one, exactly as on the computer
   (§14.2). A pack that has a 2D code fills the batch and expiry for you, marked "from the pack code":
   check them against the printing. A pack already counted on this phone warns you.
4. A barcode that is **not in your list** is kept as a **new item**: type its name (suggestions from
   the drug register appear) and the details; the computer will create it later.
5. Everything is saved on the phone as you go. If the phone restarts or has no signal, nothing is lost.
6. When the shelf is done press **Send count**. Choose WhatsApp (or Bluetooth, Drive) and send the file
   to the computer's owner. If no share list appears, the file is saved in the phone's **Downloads**
   (open the **Files** app, then Downloads): send it from there. A new shelf: **Start a new section**.

**Back on the computer: Products → Count opening stock → Import a phone count**:

1. Open the file. You see **every line**: the product it matched, quantity, expiry and batch. Nothing
   has changed yet.
2. Read the notes in red or amber:
   - **New item: create the product first.** Press **Create this product…**: the name and barcode
     are filled in; you **set the price** as for any new product. The line then joins the product.
   - **Same product, expiry, batch and quantity already counted**, or **This product is already
     counted elsewhere**: another phone, or the computer, counted it. Exact repeats start unticked.
   - **Expired**: counted, but blocked from sale (write it off from stock adjustment).
   - **This product has no such unit**: pick the right unit from the list on that line.
   - **Counted before the count pack was made**: the phone's clock is probably set wrong (for
     example a day behind). Each line shows its **counted time**. Sales rung up before that time
     are treated as already gone from the shelf, so a wrong clock can take them off twice. Fix the
     phone's date and time, or count again.
   - **Changed on the phone after it was imported**: someone corrected a line after sending it. The
     computer keeps what it imported; fix the difference with a stock adjustment.
3. Untick any line you do not want. Press **Import**. The lines become normal opening stock, the same as
   if you had counted them on the computer, with the **phone's counting time** and the **counter's
   name** in the audit (Users → Audit). Anything sold between the time the phone counted and now is
   taken off automatically, exactly as in §14.2.

Good to know:

- **A file can be imported only once.** If you open it again you are told it was already imported. Lines
  you left unticked are not imported; ask the phone to send its count again if you want them (lines
  that were already imported are recognised and skipped, not counted twice).
- If the computer loses power during an import, open the **same file** again: it carries on where it
  stopped and does not double anything.
- An imported line cannot be edited, like any finished section: correct it with a stock adjustment.
- The count file is checked when you open it. A file that was cut short, changed or damaged on the
  way is refused with a clear message: ask the phone to send it again.
- Count a product kept in two places (shelf and back store) in the same sitting, whichever phones are
  used (§14.2).
- The phone does not know your sales or prices, and the count pack stays on the phone until you
  clear Chrome's data for the site.

### 14.3 Products with no barcode: in-store barcodes

**Products → "…"** (top right):

- **Give every product without a barcode one**: after a confirmation, each product with no barcode
  gets a unique **in-store barcode**. These are normal 13-digit barcodes beginning with **2**, the
  range reserved worldwide for a shop's own use, so they cannot clash with a manufacturer's code.
  For a single product use the **…** on its row: **Make an in-store barcode**.
- **Print stickers**: after the codes are made, **Print N stickers** sends small shelf or pack stickers
  to the label printer (set up in §7; with no label printer the print window opens, and **Save as
  PDF** also works). The product's own **…** menu prints one sticker. Stick it on the pack or shelf
  edge. Scan it at the till like any barcode.
- Searching by **name** works exactly as before; the barcode is an extra way to find the product.

The code is made on this PC and never leaves it. If you run two tills later, make the codes on one
till.

### 14.4 The scan book

**Products → "…" → Print the scan book (A4)**: sheets with the product name above its barcode, 36 to
a page, in alphabetical order, with the first and last name of each page at the top. Put it in a
folder at the counter; when a pack has no barcode, **scan it off the sheet** instead of typing. The
default book lists the in-store barcodes; the second entry lists every product with a barcode. Print
it again after adding many products. It prints through the print window (and **Save as PDF**).

### 14.5 Supplier invoices with no batch numbers

On **Receive**, a line that shows no batch on the invoice:

1. Tick **No batch on invoice** on that line.
2. When you tick the line, **scan the pack** (a square DataMatrix code carries the batch) **or type the
   batch** from the pack. That batch is used, exactly as for any line.
3. If the pack has **none either**, leave the batch empty. When you post, the system makes an
   **automatic batch id** such as `NB-KAMP-20261202-1` (the supplier's first letters, the date, a
   number). It is **flagged as automatic** in the data and on screen.
4. **The expiry date is always required**, with or without a batch. Without it first-expiry-first-out
   and the expiry block cannot work.
5. **A recall cannot find an automatic batch by its batch number**, because the number means
   nothing outside your shop. If a supplier recalls a batch, recall by product and delivery date,
   and look at the **auto** tag on the stock lines.

The owner can switch automatic batch ids off (**Wholesale Desk → Settings → Receiving**); every line
then needs a real batch from the invoice or the pack. The blocked message always says how to fix
the line: type it, scan the pack, or tick **No batch on invoice**.

### 14.6 The same on one page (checklist)

| When | Do | Where |
|---|---|---|
| Day 1 | Fast movers: count the counter shelf and fridge | Products → Count opening stock |
| Day 1 | New deliveries | Receive (tick **No batch on invoice** where needed) |
| Day 1 to 3 | One shelf at a time, finish each section | Count opening stock |
| Day 2 | Give barcodes to the packs that have none, print stickers | Products → "…" |
| Day 2 | Print the scan book, put it at the counter | Products → "…" |
| Day 3 | Back up (§9), check Reports → stock value against what you expect | Reports |

### 14.7 When NDA publishes a newer register (vendor computer)

Put the new file in `data/reference/nda/`, named for its list and month, and keep the older files
beside it (an older registration is kept and marked "not in the current register"):

| List | File name |
|---|---|
| Human medicines | `nda-register-human-YYYY-MM.xlsx` |
| Human herbal | `nda-register-herbal-human-YYYY-MM.csv` |
| Local traditional herbal | `nda-register-local-traditional-herbal-YYYY-MM.csv` |

Then:

```
pnpm build                 # the build script uses the compiled core
pnpm nda:build             # reads every file in that folder, writes apps/web/src/reference/nda-dictionary.json
pnpm nda:check             # (CI does this) fails if the committed file is not what the files build
```

Commit the new `nda-dictionary.json`. The newest month of each list is "current"; where a number is in
several months the newest wins. The script prints the files, the entries per list (and how many are
not in the current register), and lists any row it skipped, forms it could not map to a DawaTill
form, and pack sizes it could not read. Existing products keep their data; the dictionary only
changes what is suggested from then on.

### 14.8 Items that are not medicines (cannulas, syringes, gloves, pads, sunscreen ...)

A pharmacy sells many things that are not medicines, and the count and Receive handle them.

- In **Add product** (and **+ New product…** on Receive, and the count screen), the first question is
  **What is it?** : Medicine, Medical device / consumable, Cosmetic / personal care, Supplement, or
  Other. Typing a name such as `cannula`, `syringe` or `gloves` offers the **Common non-drug items**
  list built into the app (marked as such, next to the NDA register's matches). A consumable is never
  matched to a drug.
- For a non-medicine the form **hides the generic, strength, dose form and class**, and there is **no
  dispensing label and no dose row at the till**. The list only gives names and unit names ("piece",
  "box"): **you type how many are in a pack and the price**, nothing is guessed.
- **Expiry is optional for a non-medicine**: tick **No expiry on it** in the count, or **No expiry**
  on a Receive line. For a **medicine the expiry is always required**: the tick is not offered, and
  the system refuses it even if sent another way.
- With **no expiry**, selling takes stock that has an expiry date first, then the no-expiry stock
  **oldest received first**. No expiry alert is ever raised for it; it shows as **No expiry**. Low-stock
  alerts, the stock value and the sales reports include it, grouped under its kind (for example
  "Medical devices / consumables").
- A cannula with no batch number on the pack gets an automatic batch id like any other item (§14.5).

### 14.9 Removing, discontinuing and reactivating a product

Nothing in the books is ever deleted: every sale, receipt and stock count stays as it was. So a
product you no longer want is handled in one of two ways, and the app picks the right one for you.
Open **Products**, find the product, press **…** on its row and choose **Edit product…** or
**Remove or discontinue…**. Only the **owner and the pharmacist** may do this (the owner can allow
other roles in Users & roles; a role already customised keeps its saved list, so tick **Remove,
discontinue or reactivate a product** for it there).

- **Remove** is for a product that **never had anything happen to it** (added by mistake, or a
  duplicate). It disappears from search, Sell, Receive and counts. You type a reason; the removal is
  kept in the audit trail with your name. It cannot be undone, but you can simply add the product
  again.
- **Discontinue** is for a product that has **stock, sales, receipts or counts behind it**. It is
  hidden from search, Sell, Receive matching and new counts, but all its history and your reports
  stay as they are. Tick **Show discontinued products** on the Products screen to see it again, and
  use **Reactivate product…** to put it back.
  - If it **still has stock on hand**, the app warns you and asks you to type `DISCONTINUE`. That
    stock **stays on hand and stays in your stock reports and stock value**; discontinuing does not
    sell it or write it off. Deal with it through the normal stock adjustment or write-off steps.
- **At the till**, scanning the barcode of a discontinued product shows **"Discontinued product:
  … cannot be sold"** instead of adding it or saying the barcode is unknown. A sale, a Receive line
  or a wholesale invoice that includes a discontinued product is refused until it is reactivated.
- **Changing what kind of product it is** (for example Other to Cosmetic) is in **Edit product…**.
  A product cannot be changed **to Medicine** while it holds stock with **no expiry date**, because
  a medicine always needs an expiry: sell, adjust or write off that stock first.
- Adding a product now needs a **price**, or you tick **No price yet** on purpose (it is saved at
  UGX 0 so you can set it later). **Alt+N** opens Add product once; pressing it again while the form
  is open leaves what you typed alone.

---

## 15. Updating the app (one click, from inside DawaTill)

From version 0.3.0 the app can update itself. You do **not** build an installer and carry it on a USB
stick any more: you press a button.

### 15.1 For the owner: updating a till

1. Open **More → Licence**. At the bottom, under **Updates**, you see the version you are using.
2. Press **Check for updates**. If a newer version exists you see its number and **What is new**.
3. Choose a quiet moment with no customer waiting. The update is about 23 MB, so it can take a few minutes on a slow internet line, and when it is ready the app **closes and opens again by itself**. Finish any sale first and do not sell until it is back.
4. Press **Update now**, then **Yes, back up and update**.
   - The app first makes an **encrypted backup file** (the same as **Back up now**). If the backup does
     not work, **nothing is updated** and the screen tells you why. You must have set your backup
     passphrase first (§9.1).
   - It then downloads the update, checks that it is genuine (it must be signed with DawaTill's own key,
     otherwise it is refused), installs it, closes and opens again by itself.
5. Sign in as usual. Your products, stock, sales, users, settings and licence are all still there:
   an update never touches your data file. If the new version changes how data is stored, the app
   upgrades it the first time it starts, as it always does.

Good to know:

- **Nothing updates by itself.** It only happens when you press **Update now**. The app does not check
  for an open shift or a sale in progress: that is why the screen asks you to pick a quiet moment. (A
  half-built cart is restored after the restart, as after a power cut.)
- **A small button "New version … is ready"** appears at the top when an update exists. The app looks
  quietly a short while after you sign in, only when the computer is online, and says nothing if it
  cannot reach the internet. It never slows down selling. Untick **Tell me when an update is available**
  on the same screen if you prefer not to be told.
- **No going backwards.** The app refuses an older version than the one it has.
- Only the **owner** sees the Updates section by default, because an update makes a backup first and backups are an owner permission (§5). If you want a pharmacist to update too, give that role the permission "Set up, run and restore encrypted backups".
- If the screen says *Updates from inside the app are not set up in this copy*, this copy was built
  before the update key existed (or is a test copy). Install the newest installer once; after that
  updates work from inside the app.

<!-- TODO(R6-S2): once the update screen stops a download that makes no progress by itself,
replace the next paragraph with what the screen then says. -->

**If the update stays at the same percentage for several minutes,** close DawaTill and open it
again, then press **Update now** again. Nothing is lost: the backup was made first, and nothing is
installed until the whole update has arrived and passed its check.

<!-- TODO(R6-S3): once the app keeps the installer of the version before for recovery, describe
that here instead of the USB stick. -->

**If DawaTill does not open after an update:**

1. Restart the PC once and try again.
2. Still not opening: plug in the USB stick and run the **newest installer** on it, over the top
   (§2). Do not uninstall first. Your records are kept: they are in the folder in §2, which the
   installer does not touch.
3. Open DawaTill and sign in. If it says **"This database is newer than this app"**, the update had
   already upgraded your records: ask the vendor for the installer of the new version, and run it
   the same way.
4. Never tick **"Delete the application data"** if Windows offers it (§2).

### 15.2 For you (the vendor): releasing an update

Each brand has its **own** feed, so the pilot pharmacy only ever receives pilot-brand builds (with the real
licence keys), and the generic installer only generic ones:

| Brand | Feed the app checks |
|---|---|
| default (public installer) | `https://downloads.dawatill.app/updates/default/latest.json` |
| pilot | `https://downloads.dawatill.app/updates/<channel>/latest.json`, where `<channel>` is the `PILOT_UPDATE_CHANNEL` secret (docs/pilot/BRAND_OVERRIDE.md) |
| a future brand `<name>` | `https://downloads.dawatill.app/updates/<name>/latest.json` (add `brand/<name>.json`) |

To release:

1. Raise the version in all four places (§1.3; `pnpm test:scripts` checks they agree).
2. Optional but kind: write what changed, in plain words, in `apps/desktop/updater/notes/<version>.txt`
   (for example `0.3.1.txt`). The owner sees it under **What is new**. Without a file the screen says
   "This version has improvements and fixes."
3. Merge to the default branch. The workflow **Publish public installer** builds **every** brand pack
   in `brand/`, signs each update with the update key and publishes it to that brand's feed. A version
   that is already published is never replaced unless you start the run with **republish** ticked, and a
   feed never moves back to an older version. (To publish only some brands, set the repository variable
   `UPDATE_BRANDS`, for example `default,pilot`.)
4. The next time a pharmacy opens **Licence → Updates** (or after its quiet check), it finds the new version.

**One-time setup:** the update signing key (docs/hosting/CLOUDFLARE.md, "In-app updates", U1 to U6).
Until it is done the workflow builds the update files and **skips publishing them with a warning**; nothing breaks.

**The release gate.** Nothing is uploaded (public installer or in-app update) unless, in the same run:

- the **update and start-up test** passed for that exact commit: on Windows, version N goes through the
  start-up smoke test (first run, activation, a sale, exports, a backup and a restore), then updates
  itself to N+1 from a local feed and keeps its data (the job "Release gate (update and start-up
  test)", the same test as the workflow **Desktop update test**);
- each **exact installer** about to be published was installed and started on Windows: its window
  opened and it was still running 20 seconds later. The upload checks the file's SHA-256 against
  that check, so a file that was not started is never published.

If either fails, the run is red and nothing reaches the pharmacies. The **Desktop update test** also
runs every night on the default branch, so a broken updater shows up even on days nothing is released.

**Releases are live: set `RELEASES_LIVE`.** The pilot channel has received updates, so in the
repository settings (**Settings → Secrets and variables → Actions → Variables**) create the variable
`RELEASES_LIVE` with the value `true`. From then on, a missing or lost Cloudflare secret, update key or
public key makes the release run **fail** instead of going green while publishing nothing. Once a
code-signing certificate is in place (§13), also set `REQUIRE_SIGNED_INSTALLERS` to `true`, so
a lost certificate stops the release instead of shipping unsigned installers.

**The first time, the pilot pharmacy still needs one manual install.** A pharmacy can only update itself from a
build that already contains the updater. So the pilot pharmacy's till gets one more installer carried on a USB
stick (run it over the old one; the data is kept, §12 "newer than this app" explains the rule). After
that, every later version arrives with **Update now**. The same is true for any other pharmacy that
installed before 0.3.0.

**Never lose the update key.** Apps trust only the matching public key. If the private key (and its
password) are lost, installed apps can no longer be updated from inside; you would make a new key and
carry one more installer to each till. Keep it with the licence key on the USB stick (CLOUDFLARE.md U2).

## 16. The owner's phone and other devices (cloud sync)

The same pharmacy can run as the full app on the owner's phone (Android Chrome or iPhone Safari)
and on more computers. Each device works offline and catches up through the DawaTill cloud when it
is online. Everything stays in step: stock, sales, receiving, products and users. The cloud cannot
read the data: it is encrypted on the devices with the pharmacy's own key (ADR-025, ADR-026).

**Before you start:**
- The licence includes cloud sync: issue or re-issue it with the `cloud-sync` feature
  ([LICENSING.md](LICENSING.md#cloud-sync-and-seats)).
- A free seat for the new device.

**Add a phone (about five minutes, with internet on both):**

1. On the PC, with internet: **More → Devices & sync → Add a phone or another computer.** A QR
   code appears after a few seconds. The first time, this also starts sync on the PC. Showing the
   code is recorded in **Audit** (who, when, and whether the sync key was made), and only a user
   allowed to change settings can do it.
   - The code **works once and for 10 minutes**. It hides itself when it expires or when the new
     device has been added; press **Show a new code** for another. A photo of an old code is of
     no use.
   - **The PC must be online.** Without internet the code still appears, with a warning, but the
     phone cannot fetch its licence by itself: you paste it there in step 4.
2. On the phone, open the camera and scan the code. DawaTill opens and says **Add this device to
   <trading name>**. It joins only a **new** device (fresh browser or fresh install):
   - A device that already has its own users, products or sales is refused ("This device already
     has its own data…"); nothing is changed. Use a new device, or ask support.
   - A device that was only started (it holds just the built-in list of medicines) is refused
     with **Erase this device and join**. That button wipes this browser's DawaTill data and
     joins. It is not offered in the installed Windows app.
   - A code for another pharmacy than the licence installed on this device is refused.
3. On the phone, press **Send activation request**. You (the vendor) add the phone to the
   licence (`sign-activation`, as for any computer) and send the new licence to the owner. The PC
   needs nothing: the next time it syncs, the cloud refuses its older licence and the PC fetches the
   new one with its own copy as proof.
4. On the phone, press **Get my licence** ("Not ready yet" means step 3 has not reached the cloud;
   wait a minute and press again). The phone claims the code the first time it asks, so the same
   phone can keep asking for up to 7 days. Another device that tries the same code gets **"This
   code was already used by another device…"**: show a new code; if nobody else scanned it,
   someone may have photographed it, so tell the owner. Or paste the licence you sent. Then accept
   the agreement.
5. The phone shows **Getting <trading name>'s data** with a count, then the sign-in
   screen with the pharmacy's people. Everyone uses their usual PIN. To leave the catch-up screen,
   close DawaTill. Reopening resumes the join. If you scanned the wrong code, ask your DawaTill
   administrator before clearing this browser's site data to cancel the join. Clearing site data
   also deletes this browser's ledger, including any sales that have not synced.
6. **On an iPhone**, add DawaTill to the Home Screen (Share → Add to Home Screen) and always open
   it from there. Opened in Safari, the iPhone deletes its data after 7 days without use,
   including sales not sent yet. Devices & sync shows this warning.

**If catch-up waits on a removed device**

- **Still checking the removed device's history** means the app is verifying saved history.
  Keep it online. It resumes its check after interruption and applies changes in order, so a stock
  receipt waits for its product. If the relay lacks part of the history, sync retries at increasing
  intervals up to one hour. Use the relay that has the pharmacy's earlier history and keep a
  device with that history available.
- **A removed device's history contains an erased record whose original hash cannot be checked.**
  Keep the existing tills and their backups. Give DawaTill support the removed till ID and the
  affected relay. Support can check for a matching pinned erase from a currently listed till
  or from the removed till within its signed bound. If a listed till holds that record, bring
  it online to sync to the affected relay. If only an old-format erase or an erase outside the
  signed bound is available, keep the backed-up ledgers for support to investigate.
- **A removed device's history exceeded its verification limit.** Record the affected till ID
  and the message from **Devices & sync**. Contact DawaTill to check the signed removal bound
  and the amount of history it covers.
- **A sync page exceeded its size limit.** Record whether the till was using the cloud or
  local network and the time of the failure. Contact DawaTill to check the size of the page
  returned by that relay. Keep the ledger in place while support checks it.

**Every day:**
- The dot in the header says **Synced 10 s ago**, or **Offline, 12 changes waiting** when there is
  no data bundle. Selling never waits for the internet.
- Two devices can sell the same stock while offline. When they sync, stock can go below zero. That
  is allowed, and it shows in the stock and variance reports: count the shelf and adjust.
- Receipt numbers carry each device's own code, so two devices never print the same number.
- Some changes from another device are shown only when the till is free: **Changes from other
  devices show when the till is free**. They are shown at a quiet moment, after **Sync now**, or at
  a shift close, never while a cart is open on either desk. While they are being applied a box
  says **Updating from other devices…** with a progress bar; normally this takes about a second.
- Keep making backups (§9) on the PC: sync is not a backup.

**When something looks wrong:**
- **A barcode on two products** (given to different products on two devices while offline): both
  are listed under **Devices & sync → Needs attention**, and a scan of that code (in any of its
  printed forms) adds neither. Give the code to the right product on one device; the clash clears
  everywhere after the next sync.
- **Sync stopped: This device is no longer on the pharmacy's licence…**: the vendor removed it.
  Its unsent changes stay on it. Add it again with a new code.
  **When a phone or computer is lost, stolen or replaced**: ask the vendor to remove it from the
  licence, then change the pharmacy's sync key (rekey), so the old device's copy of the key no
  longer opens anything new. Re-add the devices you keep with a new code.
- **"This removal does not carry the signed request its 24-hour wait began with…"** when a
  newer device finishes removing an older one: the request was made by an app version from before
  requests were signed (removal-notice hardening). Ask to remove the device again from the newer
  device; the 24-hour wait starts again. (Cloud sync was not in production before this change, so
  no pharmacy should see it.)
- **Sync warning: Another device saw different changes in the cloud…** (or "The cloud served an
  older record…", or "The cloud has not sent this device changes…"): every till compares what it
  holds with what the others report, every 10 minutes. Selling goes on. Call support with the
  device names; do not erase or restore any device first.

**How long the first download takes:** a year of a busy pharmacy (about 45,000 records) took
22 s on a test computer. [VALIDATE] Time it on the owner's phone at the pilot and note it here.

**How long "Updating from other devices…" takes** (the replay of other devices' changes):
about 1.3 s on a test computer for a day's changes on a two-year,
20,000-product pharmacy. The rare full replay (after a restore or an update, or a change older than
the last checkpoint) took about 2.7 minutes there, and runs only when no cart is open. [VALIDATE] Time it on the pilot PC and the owner's phone and note it here.

**Checking the staging cloud before a test with real phones** (owner or vendor, 1 minute, on a
computer with Node and this repository): `pnpm install && pnpm build`, then

```bash
node scripts/staging-sync-smoke.mjs
```

It plays two made-up devices on the public test licence with a fresh key: a pairing code, the
phone's licence, 25 changes up and down, the head beacons, and then it wipes its own cloud copy.
Each step prints `ok …`; the last line is `PASS: cloud sync works end to end against this relay.`
A `FAIL` line names the step: `the relay answers` means staging is not reachable or sync is
switched off there (CLOUDFLARE.md C5 and C5b); `authenticates` means the staging Worker's
`LICENCE_PUBLIC_KEYS` is missing or this Worker refuses the test licence. The wipe runs even after a
`FAIL` (unless `--keep`). It touches no pharmacy's data (its own test licence and key).
`--relay http://127.0.0.1:8788` runs it against a local Worker (`wrangler dev`); CI runs it that way
on every change.

### The local network: syncing with no internet (ADR-027)

The shop's Windows PC can keep the devices in step over the shop's own Wi-Fi when there is no
internet. On the PC: **Devices & sync → Local network → Turn on**, then scan the code it shows with
each phone (or "Cannot scan? Show the link" for another computer). Each device then shows
**Local network: connected**; the PC shows how many are connected. The cloud still syncs whenever
there is internet. A LAN-only device may show **Added, but it has not synced yet** in Devices &
sync because that list uses cloud status.

- **When the PC is off, or DawaTill is closed on it:** every till and phone keeps selling as
  usual. Devices that sync only through the PC (no internet of their own) exchange nothing until
  it is back; devices with internet still sync through the cloud. Nothing is lost: changes wait
  and are sent later. **Leave the PC on, with DawaTill open, during trading hours.** When DawaTill
  opens again on the PC, the local network starts again by itself if it was on.
- **Reserve the PC's address on the router** (DHCP reservation), so phones keep finding it. If the
  PC's address changes, scan the code again.
- **Tills behind a router of their own (double NAT).** If several tills reach the PC through a
  second router (for example a travel router or MiFi plugged into the shop's network), the PC sees
  them all as one address and lets in only two by default. On the PC: **Local network → Advanced →
  Tills that share one network address**, choose 4 or 8; the local network restarts by itself and
  the tills reconnect within a few seconds.
  Better still, connect the tills to the same Wi-Fi as the PC.
- **To stop a phone using the PC:** on the phone, **Local network → Advanced → Stop using this PC**.
  It syncs through the cloud only until the PC's code is scanned again.
- **A phone shows "not connected"** while the PC is on: the router may isolate Wi-Fi clients (guest
  networks, some MiFis). Use the main network, connect the PC by cable, or make the PC the hotspot.
- **Only the PC has internet** (a dongle or cable on the PC, none on the phones): each phone's own
  changes go to the cloud through the PC. The phone's sync line then reads, for example,
  **Offline, 12 changes waiting, 12 sent through the PC**: they are counted as waiting until the
  phone reaches the cloud itself and the cloud confirms them, which it does on its own the next time
  the phone has internet. Nothing to do. The phone still receives others' changes only from the PC
  (local network) or the cloud directly, never through the PC.
- **After updating the app on the PC** to the version that added this (passing phones' changes on),
  the PC's local network starts empty once and every device sends its own changes to it again. It
  takes a few rounds; the cloud and the devices' own data are untouched. Nothing to do.
- **After the pharmacy's sync key changes** (a device was removed): the PC's local network starts
  again by itself under the new key, empty, with a **new code**: scan it again with each phone (they
  say "The PC's code changed… Scan the code on the PC again"), and each device sends its own changes
  to it again. A device that did not get the new key shows "That code is for another sync key": add
  it again the way it was first added (its pharmacy QR code).
- **Windows asks "Do you want to allow this app to make changes to your device?"** (User Account
  Control) when the local network is turned on for the first time: it adds a Windows Firewall rule
  so phones can reach the PC on any network. Choose **Yes** (an administrator's password may be
  asked). If it was declined, or the rule could not be added, the card says so: press **Try again**.
- **"Windows is blocking phones. Allow DawaTill in Windows Firewall."**: a firewall rule blocks the
  app (often after "Cancel" on Windows' own "Allow access" box). Open **Windows Defender Firewall →
  Allow an app through Windows Defender Firewall**, find DawaTill, and tick both Private and Public.
- **After uninstalling**, the firewall rule "DawaTill local network" stays. It only lets phones reach
  that program's path; remove it in **Windows Defender Firewall → Advanced settings → Inbound Rules**
  if wanted.
- **After updating to this version**, scan the PC's code again with each phone, once (the PC's local
  network gets a new identity tied to the pharmacy's sync key).
- **"This computer joined another network, so the local network was turned off"**: the PC moved to
  another router or hotspot. If it is the shop's network, turn the local network on again and scan
  its code with each phone.

#### For the person setting up the pilot PC: checking the hub on real Windows

These can only be checked on Windows itself, not in CI. Use a test install with the test licence.
Tick each one; note the Windows version and anything that differs. "Command Prompt" and
"PowerShell" mean: **Start → type `cmd` (or `powershell`) → Enter**, not as administrator unless
the step says so.

1. **The permission prompt.** In DawaTill: **Devices & sync → Local network → Turn on**. The card
   first says that Windows will ask, then Windows shows **User Account Control: "Do you want to
   allow this app to make changes to your device?"** for Windows' own **Network Command Shell**
   (netsh; verified publisher: Microsoft Windows), never for an unknown program. Choose **Yes**.
   The line goes away. Turn it off and on again: no second prompt.
2. **The rule is there.** In a Command Prompt:
   `netsh advfirewall firewall show rule name="DawaTill local network" verbose`. Expect one rule:
   Enabled Yes, Direction In, Action Allow, Profiles Domain,Private,Public, Protocol UDP, LocalPort
   47820-47823, RemoteIP LocalSubnet, and **Program** = the installed DawaTill.exe path, exactly.
   (Or: **Start → Windows Defender Firewall with Advanced Security → Inbound Rules → DawaTill
   local network**.)
3. **The app reads it right.** In PowerShell, first list every stored program path that names
   DawaTill, exactly as Windows keeps it:
   `Get-NetFirewallApplicationFilter | Where-Object { $_.Program -like '*DawaTill*' } | ForEach-Object { $_.Program }`.
   Note them: a path written with `%LOCALAPPDATA%` is matched; one written with a short `~1`
   name is not (report it if you see one). Then, with the program path from step 2:
   `$env:DAWA_LAN_EXE = '<that path>'; Get-NetFirewallApplicationFilter | Where-Object { $_.Program -eq $env:DAWA_LAN_EXE } | Get-NetFirewallRule | ForEach-Object { "$($_.Action)|$($_.DisplayName)" }`
   prints `Allow|DawaTill local network`. In a Windows set to another language too, if one is at
   hand (the words Allow/Block must stay in English).
4. **Paths with spaces and quotes.** Repeat steps 1–3 on a Windows account whose user name has a
   space and a typographic apostrophe (for example `Test O’Neil`; **Settings → Accounts → Other
   users → Add account**), so the program path in the rule holds them: the rule's Program must
   still be the exact path, and step 3 still prints the Allow line.
5. **"Windows is blocking phones".**
   1. Delete our rule (Command Prompt as administrator:
      `netsh advfirewall firewall delete rule name="DawaTill local network"`), quit DawaTill and
      start it again.
   2. **Devices & sync → Local network → Turn on**; at the "Do you want to allow this app…"
      prompt choose **No**.
   3. When Windows shows its own **"Windows Defender Firewall has blocked some features of this
      app"** box, choose **Cancel** (Windows then adds Block rules for DawaTill).
   4. **Turn off**, then **Turn on** the local network.
   5. Expect: **"Windows is blocking phones. Allow DawaTill in Windows Firewall."**, and no
      permission prompt. Allow it as that line says (**Windows Defender Firewall → Allow an app
      through Windows Defender Firewall → DawaTill: tick Private and Public**), turn the local
      network off and on: the line goes.
6. **A Public hotspot.** Join the PC to a phone's hotspot (**Settings → Network & internet →
   Wi-Fi**), which Windows marks **Public**. Scan the PC's code with another phone on the same
   hotspot: it connects. Turn the hotspot off and on (Windows may see a new Public network): the
   phone connects again with no prompt. If the hotspot comes back with another address, the card
   says the PC joined another network: turn the local network on again and scan again.
7. **Awake with the lid open.** Set Windows to sleep after 5 minutes (**Settings → System → Power
   & battery → Screen and sleep**). Turn the local network on, leave the PC alone for 15 minutes
   with the lid open: the screen may turn off, the PC must not sleep, and a phone still syncs
   through it. `powercfg /requests` (Command Prompt as administrator) lists DawaTill under SYSTEM
   while the hub is on, and not after it is turned off.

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
   invoice → correct the grid (a new medicine: **+ New product…** in the line's product list, which
   opens Quick Add filled from the line and matches the line when saved) → **Post**. Show the new batches and expiry dates, and FEFO (the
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

### Start over on a standalone till

As the owner, open **Backups → Data → Start over…**. Choose whether to keep setup or erase
everything. Save a backup file in the dialog and keep it somewhere safe. In a browser, select the
downloaded file to confirm it. Patient records and prescriptions may have to be kept by law.

Type the pharmacy name exactly, enter your PIN, and select **Erase and start over**. Keep setup
to retain the product catalogue, suppliers, users, settings, price lists and wholesale customers
with zero balances. Stock, sales, shifts and other transactions are cleared. Both choices keep the
licence and backup keys. Wait for the app to restart. If the process is interrupted, reopen
DawaTill to continue. This action is available only on a till that does not sync.

### Start over on a shared pharmacy

On the first registered device still in use, sign in as owner and go to
**Backups → Data → Start over…**. Bring the other devices online and let them sync
first. Save the backup file, choose what to keep, and confirm with the pharmacy
name and owner PIN. Keep the owner device online until it finishes. If it shows
a recovery message, check its connection or close the other DawaTill windows,
then press **Try again** on that device. Keep the backup file and the recovery
note until the screen clears.

Removed devices keep their own records. If a device has unsent changes, save
its backup before selecting **Set up as a new device**. Scan the owner device's
new code and check that the expected catalogue is present. Use the normal
removal queue to free the old seats. Google Drive backup must be connected again
from the owner device after the reset.

### Switch-over day (moving in from another system)

1. At closing time, export the old system's inventory to Excel (or export its database:
   **phpMyAdmin → Export → Quick → SQL**). The database file is better: it also has products with
   no batches, suppliers, and sales history (used to pick active products). At the same moment,
   print or save the old system's **stock valuation report** (total stock value at cost). Stop
   selling on the old system.
2. In DawaTill (signed in as owner): open **Backups** and make a backup file. Then open
   **Backups → Move in from another system** and choose the exported file.
   - **Reading takes a little time.** A 100 MB database file takes about 10 seconds on a fast
     computer; a 300 MB one can take a minute or two on an older PC. Leave the screen open and do
     not close DawaTill while it reads.
3. **Check "Export date and time"** (the stock is counted "as of" this time). The screen fills it
   from the file. A phpMyAdmin export often carries the clock of a server set to another time
   zone, so the time shown can be a few hours off (often **2 hours earlier** than the real time).
   Make it the real time you exported, in Kampala time (check that the PC's clock is on Kampala
   time). On the same screen, note the number of **positive stock rows** for step 5.
4. Sort out **Needs attention** (missing prices, missing medicine expiries, unlinked stock,
   unchosen categories, and rows whose quantity could not be read: type the quantity from the
   shelf, or leave the row out).
5. **Before you press Import, check the numbers** on the summary:
   - **Value at cost** (the **Stock** line) should be close to the old system's stock valuation
     report from step 1. A big difference: stop and call the vendor before importing.
   - The **positive stock rows** you noted in step 3 should match the rows in the old export with
     stock above 0 (in Excel: filter the quantity column for more than 0; for a database file, ask
     your computer helper). The number on the screen can be a little higher: rows whose quantity
     is written as text (like "12 tabs") or could not be read are counted too; those that could
     not be read wait for you in Needs attention. The summary's **batches** can be fewer than the
     rows: rows of the same batch are joined into one, and products that are unticked or already
     have stock in DawaTill are not brought.
6. Enter your owner PIN and import. Save the **report** it offers (it lists what came in and what
   was left out, and says how many rows had zero stock).
7. Next morning, before opening: spot-check 20 fast movers on the shelf and fix any differences
   with a stock adjustment.
8. Keep the old system's export file somewhere safe and private (it contains customer and staff
   data). Do not email it around.
