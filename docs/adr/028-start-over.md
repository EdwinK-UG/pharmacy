# ADR-028 · Start over on one device

## Decision

The owner can start over from **Backups → Data** after entering their PIN and the exact pharmacy
name. A device with a cloud sync key, a pending join, a LAN hub or a saved LAN connection cannot
use this action. The ledger also blocks start-over when it records another device or sync
state, even if browser preferences were cleared. Starting over a shared pharmacy is part 2.

On a real licence, the owner saves an encrypted file backup in the dialog first. The desktop
uses the existing save command. In a browser the owner selects the downloaded file, which the app
checks against the bytes it generated. A TEST build with a TEST licence can skip that step.

## Kept and erased

Both modes keep the signed licence, the device ID and key, and backup keys. The same passphrase
continues to open future backups. Keeping setup also keeps active and discontinued products,
pack sizes and units, prices and barcodes, suppliers and their import setup, locations, users and
credential hashes, role permissions, settings and device preferences, alert rules, wholesale
customers and current price lists. Customer balances and price history start fresh.

Both modes clear stock and batches, sales, shifts, invoices, receivables, patient records,
prescriptions and their images, and the old audit, alerts, sync and backup history. Erasing
everything also clears the setup and returns to first run. Reports reflect the new ledger.
Both modes clear the Google Drive link. Connect Drive again to resume Drive backups.

## Recovery

1. Read the kept projections from the running ledger. Run the restore through the command bus
   in a temporary in-memory ledger. A failed dry run leaves the existing ledger intact. After
   a successful run, store the setup as a separate local snapshot in OPFS or next to the desktop
   ledger. Write the pending note after the file closes.
   Erase-everything mode stores only the licence and audit details in the note.
2. Reload. Before the ledger opens, verify the setup file against the digest in the note.
   Close and remove the native ledger files where applicable, then clear browser data while
   keeping the pending note, device identity, backup keys and any chosen setup preferences.
   Once erasure finishes, move the note to the restore stage.
3. Open a new ledger. In one transaction the command bus writes new setup ops from the snapshot
   and a start-over audit entry with the owner, time and backup checksum. Records in the new
   ledger use this device's identity. The audit screen starts at the new entry.
4. Delete the snapshot, then remove the note. Reload into the normal startup path.

A failed wipe keeps the note and does not open the ledger. If power goes out before the seed
commits, the transaction rolls back. If it goes out after the commit, the audit entry identifies
the completed request and the seed is not repeated. Cleanup can be retried after the snapshot
has already been removed. On startup without a pending note, the app deletes any leftover
setup snapshot because it can hold credential hashes. The ledger op schema stays at version 1.
Older builds already refuse unfamiliar op types.
