# ADR-028 · Start over on one device

## Decision

The owner can start over from **Backups → Data** after entering their PIN and the exact pharmacy
name. Standalone start-over checks the ledger as well as browser preferences for
sync history. Devices in a shared pharmacy use the relay reset described below.
A pending join must be completed before this action is available.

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

## Shared pharmacies

The owner uses **Backups → Data** from the earliest registered device still on
the licence. It needs internet access and a working sync key. The confirmation
lists the other devices, including devices with no cloud beacon. Their unsent
changes may be lost, so the owner should let them sync and make the required
backup first.

The owner device saves the snapshot and rehearses the restore before it writes
the recovery note. The note holds the signed relay reset and its request ID.
The relay commits the signed removals and the cloud wipe together, then the
owner device records the acknowledgement before erasing anything locally. If
the reply is lost, the same request returns the original epoch. A local wipe
or seed can resume from its own checkpoint. Once the new ledger is seeded, the
owner device resumes uploads using the new key. A retry of the upload never
returns to the relay wipe step.

The owner device keeps its licence, ID and signing key. The new ledger starts
at sequence 1 and uses a fresh sync key. Devices removed by the reset keep their
local records until someone clears them. They can save an encrypted backup first
and use **Set up as a new device** to scan the new code. A non-owner device can
also leave after the owner approves with their PIN and has permission to manage settings. The retirement is recorded and pending changes must sync before the erase. See
ADR-026 for the signed reset and the handling of old removal bounds.
