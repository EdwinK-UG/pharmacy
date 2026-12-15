# ADR-011: Backup & restore (encrypted file, Google Drive, credentials across a restore)

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** M12 (Backup & restore)
- **PLAN references:** §3.4 (sync transports `gdrive` and `file`, "Encryption", "Restore flow"),
  §13 (backups always encrypted), §14.3 layer 4 (watermark); HANDOFF §4 rules 1, 2, 7, 11;
  REVIEW_GUIDE §7 (M11 carry-overs); `docs/QUESTIONS.md` Q54, Q55, Q56 to Q64
- **New dependency:** `@scure/bip39` 2.4.0 (MIT, Paul Miller's audited library, same author and
  family as `@noble/hashes`, which is already in the core) for the 24-word recovery key and its
  checksum. `uqr` 0.1.3 (MIT, no dependencies, about 3 KB) draws the QR code in the browser.
  Argon2id, HKDF and SHA-256 come from the existing `@noble/hashes` 2.2.0; AES-256-GCM is the
  platform's WebCrypto. Nothing is fetched at runtime.

## Context

A pharmacy's whole business is one SQLite file on one PC. The pilot PC has 4 GB of RAM, an
unreliable internet connection and no IT person. M12 must let the owner (a) copy everything to a
USB stick or another PC, with no internet, (b) have it copied to Google Drive automatically when
there is internet, (c) get warned when that has stopped happening, and (d) set up a new PC from
a backup. Backups hold every customer, sale and price, so they are always encrypted
(HANDOFF §4 rule 11), and losing the key must be survivable but must also be said plainly.

## Decision

### 1. What a backup is: a logical snapshot, sealed in a `.dawabak` container

- The snapshot is read through the same `SqliteExecutor`/Kysely path as every other query, so it is
  **identical on the browser worker, the Tauri shell and Node**, with no Rust change. It reads
  every table, page by page, inside ONE transaction: a consistent point in time. This is the
  portable equivalent of `VACUUM INTO`, which PLAN §3.4 names. **Deviation, recorded here:** a
  `VACUUM INTO` file copy was rejected because (1) the OPFS SAH-pool worker and the Tauri bridge
  expose no file API for the copy, so it would need two new platform-specific code paths we cannot
  test on Windows, (2) a byte copy cannot leave credentials out, and (3) the logical form lets a
  restore be atomic and verified inside one transaction.
- The plaintext is UTF-8 lines: a manifest (`SnapshotMeta`: schema fingerprint, per-table row
  counts, op count, per-device chain heads, content digest, licence-ID watermark from
  `exportMetadata`), then each table's header and rows. It is gzip-compressed with the platform's
  `CompressionStream`, then sealed with AES-256-GCM.
- **Container:** `DAWABAK1` | length | readable JSON header | ciphertext. The header holds only the
  format version, kind (`snapshot` or `segment`), key-derivation settings, the two wrapped copies
  of the data key, the recovery-key id and a derived watermark tag. It is the AAD of the body, so
  one changed header byte fails the whole file. No names, no data.
- **Digest.** `contentDigest` is SHA-256 over the credential-free table lines in a fixed order.
  Two databases with the same digest hold the same ledger and the same projections.
- **Memory.** The snapshot is built in memory (lines, then bytes, then compressed bytes). For the
  pilot's size this is fine on a 4 GB PC; a streaming writer is a Phase 2 item if a pharmacy
  reaches hundreds of MB. Reading holds the single SQLite connection for the length of the read,
  so a sale started during a backup waits that long. Scheduled backups therefore only take a
  snapshot once a day. **Measured** (Node 22, in memory, the M04 demo ledger: 2,000 products,
  2 years of sales, 13,307 ops, 81,127 rows): snapshot 0.52 s, 16.3 MB of lines, sealed file
  2.3 MB, 0.18 s to compress and encrypt; restore (one transaction, with the digest and full
  hash-chain check inside it) 2.3 s. Browser and pilot-PC figures are an M14 runbook item.

### 2. Keys: one data key, two ways in

- A random 256-bit **data key** is made once, at set-up. It is stored **wrapped twice** in every
  backup header: under a key derived from the **passphrase** with **Argon2id** (64 MiB, 3 passes,
  1 lane by default, about 3 s in the pure-JS implementation on Node; the cost is written in the header, bounded on read so a hostile file cannot
  make a PC allocate gigabytes), and under a key derived (HKDF-SHA-256) from the **recovery key**.
  Either opens the backup. Each file is encrypted under its own key (`HKDF(dataKey, fresh salt)`)
  with a fresh nonce, so no key and nonce pair repeats.
- The **recovery key** is 256 random bits shown as **24 words** (BIP-39 list, with its own
  checksum, so a mistyped word is caught and named) and as a **QR code** of the same text. It is
  displayed ONCE, on a printable sheet; only its public id is kept. Set-up is not finished until
  the owner ticks that they have stored it.
- **The data key and wraps live on this PC** (with the licence device key: in the computer's
  credential store in the desktop app, Windows Credential Manager or the macOS keychain, and in
  `localStorage` in a browser or where there is no such store; see `sync/device-secrets.ts`), so the
  scheduler can back up without asking for the passphrase. They never enter the ledger, a backup
  or Drive. Whoever can read the profile can already read the database, so this adds no exposure;
  BitLocker is recommended in the runbook. A restored PC takes the keyset from the backup header,
  so it keeps backing up under the same passphrase and recovery key.
- **The UI says it in words, in every place a key is made or used:** "If you lose BOTH your
  passphrase AND your recovery key, your backups cannot be restored. Nobody can open them for you,
  not even the people who sold you this software." (`LOSS_WARNING`; E2E asserts it.)
- Not built (recorded as known limits): changing the passphrase, and issuing a new recovery key.
  Both need a re-wrap of the data key and old backups would still open with the old ones.

### 3. Credentials never travel (carry-over from M11)

- A backup replaces every PIN and password hash by `LOCKED_CREDENTIAL_HASH`, **at the source**,
  both in the `users` table and inside op payloads (`user.created`, `user.credential_set`), using
  the same `redactCredentials` walk as the data export (Q54), now taking the replacement string.
  The licence-ID watermark comes from the same `exportMetadata`.
- The placeholder has the exact format of a real hash (so every payload schema, projection and
  `rebuildProjections` still accept it) but `verifySecret` refuses it outright, and `hasPin`/
  `hasPassword` are false for it. It is not a secret, so re-redacting it is a no-op and a restored
  PC's own later backups are stable.

### 4. The hash chain and redacted ops

Replacing a hash inside a payload changes the bytes the op's hash covered, so the content hash of
those ops cannot be recomputed after a restore. Three rules keep this from weakening the chain
(first review of PR #14 found the first two missing):

1. **A backup never launders an edit.** Only `user.created` and `user.credential_set` are redacted
   (nothing else can hold a credential hash). Before one is redacted its OWN hash is recomputed
   from the stored row; if it does not match, the backup (and the op segment) is refused with a
   plain "the ledger failed its integrity check at ..." message and nothing is recorded.
2. **The redaction is committed to, and only the chain is believed.** Each redacted op's id is
   recorded with the sha256 of its placeholder payload (`redactedOps`, in the manifest, in segments,
   and in the hash-chained `ledger.restored` op). The integrity check reads these digests ONLY from
   the `ledger.restored` ops in the ledger (themselves fully content-verified: not a redactable
   type); the `redacted_ops` table is a projection that anyone with write access could edit along
   with a forged op, so it is never consulted for verification (tested: forged op plus a matching
   row is still caught, on a never-restored ledger and on a restored one, and a second-generation
   backup of a forged ledger refuses to restore). `verifyHashChain` takes `linkOnlyOps` (id to
   digest): for those ops, and **only if their type is a credential
   type**, it checks `seq`, `prevHash`, a well-formed stored hash that the next op links to, AND
   that the payload still hashes to the recorded digest. Editing a restored sign-in op later (a
   cashier made owner) is therefore detected, because the digest sits in a chained op. A sale in
   the list gets no exemption (tested).
3. Everything else is fully verified, inside the restore transaction, before it commits.

Honest limit, stated plainly: the chain has no key, and one device holds it. Someone with write
access to the database can edit a sign-in op (a cashier made owner) and then append ONE
`ledger.restored` op, with a correctly computed hash, that lists the edited op and its new digest.
Every existing hash is untouched, so nothing has to be rewritten and the ledger then verifies. This
is inherent to an unkeyed chain on one device (they could equally edit the `users` table); the
tells are an audit entry "Restored from a ... backup" that never happened and a non-zero count of
"checked by their place in the chain only" on the audit page. Phase 2 sync (a second device holding
the chain head) is what closes it. Separately, **nothing is backed up while a restore is
unfinished** (`RestoreUnfinishedError` in the snapshot and the segment builder): such a snapshot
holds credential ops nothing vouches for and could never be restored.

### 5. Credentials across a restore: how the owner always gets back in

1. A restored database has users and no usable credentials. `AuthService.restorePending()` is true
   while the ledger records a restore (`ledger_restores`) and no active owner can sign in.
2. While it is true, `AuthProvider` shows `RestoreCredentialsScreen` before anything else (before
   the licence recovery screen, before sign-in). The person must enter the **backup passphrase or
   the 24-word recovery key** again. Possession of one of them is the proof of ownership: only the
   person who set up backups has them. The check unwraps the keyset stored on this PC AND compares
   its hash with the `keyCheck` the `ledger.restored` op recorded, so a swapped local keyset
   cannot pass.
3. They then choose which owner they are and set a new **PIN and password**, through the ordinary
   `user.credential_set` command (self-service for that owner), so it is in the ledger and the
   audit trail like any credential change. They are signed in at once.
4. The owner re-creates other people's PINs from Users ("Set PIN"), which already exists.
5. **If the app is closed halfway, nothing is lost or opened up.** The rows that make a restore
   durable (`ledger_restores` with the key check and the NON-SECRET key wraps, and `redacted_ops`
   with the digests) are written in the SAME transaction as the replacement, after it was
   verified. So at every instant the database is either the old one or a restored one that knows
   it was restored: step 1 is true, the same screen returns on the next start and demands the key,
   the integrity check **fails closed** ("restore not finished": until the chained record exists
   the redactions cannot be authenticated; it turns valid the moment the record is appended), and the proof needs nothing from this PC's local storage (it
   unwraps the recorded key wraps; it then rebuilds the local keyset, saves it and appends the
   `ledger.restored` op if the interruption came before it, idempotently). Slow steps (Drive
   segments, an older-schema rebuild) run after that commit and may be cut short without harm: each
   segment's redacted credential ops are recorded in the same transaction that ingests the
   segment, so the repaired record covers the segments that were applied, and the ones that were
   not are simply missing. Repair also resets the Drive cursor (§7). There is no state in which a PC with a restored
   database lets anyone in without the key, and none in which nobody can get in.
6. `ledger.restored` and `backup.completed` are accepted from the reserved `system:upkeep`
   principal (Q52). A restore is proven by the key, not by a sign-in, and scheduled backups must run
   while the till is locked. The principal is still refused everything else, and never an approver.
7. **Licence.** The restored `licence_state` names the OLD PC's device key, so the new PC is
   "unactivated". With users present, `LicenceGate` shows the Q55 recovery screen (inside the
   sign-in), and the owner, already signed in, installs the licence re-signed for this PC.
   `AuthProvider` now carries the signed-in person across the swap from the recovery provider to
   the app provider, so the owner signs in **once** (M11 NIT).

### 6. Restore: one atomic, verified replacement

`replaceDatabase` deletes every row of every table and inserts the backup's, in ONE transaction.
Before it commits it reads the content back and checks (a) the digest equals the manifest's and
(b) the hash chain and stock levels verify (credential ops by link and digest), then writes the
restore record (§5.5). Any failure rolls back, so the
database is exactly as it was or exactly the backup. A backup from a different (older) schema loads
the columns both know, then `rebuildProjections` re-derives the projections from the ops, after the
chain was verified inside the transaction. Nothing in restore goes through the command bus except
the final `ledger.restored` record, which is a normal hash-chained op on THIS device's own chain.
A wrong passphrase, a damaged file or an unsupported version fails before the first write.

### 7. Google Drive (`gdrive` transport)

- `GDriveTransport` implements `SyncTransport` (extended with `ChainedSyncOp` so ops carry the
  fields a receiver needs to verify their chain). It sees only the `Dawa backups` folder it
  creates, with the **`drive.file` scope only**. It refuses to upload anything that is not a
  sealed container.
- **What goes up.** Every `segmentMinutes` (default 15) the ops THIS device wrote since the last
  upload, as one encrypted `.dawaseg` (credential hashes replaced); once a day (`snapshotHours`,
  default 24) a full `.dawabak` snapshot, after which up to 14 snapshots and the segments older
  than the oldest kept are pruned. After a restore the device's cursor goes back to the restored
  head and a fresh snapshot is due, so Drive follows the new timeline. `backup.completed` is written only for snapshots (a ledger op
  every 15 minutes would be noise) and only after the upload succeeded, so "last backup" never
  claims what Drive lacks.
- **Offline.** Segments are derived from the ledger past a device-local cursor, so "the queue" is
  just the cursor not advancing. The status line says why a pass failed, and the next pass (one
  minute later, or the `online` event) uploads everything accumulated.
- **A snapshot that cannot go up (review R2-M1).** A snapshot dump holds the only database
  connection for seconds, so a pass never re-dumps the ledger just because Drive is out of reach:
  the scheduler skips while the browser reports itself offline; a pass with work to do first
  makes a cheap probe (an access token and the folder lookup) and stops there when offline or
  signed out; segments go up before the snapshot and independently of it (except the first
  snapshot of a timeline, which they chain onto); a failed snapshot upload keeps the sealed bytes
  in memory and re-sends them, backing off 5 minutes doubling to 2 hours ("Back up to Drive now"
  does not wait). A held snapshot is dropped after a restore, under other keys, or once it is a
  snapshot period old. When it does go up, segments restart from its head so a restore from it
  finds the ops written meanwhile. The error stays on the status line until a snapshot is in
  Drive.
- **Restore from Drive.** The newest snapshot that opens, then the segments after it, applied
  through `CommandBus.ingestRemoteOps` (chain-verified per device). A segment that does not
  continue the chain stops the replay there and the screen says how far it got.
- **OAuth.** Authorization-code flow with PKCE and a loopback redirect (`http://127.0.0.1:1/...`),
  the "installed app" flow: the owner approves in their browser and pastes the address it ends on
  (the code is in it). It needs no server of ours and works the same in the PWA and the desktop
  shell. The owner supplies their OWN OAuth client ID (setting `backup.drive.clientId`, Google
  Cloud project of the pharmacy or of the vendor) and, if Google issued one, its non-confidential
  client secret. Refresh token and secret are stored on this PC (`keystore.ts`), never in the
  ledger or a backup. The Google hosts are contacted only after the owner connects Drive.
  **Not exercised against live Google in CI** (HANDOFF allows a mocked adapter). The wire format
  is covered by a fake Drive server in unit tests and by Playwright routes in E2E (real adapter,
  real OAuth code, fake Google). Before the pilot (M14): create the OAuth client, test once on the
  pilot PC, and allow the Google hosts in the Tauri CSP if the CSP is tightened later (today the
  desktop CSP's `connect-src` must list `https://www.googleapis.com` and
  `https://oauth2.googleapis.com`, added in this milestone).

### 8. Scheduling, status and the overdue alert

- `useBackupScheduler` (app level, runs while the till is locked, as the system principal) checks
  every minute and on `online`. Automatic backups need a destination that needs no person, which
  today means Drive; the file backup is manual by nature (a browser cannot write to a folder
  silently).
- **Last backup:** `backup_status` (a projection of `backup.completed`, latest per destination),
  shown on the Backups page and as a header chip, red when overdue.
- **Overdue alert:** a third alert kind `backup` in the M08 engine (`backupAlerts`), deduplicated
  as `backup:overdue`, warning past `backup.overdueAfterHours` (owner setting, default 48), critical
  past three times that, auto-resolved when a backup finishes, delivered by e-mail like the others
  (user's `*` preferences). With no backup ever, the clock starts at the first op, so a new
  install is not nagged on day one.

## Consequences and known limits

- Restoring replaces the SQLite file content but not the PC's device key, licence activation,
  Drive link or attempt counters: those are device-local by design.
- The snapshot is read in one transaction on the single connection (see §1). Measured and tuned in
  M14 on the pilot PC.
- `localStorage` can be cleared by the browser ("clear site data"): the backup keys are then gone
  from the PC and the passphrase or recovery key is needed to restore, exactly the case they are
  for. The backup page shows when keys are missing and asks to set them up again.
- A desktop-shell "pick a folder and write backups there automatically" (needs a dialog plugin
  and a Rust command) and a streaming snapshot writer are Phase 2.
