# Backup & restore: owner guide and runbook notes (M12)

The step-by-step version for the pilot, including the Google Drive set-up and the restore test,
is [RUNBOOK.md](RUNBOOK.md) §9. This page keeps the design-level detail.

## Setting up (once, about two minutes)

1. Sign in as the owner. Open **Backups**.
2. Choose a **passphrase** (at least 10 characters; four ordinary words is best). Write it down
   somewhere other than this computer.
3. The app shows a **recovery key**: 24 words and a QR code. **Print the sheet** and keep it in a
   safe place. The app will not show it again.
4. **If you lose BOTH the passphrase and the recovery key, your backups cannot be restored.**
   Nobody can open them for you, not even the people who sold you this software.

## Backing up

- **To a file (no internet needed):** Backups, "Back up now to a file". In the desktop app the file
  is saved straight into `Downloads\DawaTill` (the note shows the path); never overwritten, a second
  one the same day is named "(2)". Copy the `.dawabak` file to
  a USB stick or another computer. Do this at least weekly; the app warns when the last backup is
  more than 48 hours old (owner setting).
- **Automatically to Google Drive (optional):** Backups, "Connect Google Drive". See the setup
  below. Changes are sent every 15 minutes and a full copy once a day, always encrypted. With no
  internet nothing is lost; it catches up when the internet returns.

## Restoring on a new computer

1. Install the app. On the first screen choose **"Already use this software? Restore from a
   backup"**.
2. Choose the `.dawabak` file (or Google Drive), then enter the passphrase, or the 24 words if the
   passphrase is forgotten. A backup from a **newer** version of the app (newer database version, or
   record types this version does not know) is refused with "Update the app first", before anything
   is changed; install the newest installer and restore again.
3. The app checks the data after loading it. Then it asks the owner to set a new **PIN and
   password**: backups never contain them.
4. Install the licence for the new computer (the licence is tied to the old one) from the same
   screen. The owner stays signed in.
5. Set the other users' PINs from **Users**.

## Google Drive setup (needs doing once per pharmacy, before the pilot; RUNBOOK §9.3)

1. In Google Cloud Console create a project, enable the **Google Drive API**, configure the OAuth
   consent screen with the scope `.../auth/drive.file` only, **publish it ("In production")**, and
   create an OAuth client of type **Desktop app**. An app left in "Testing" makes Google expire the
   sign-in after 7 days and the automatic backups stop.
2. In the app: Backups, "Connect Google Drive", paste the client ID (and the client secret Google
   shows for a desktop client, which is not confidential), click "Open Google to approve" (it opens your default browser in the desktop app; "Copy link"
   lets you sign in on another computer).
3. After approving, the browser shows a "can't reach this page" error. That is expected: copy the
   whole address from the address bar and paste it into the app.
4. Confirm a file named `dawa-snapshot-...dawabak` appears in the "Dawa backups" folder in Drive.
5. **Test a restore** on a spare computer before relying on it.

If the desktop CSP is ever tightened, `connect-src` must keep `https://www.googleapis.com` and
`https://oauth2.googleapis.com` (it lists both since M12).
