# Licensing runbook (M11)

This is the vendor's guide to licences for **DawaTill**.

How the vendor issues, activates, renews and updates licences offline, and how a branded installer
is built. Design background: [ADR-010](../adr/010-licensing-and-branding.md), PLAN §14.

> **Test builds (Cloudflare staging and previews)** use a built-in test licence whose key is public by
> design. Every production build and installer **rejects** it ([ADR-016](../adr/016-cloudflare-hosting-and-test-licence.md)),
> so never use the test key for anything real, and `LICENCE_PUBLIC_KEYS` must never contain it (the
> build refuses it).

> **Never commit a signing key.** Generate the vendor key on a computer outside this repository,
> back it up offline, and keep it off CI. `dawa-licence keygen` refuses to write inside a git
> working tree. Only the PUBLIC key ever goes into a build.

## One-time: create the vendor signing key

```bash
pnpm --filter @dawa/licensing build
node packages/licensing/dist/cli.js keygen --out ~/dawa-vendor-keys
# prints the PUBLIC key. Keep licence-signing.secret.hex offline and backed up.
```

Set the public key as the repository variable `LICENCE_PUBLIC_KEYS` (Settings → Secrets and
variables → Actions → Variables) so the installer job trusts it.

## Issue the pilot licence (Titanium Family Medicare, no TIN)

```bash
node packages/licensing/dist/cli.js issue \
  --key ~/dawa-vendor-keys/licence-signing.secret.hex \
  --type perpetual --maintenance-until 2027-12-01 \
  --legal-name "TITANIUM FAMILY MEDICARE LIMITED" \
  --trading-name "Titanium Family Medicare" \
  --premises-licence-no "NDA/PRE/WHP/0020" \
  --address "Masanafu, Sentema Road, Kampala" \
  --profile wholesale_and_retail --seats 3 \
  --brand brand/titanium.json --out titanium.licence.json
```

Omit `--tin` (the TIN is optional and prints only if given). `--no-attribution` hides the
"Powered by DawaTill · dawatill.app" credit (sign-in and lock screens, footer, last line of receipts)
for that pharmacy only. Every client build shows it by default and the CLI warns if you pass the flag;
issue it only deliberately (QUESTIONS Q14). A subscription uses `--type subscription --valid-until D`.
Three seats cover the pilot PC, a spare and the restore-test PC; every activated PC (even a test PC)
takes a seat until `remove-device` frees it.

**DawaTill Plus (cloud reading).** Add `--cloud-reading` to give the licence the `cloud-reading`
feature (or `--features pos,receiving,wholesale,alerts,cloud-reading` to list every feature). A
licence without it still gets a small free monthly allowance of cloud reads, then the app shows
"Cloud reading is part of DawaTill Plus". The default features are unchanged. A pilot or test
licence that should read in the cloud without limits needs the flag. See
[ADR-022](../adr/022-cloud-reading-and-batch-merge.md) and the cloud reader steps in
[CLOUDFLARE.md](../hosting/CLOUDFLARE.md).

**After a downgrade or a removed device (cloud reading).** The cloud reader refuses an older
licence revision than it has already seen, but it only learns a new revision when a till sends it.
So a file that still lists a removed till, or still carries `cloud-reading`, keeps working until the
current file has been used once. To cut it off at once, after you re-issue (`remove-device`, `renew`,
or a licence without `--cloud-reading`): in the Cloudflare dashboard open the Worker's KV namespace
(`dawatill-reader-usage`) → **KV Pairs** → **Add entry**, key `rev:<licenceId>` (for example
`rev:lic_0123456789abcdef0123`), value the **new `revision` number** from the re-issued file. The
mark never expires, and the Worker only ever raises it. (Test licences are not marked.)

Two cautions:

1. **Send the new licence file to the pharmacy first, then write the mark.** Once the mark is
   written, any till of that pharmacy that has not yet loaded the re-issued file gets "old copy of
   the licence" for cloud reading (selling is not affected).
2. **The dashboard is not bound by "only goes up":** **Add entry** overwrites whatever is there. A
   number typed too high locks that pharmacy out of cloud reading until it is corrected. If you make
   a mistake, delete the key (the mark goes back to unset) or write the right number.

**The secret key is read from a file or the environment, never from the command line.**
`--key <file>` takes a file holding the key (or set `DAWA_LICENCE_SECRET_KEY`); the tool refuses
`--key <64 hex characters>` so the key cannot end up in the shell history.

## Cloud sync and seats

The owner's phone and extra computers keep one pharmacy in step through the cloud (ADR-025,
[RUNBOOK §16](RUNBOOK.md#16-the-owners-phone-and-other-devices-cloud-sync)). This needs:

- **the `cloud-sync` feature** in the licence: `--features pos,receiving,wholesale,alerts,cloud-sync`
  (add `cloud-reading` too if the pharmacy has it);
- **one seat per device**, the phone included. A phone is activated like a computer: its activation
  request code goes through `sign-activation`. Three seats are often not enough once the owner's
  phone is added (PC, phone, spare or restore-test PC). Issue four or five for a pharmacy that
  will sync.

Every `sign-activation` makes a new **revision**. The cloud then refuses the older revision, but a
device holding it fetches the newest one by itself and installs it, so sending the file to every
device is not needed. A device you **remove** (`remove-device`) cannot fetch it: the cloud refuses
it from its next sync, and its selling is not affected. Its changes made before removal stay in the
ledger and still verify on the other devices.

## Activate a computer (offline code exchange)

1. On the PC, open the app: the activation screen shows an **activation request code**
   (`DAWA-REQ-…`). The pharmacy sends it by WhatsApp, SMS or phone.
2. The vendor signs the device into the licence (checks the device's signature and the seat limit):

   ```bash
   node packages/licensing/dist/cli.js sign-activation \
     --key ~/dawa-vendor-keys/licence-signing.secret.hex \
     --licence titanium.licence.json --request "<code or file>" --out titanium.licence.json
   ```

   It prints the updated licence as a `DAWA-LIC-…` code as well as writing the file.

   **A further device of a cloud-sync licence** (a phone or another computer added with the PC's
   QR code) is signed only when the relay confirms that this device, with this key, scanned a live
   code the owner showed (#88). Add `--relay https://reader.dawatill.app` (or set
   `DAWA_SYNC_RELAY`); the tool refuses a request whose device did not claim a code. A device set up
   without a code (the PC was offline when the code was shown) needs `--no-pairing-check`: use it
   only after the owner confirmed by phone that they are adding that device. The pharmacy's first
   computer needs neither. If another device also tried the code (the owner's PC warned about it),
   the tool refuses and names the device: confirm that device id with the owner by phone (it is on
   the new device's activation screen), then use `--accept-contested-code`, and have the owner change the
   sync key afterwards.

   **A new key for a device already on the licence** (a reinstalled computer) is refused unless you
   add `--replace-device-key`, after the owner confirmed the reinstall by phone: it hands that
   device's seat to the new key.
3. The pharmacy pastes the file text or code into the same screen and accepts the agreement
   (the draft text is `[DRAFT — LEGAL REVIEW REQUIRED]` until counsel replaces it).

Free a seat with `remove-device --device-id <id>`. **On a cloud-sync licence** add
`--relay https://reader.dawatill.app` (or set `DAWA_SYNC_RELAY`): the tool reads the device's last
change from the relay, records it in the new revision (every till then refuses that device's
changes beyond it), posts the revision to the relay (the device is cut off at once) and only then
writes the file. Without internet, `--no-relay-bound` signs it without that bound (warned). Either
way the removed device still holds the pharmacy's sync key: have the owner **change the sync key
(rekey)** — always after removing a lost, stolen or replaced device. The tool prints this warning.

**A device the owner removed in the app** (Devices & sync → Remove this device, or Retire this
device) is blocked at once, but its seat stays used until you re-sign the licence. The relay keeps
a queue of those removals for 30 days. The owner sees a **removal code** (`XXXX-XXXX`) next to the
removed device and reads it to support. Then, on the computer that holds the signing key:

```bash
pnpm --filter @dawa/licensing licence pending-removals --key <secret-file> --relay https://reader.dawatill.app
pnpm --filter @dawa/licensing licence pending-removals --key <secret-file> --relay https://reader.dawatill.app \
  --code <XXXX-XXXX> --licence <your-last-licence-of-that-pharmacy.json> --out <new-licence.json>
```

The first lists the waiting removals (code, licence, pharmacy, device, reason, who removed it,
date). The tool checks each one itself with your key (the licence signature, the owner's signed
removal, who may remove whom) and skips anything that does not check out, saying why. The second
re-signs YOUR last licence of that pharmacy (`--licence`) without the device, with the bound from
the owner's removal, hands it to the relay and writes the file once the relay took it. It signs
nothing unless the relay holds exactly that licence: if you issued a newer one (a renewal, a new
device) the owner has not installed yet, have them install it first; if the relay holds a newer
one than your file, find your newest file. The tills install it by
themselves, the seat is free and the entry leaves the queue. If the relay reports another last
change for the device, the tool signs nothing: contact the owner. A removal older than 30 days
leaves the queue (the device stays blocked): use `remove-device` with the owner on the phone. For a
lost or stolen device, make sure the owner also changed the sync key.

**A device added back with the same key** (`sign-activation` for the same device and key) is
taken again only if you add it back more than a day after the owner removed it. Within a day it
stays blocked, and `pending-removals` lists it again under its old code: do not free
its seat a second time. Set it up afresh as a new device (a new key) instead.

**Before the first removal with a bound, update every till.** A licence carrying a removal bound
is refused by app builds older than the one that introduced it: such a till stops syncing with
"no longer on the licence" and cannot install the licence code. Update the installed Windows
app on each PC first (Licence page → Updates); phones and browsers take the new version when they
are opened online (have each one opened once). The tool prints this reminder. If the relay answers that the device moved
(it re-signs by itself) and the tool still gives up, that device stays paused on the relay for up
to an hour; run the command again at once. The other devices keep syncing meanwhile. Renew with
`renew --maintenance-until D` (perpetual) or `renew --valid-until D` (subscription), then send the
new file: the owner installs it on the **Licence** page (works even when read-only).

## Update premises licence number, address or TIN

Start with the latest signed licence for the pharmacy and the vendor key that signed it.

```bash
node packages/licensing/dist/cli.js update-details \
  --key ~/dawa-vendor-keys/licence-signing.secret.hex \
  --licence pharmacy.licence.json --out pharmacy.updated.licence.json \
  --premises-licence-no "NDA/EXAMPLE/002" --address "2 Example Road"
```

Supply the fields to change. Use `--tin <value>` to set the TIN or `--clear-tin` to remove it.
Omitted fields keep their current values. Send the new revision to the owner to install on the
**Licence** page. The same licence ID and device activations carry forward, so existing devices
can use the new file without another activation request.

## Check a licence

```bash
node packages/licensing/dist/cli.js verify --pub <public key or file> titanium.licence.json
# prints the full status as JSON: "state" (active, grace, maintenance_lapsed, read_only, invalid ...)
# and "canSell". Exit code 0 = valid AND can sell; exit code 1 = it cannot (a read-only
# subscription, an edited licence). A device that is not in the licence: add --device <id>.
```

## What the rules mean in practice

| Licence | State | Sales | Updates / content packs | Export |
|---|---|---|---|---|
| Perpetual, maintenance current | active | yes | yes | yes |
| Perpetual, maintenance ended | maintenance_lapsed | **yes, forever** | no | yes |
| Subscription, paid | active | yes | yes | yes |
| Subscription, ≤ 30 days late | grace | yes | no | yes |
| Subscription, > 30 days late | read_only | no (nothing can be written) | no | yes |
| Edited, damaged or untrusted licence | invalid | no | no | yes |
| No licence / device not activated | unlicensed / unactivated | no | no | yes |

## Branded Windows installer

GitHub Actions → **Windows Desktop Build** → *Run workflow*:

- `brand`: a pack under `brand/<name>.json` (leave blank to build every pack). Optional assets:
  `brand/<name>/icon.ico` and `icon.png` replace the installer/app icons.
- `licence_public_keys`: the vendor PUBLIC key(s) the installer trusts (or the `LICENCE_PUBLIC_KEYS`
  variable). They are compiled into the Rust binary and the web bundle.
- `licence_id`: the client's licence id, embedded for traceability (the Licence page warns if a
  different licence is installed).

**Pull request builds** build the default installer only; the titanium pack, and the desktop smoke test, run on a push to `dev/phase-1`, on a manual run, or on a pull request labelled `run-windows` (this saves Actions minutes). Any run with no public key supplied makes an **ephemeral** key pair for
that run only: the installer is branded and complete but trusts no real licence, so it cannot sell
real licences. The secret half never leaves the build machine and is never uploaded: the same run
uses it to sign a test licence for the **desktop smoke test**, which installs the built installer and
drives the app (activation, a sale, exports, backup, restore). A build that is given a real public
key is not smoke-tested (the robot has no secret key to sign with, by design), so run the
Windows dry run in [RUNBOOK.md](RUNBOOK.md) §1.6 with it. Pull request builds are signed only if the
signing secrets are available to that run (a pull request from a fork has none). Windows code
signing is an optional, env-gated step in the same workflow (secrets `WINDOWS_CERTIFICATE`,
`WINDOWS_CERTIFICATE_PASSWORD`); see [RUNBOOK.md](RUNBOOK.md) §13. The installer's **version** must be
raised for every release (see RUNBOOK §1.3). The whole installation, step by step for the owner, is in
[RUNBOOK.md](RUNBOOK.md).

## Local development

A build with no trusted key cannot sell. To develop with selling enabled:

```bash
node packages/licensing/dist/cli.js keygen --out ~/dawa-dev-keys
export VITE_LICENCE_PUBKEYS="$(cat ~/dawa-dev-keys/licence-signing.public.hex)"
pnpm --filter @dawa/web dev
# then issue + sign-activation with the dev secret key as above
```

## Lost licence on an existing pharmacy

If the licence row is lost, or a restore or profile reset gives the PC a new device key, the app
shows **Licence needed** after the normal sign-in. Only the owner can install the licence (send the
shown request code to the vendor as usual); the app never installs as an anonymous identity once
users exist. The owner can export the data from the same screen (credential hashes are never
included).

## Exports are watermarked

Every data export (and, from M12/M13, backups and PDFs) carries the licence id and a derived
`wm_…` tag (`exportMetadata`, `pdfInfoWatermark`) so a leaked copy can be traced.
