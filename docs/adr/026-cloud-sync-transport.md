# ADR-026: Cloud sync transport (end-to-end encrypted, one Durable Object per pharmacy)

- **Status:** Proposed (SY2, SY2b; the sync engine and its merge rules are ADR-025, owned by SY1).
  SY2b adds the relay lifecycle that production needs (compaction and purge, wipe, rekey, head
  beacons). Production is switched on (`SYNC_ENABLED = "true"`) only by its own, separately
  labelled commit, so the product owner decides when.
- **Date:** 2026-12-04
- **Milestone:** SY2
- **PLAN references:** §3.3 (Cloudflare Durable Objects per tenant), §3.4 (op record, hash chain,
  `SyncTransport`, the `cloud` transport, zero-knowledge mode, encryption), §13 (security and
  privacy), §14 (licence, devices, anti-resale); ADR-011 (backup crypto), ADR-016 (Cloudflare and the
  test licence), ADR-022 (the Worker, the device proof), ADR-023 (phone link, the first Durable
  Object), ADR-024 (patients, erasure)

## Context

PLAN §3.4 lists a `cloud` transport: owner remote view, several tills, several branches, off-site
copy. The ledger already gives every op a per-device `seq` and hash chain, and
`CommandBus.ingestRemoteOps` already verifies and applies ops from other devices idempotently
(ADR-025 builds the engine around it). This ADR is only the **transport**: how ops and snapshots
travel through our Cloudflare Worker without the Worker (or anyone who gets into it) being able to
read a pharmacy's sales, patients or prices.

Constraints: free Cloudflare plan first (5 GB of Durable Object storage per account, 100,000 rows
written a day, 13,000 GB-s of Durable Object duration a day, KV 1,000 writes and 100,000 reads a
day, all account-wide); the same Worker as cloud reading and the phone link (`apps/cloud-reader`); a
till must keep working offline and catch up later; no third-party runtime service.

## Decision

### Shape

- **One SQLite-backed Durable Object per pharmacy** (`TenantSync`, binding `SYNC`, named
  `tenant:<licenceId>`, migration tag `v2-tenant-sync`). Pharmacies are isolated by construction: a
  request only ever reaches the object of the licence it carries. The public test licence (staging
  only) is split by sync key id, `tenant:<testLicenceId>:<kid>`, so testers who paired separately
  never share a test tenant (nobody can pin its key for everyone else).
- **Switch:** `SYNC_ENABLED`. Anything but `"true"` answers every `/v1/sync/` request with
  `503 not_enabled` before any object is touched. Production `"false"` (asserted by
  `check-bundle.mjs`), staging `"true"`.
- Endpoints under `/v1/sync/`, with a licence and device proof: `POST push` (one sealed batch),
  `GET pull?after=<cursor>[&limit][&own][&only=own]` (paged), `GET heads`, `PUT|GET blob/<key>`
  (sealed, signed snapshots for a new till; photos later), `POST ticket` (a WebSocket ticket),
  `GET wait?after=<cursor>` (answers at once: the polling fallback), `GET held?seq=` (the caller's
  own batch holding a seq; not for a read-only licence, which cannot push), `POST pairing` (registers a pairing token; a write, so a read-only
  licence cannot), `GET blobs?prefix=` (names, writers, versions), `POST compact/begin|part|commit`
  and `POST wipe`, `POST wipe/cancel` (relay lifecycle, below). Without a licence: `GET ws?ticket=…`, `POST licence`,
  `POST revision` (below).
- Client: `CloudSyncTransport` in `@dawa/sync` (`createCloudTransport`, then
  `init({ syncKey, licenceJson, licence, deviceId, signer })`, `push`, `pull`, `commitCursor`,
  `subscribe`, `putBlob`, `getBlob`/`getBlobVerified`, `heads`, `createPairingToken`, `relayId`). It
  implements `SyncTransport`.
- The sync engine (ADR-025) drives it through `asOpRelay(transport)` (`CloudOpRelay`):
  - `relayId`: key the engine's sync state by it.
  - `push(deviceId, ops)` sends once and returns `{ acceptedSeq, conflict? }`: `acceptedSeq` is the
    highest seq of this device the relay holds; `conflict` is `'gap'` (push again from
    `acceptedSeq + 1`) or `'fork'` (the relay holds a different chain). The engine branches on
    `conflict`, never by comparing `acceptedSeq` with what it sent.
  - `pull(cursor, limit, { includeOwnAfterSeq? })` returns one page `{ ops, cursor, more, reset? }`.
  - `subscribe(onNew)` (below).
  The adapter keeps no state of its own: the engine stores the cursor and its pushed seq in the
  ledger, in the same transaction as the ingest.

### What travels: the envelope

Every upload is `"DWS1" | u16 header length | header JSON | AES-256-GCM ciphertext+tag`.

```
header = { v:1, kind:"ops", t:<licenceId>, d:<deviceId>, f:<fromSeq>, to:<toSeq>, n:<count>,
           p:<prevHash of op f>, h:<hash of op to>,
           dir:"up", kid:<16 hex>, iv:<12 random bytes, base64url> }
         { v:1, kind:"blob", t, d, key:<name>, ver:<version>, dir:"up", kid, iv }
```

- `p` and `h`, the chain ends, are in the clear so the server can continue each device's chain by seq
  **and** hash (below). An op hash is a SHA-256 over content plus the previous hash; it reveals nothing
  about the content. The receiver checks they equal the decrypted ops' ends.
- **The exact header bytes are the AES-GCM additional data.** The server needs the header (to route,
  order and check continuity) but cannot change any of it, the nonce included, without the receiving
  till's decryption failing. This is what binds a batch to its **tenant, device, seq range and
  direction** (`dir:"up"` = written by one device for the whole pharmacy; any later kind of message
  addressed the other way cannot be replayed as one of these).
- A fresh random 96-bit nonce per envelope. With at most a few million envelopes per key in a
  pharmacy's life, the random-nonce collision bound for AES-GCM (2^-32 at 2^32 messages) is not
  approached.
- Plaintext of an op batch: `{ v:1, ops: ChainedSyncOp[], sig }`. The ops are one device's, one
  `tenantId`, seq-contiguous and hash-linked (checked before sealing and after opening). An op's
  `tenantId` is the ledger's own id (`ten-local` in every app so far, and hashed into the chain), not
  the licence id: the pharmacy is bound by the header's `t`, the key derivation and the licence check,
  and the engine compares ops' `tenantId` with its own ledger.
- **Batch signature:** `sig` is a device proof (Ed25519 with the device key that never leaves the till,
  the same mechanism as ADR-022) for purpose `dawa-sync-batch-v1` over
  `sha256("dawa-sync-batch-v1\n" tenant \n device \n from \n to \n firstPrevHash \n lastHash)`. The
  hash chain commits to everything in between, and `ingestRemoteOps` recomputes every op hash. AES-GCM
  only proves "someone with the pharmacy's sync key"; the signature proves **which till** wrote it, so
  one till cannot forge another's ops. The receiver checks it against the device's public key in the
  licence (plus keys of earlier revisions the app kept, so a since-removed till's history still
  verifies). The signature's time stamp is not checked for freshness: batches are read long after.
- **Envelope version 2** (R2-P2): an op batch whose header says `v:2, z:1` carries the same
  plaintext compressed with deflate-raw (the header, with `z`, is still the additional data). A
  reader caps what it inflates at `SYNC_LIMITS.maxBatchPlainBytes`, the same limit a writer seals
  to. Each till says which version it reads (`heads?rv=2`), and a till writes version 2 only once
  every device on the licence has said it reads it (checked at most every 10 minutes); the LAN hub
  stays on version 1. **Going back to an older app is not supported for cloud sync** once any till
  writes version 2: the older app cannot read the version 2 batches already on the relay, and other
  tills may go on writing version 2 for up to 10 minutes after it reports version 1.
- **Blobs** (snapshots) are signed the same way (purpose `dawa-sync-blob-v1`, over tenant, device,
  name, version and the content's hash), so a reader knows which till wrote one and which version it
  is. The server keeps a blob owned by the device that first wrote it, lets `snapshot/<d>` be written
  only by `d`, and never accepts a lower `ver` for a name. AES-GCM gives no freshness: a server could
  still serve an older copy, so a new till compares the version with the relay's head (SY3).

### Keys

- **Sync key:** 32 random bytes made on the first till. It is never sent to the server. Handing it to
  another till is pairing (SY3: a QR code shown on a till that already has it); it can also be wrapped
  into the backup header like the backup data key (ADR-011), so a restore keeps syncing.
- `encKey = HKDF-SHA256(syncKey, salt "dawa-sync-v1", info "enc|<licenceId>")` (AES-256-GCM).
- `kid = HKDF-SHA256(syncKey, salt "dawa-sync-v1", info "kid|<licenceId>")`, first 8 bytes in hex. It
  is in every header. The server remembers the first `kid` it saw for a pharmacy and refuses others
  (`409 wrong_key`), so a mis-paired till is told plainly and cannot fill the pharmacy's stream with
  batches nobody can read; a till that pulls with the wrong key gets "pair again", not "damaged".
- **Rotation:** on removing a device, a remaining till runs `rekey(newSyncKey)`; the other
  remaining tills receive the new key end to end, wrapped to their device keys, and switch by
  themselves ("Key handoff" below). A till that cannot is re-paired by QR.

### Who may call: authentication

Each request with a licence carries the licence file (`x-dawa-licence`, base64url) and a **fresh,
single-use device proof** (`x-dawa-device`, purpose `dawa-sync-v1`) bound to
`sha256("dawa-sync-req-v1\n" METHOD \n path?query \n sha256(body))`.

1. The Worker verifies the licence signature (pure, no storage) and routes to that licence's object.
   A request whose licence does not verify never wakes an object.
2. The **object** runs the shared `authenticate()` (ADR-022/023): vendor key (the public test key only
   on a staging Worker, and only as the one test licence), not lapsed, device listed, proof signature,
   two-minute clock window, **nonce never seen before**, and the licence **revision not older than the
   newest seen**. The nonce and the revision mark live in the object's own storage: strongly
   consistent per pharmacy (KV is eventually consistent and allows only 1,000 writes a day on the free
   plan). The shared KV revision mark is read at most every five minutes per object and written only
   when the mark rises, so reading, the phone link and sync agree on the newest revision without
   spending KV's daily reads.
3. Feature `cloud-sync` (the staging test licence does not need it). A read-only (lapsed) subscription
   may still pull and fetch snapshots: data is never held hostage (PLAN §14.3). Pushing needs a
   writable licence.
4. Only then is the body read, never past the limit, and it must hash to what the proof was bound to.
5. A push must come from the device it says it is from (`header.d` = the device that signed the
   request), for this pharmacy (`header.t` = licence id).

**Calls without a licence** (`ws`, `licence`, `revision`) first pass a **per-IP limit at the Worker**
(the Workers rate-limiting binding `SYNC_UNAUTH_LIMIT`, 20 a minute, declared for production and
staging; if it were missing, a fallback counter in each isolate's memory would only slow a flood,
since every isolate counts on its own), then have their **own small buckets in the object** (10 a
minute each for `licence` and for `revision`, counted before any storage read) that never touch the
tills' per-device or per-pharmacy rate, nor each other. A flood of them therefore never
makes a pharmacy's tills wait (tested).

- **WebSocket:** a browser cannot sign one, so an authenticated `POST ticket` returns a ticket: an
  HMAC (Worker secret `SYNC_TICKET_SECRET`) over the object it routes to, the tenant, the device, an
  expiry (60 s) and a random nonce. The Worker checks the HMAC and expiry **before** routing, so a
  made-up ticket never wakes an object; the object checks it again and makes the nonce single-use.
  The URL carries only the ticket (no licence id), though the ticket's readable part names the tenant
  and a request log could record it. Without the secret there are no tickets and tills poll. When the
  object sees a newer licence revision it closes every socket (a till may have been removed); tills
  reconnect with fresh, fully checked tickets.
- **`POST licence`** (a device the vendor just added): see below.
- **`POST revision`**: anyone may hand the relay a newer vendor-signed licence (the vendor's
  licensing service, a till). The Worker verifies the vendor signature before routing; the object
  raises the revision mark at once, so **a removed device is cut off immediately**, without waiting
  for a till to sync with the new revision, and open sockets close.

### A device the vendor just added (`POST licence`)

A phone joining (SY3) is added by the vendor in a new licence revision, which the owner installs on a
PC; the phone itself has no licence file listing it, so it cannot authenticate. The object keeps the
newest licence revision any authenticated request (or `POST revision`) used. A paired till registers a
**pairing token** (`createPairingToken()`: 24 random bytes, only its SHA-256 is stored, at most five
live) and puts it in the pairing QR next to the sync key. It lasts **10 minutes** until a device
claims it, and is single use (#88): the phone sends `{ licenceId, deviceId, kid, nonce, mac, pubKey }`,
where `mac = pairingMac(sha256(token), licenceId, deviceId, nonce)` (HMAC-SHA256 keyed with the stored
hash: the token itself never travels), with a device proof (purpose `dawa-sync-licence-v1`) over the
exact body. The proof is verified against `pubKey` **before** the token is looked at, and the nonce is
used once; only then does a matching `mac` claim the token, for that device id and key (it then lasts
7 days for them, the vendor's turnaround). Another device or key gets 409 `pairing_used`, and the
refusal is counted on the token. The answer is the licence text only if the licence verifies with the
vendor key and lists `deviceId` with exactly the claimed `pubKey`; the token is then marked used
(kept a day for its till to read, then purged). The till that registered the token reads what became
of it with `POST pairing/status` `{ hash }` (authenticated): `waiting`, `claimed` or `used` with the
device id, and the number of refused attempts (`pairingStatus(token)`). The vendor's signing tool
asks `POST pairing/check` `{ licenceId, deviceId, pubKey, join }` (no licence; per-IP and per-pharmacy
limits): 200 `{ claimed, used, refused }` only when that device and key claimed a live or just-used
token that `join = pairingJoinProof(sha256(token), licenceId, deviceId, pubKey)` was made with, else
404 (`checkPairingClaim`); `refused` counts other devices that tried the token after the claim (the
tool does not sign a contested code without the owner). The claim itself is one storage transaction
on the token's row (`claimOrRefusePairing`): two devices racing for a code cannot both claim it, and
the loser is counted. `pairing/status` is a read, open to a read-only (lapsed) licence. A till whose copy is older (the vendor
re-issued it) sends `{ licenceId, deviceId, kid, nonce, current }` instead, `current` being its own
vendor-signed copy that lists it, and its proof verifies against that copy; it gets the newest
revision if that lists it too. Every other case is the same 404. The licence is not secret; this
keeps the endpoint useless to anyone without the QR or a licensed till's key, and to them it says
nothing about which devices exist. Client: `fetchLicenceForDevice(...)` with `pairingToken` or
`currentLicence`.

### Notifications

`subscribe(onNew, { after })` announces cursors past the caller's own position (`after`, the engine's
cursor; the relay adapter's `subscribe` uses the cursor its last `pull` returned). The WebSocket
hibernates while idle (no Durable Object duration billed) and carries a cursor only. Without a
WebSocket (no ticket secret, or a network that blocks it), the till asks `wait`, which **answers at
once** with the head, about **once a minute** while nothing is new. Nothing is held open in the object:
a 25-second long-poll per till would keep a pharmacy's object awake around the clock, about 10,800
GB-s a day against the free plan's 13,000 for the whole account.

### Ordering, cursors and offline

- Each accepted batch gets the next number of a per-pharmacy counter that only goes up. A **cursor**
  is `<epoch>:<n>` (or `0` for the beginning), where the epoch is 16 random hex digits the object
  mints when it first stores anything. `pull(after)` returns batches past `n`, oldest first, at most
  64 batches, 4 MB or `limit` ops per page, never a row past the committed head, and skips the
  caller's own batches (the cursor still moves past them). A batch whose stored bytes are missing is an
  error (500, the cursor does not move), never a silent skip.
- **A cursor from another relay is refused:** another epoch, or `n` past the head (the object was
  re-created, or the till moved between staging and production, or to another pharmacy or key)
  answers `409 cursor_ahead` instead of an empty page. The transport's `pull` and the relay adapter
  then start again from the beginning (`reset: true` to the engine; ingest skips what it has), so a
  stale cursor can never silently skip batches. Client state is also keyed by **`relayId`** =
  `sha256(origin | licenceId | kid)` (first 16 bytes): saved cursors and marks never cross relays.
- `pull` takes `own=<seq>`: the caller's own batches holding ops after that seq are then included
  (`only=own`: nothing else). A till restored from an older backup, or reinstalled, gets its own later
  ops back before it writes, instead of forking its own chain.
- **The chain continues by seq and hash** (the relay rule of ADR-025). Per device the server accepts a
  batch only if `fromSeq = highest held + 1` **and** `p` equals the held last hash (the genesis hash,
  64 zeros, for a device's first batch). Re-sending a held range is a harmless duplicate only if `h`
  matches too (a lost reply, re-sealed with a new nonce, so bytes cannot be compared). Otherwise: a gap
  is `409 seq_gap`, a partial overlap `409 seq_overlap`, a different chain `409 fork`, each with the
  server's high mark. A push is stored **in one storage transaction** (the chunks, the batch row, the
  range index and the meta) or not at all.
- **Overlap handling on the client:** a `409` for `seq_overlap`, `seq_gap` or `fork` carries the
  server's mark `high` and **`highHash`**, the hash of the device's op at `high`. After an overlap
  (e.g. the reply to 1–3 was lost and the engine re-sends 1–6) the transport compares its own op at
  `high` with `highHash`, locally, in one step however long the history; the chain commits to
  earlier ops whose content hashes verify. When the re-send stops below `high`, one indexed
  `GET held?seq=` lookup compares the same op's id, hash and previous link with the local
  ledger. This check works across long histories and across erasure because it identifies an
  op the sending till already holds.
  Same chain: it continues from `high + 1` and delivers the rest. Different chain:
  `conflict: 'fork'`, even when the relay's mark is above what was sent.
- **Nothing of an op is stored outside the ledger.** The `SyncTransport.push` path keeps unsent ops in
  memory only (offline: retried with exponential backoff and jitter, to 30 s per step, then in the
  background); after a restart the app pushes again from the ledger, and `readOwnOps` lets the
  transport refill a gap the server reports. The transport stores its high mark and confirms
  delivery only after the caller applies the page. When the engine manages sync, it commits its
  delivery cursor with the ingested ops. Removed history also uses local checkpoint rows for
  hashes, verified erase evidence, and any paused delivery cursor.
- A batch that does not open or verify stops the pull with `SyncBatchError` naming its cursor; the
  cursor is not advanced past it. The engine decides what to tell the owner.

### Limits and quotas (free plan)

1 MB per batch, 500 ops per batch, 32 MB per blob, 64 blobs (snapshots and beacons), per pharmacy
256 MB stored and 128 MB uploaded a day, 60 requests a minute per till and 240 per pharmacy, 10
unauthenticated calls a minute per pharmacy and 20 per IP (staging: 64 MB and 32 MB).

**Sized from the reference pharmacy** (20,000 products with stock, 2 years of sales: the demo
generator's ledger of **98,163 ops**, measured: 65.6 MB as JSON, 701 bytes an op on average, 1.5 KB
at most). Sealed, that is about 66 MB of batches. Its **first full upload** (a till pushing its whole
ledger) fits in one day's 128 MB, and in the 256 MB store with room for snapshots. **Normal daily
use** is far below: a busy pharmacy's few hundred sales and stock changes a day are well under 1 MB.

**Compaction budget** (a compaction re-uploads the whole history as a base, outside the daily upload
count, so it has its own): one base may hold at most what the pharmacy stores now plus a quarter
plus 16 MB (capped at the 256 MB store); a pharmacy may upload **three such bases a day** (a
compaction and two retries) and **begin 8 compactions a day, of which at most 3 rekeys**. For the
reference pharmacy that is a base of at most about 99 MB and 297 MB a day: a first-time compaction
and a rekey on the same day both fit. A base may hold only what the relay holds: devices in its
heads, up to their heads. Past the budget the relay answers `429` (`daily_limit` for begins,
`quota_exceeded` for parts) and the engine tries again the next day. Request counters are kept in the
object's memory (they reset if the object is evicted; the daily upload count and the storage total
are stored). Bodies are read as a stream and abandoned past the limit; a declared length over the
limit is refused before reading.

## Relay lifecycle (SY2b): purge, wipe, rekey, head comparison

These were the preconditions for production (SY2 review); all four are built.

### Compaction: purging erased data from the relay

Erasure (ADR-024) scrubs earlier `patient.upserted` payloads in each ledger, keeping ids and hashes,
but the relay still held the original ciphertext. A **compaction** replaces the relay's history:

1. A writable till calls `compact({ scrub })` (the engine passes `scrub(op)` = the ledger's stored
   copy of that op, scrubbed if erased; the transport refuses a scrub that changes anything but the
   payload). `POST compact/begin { kid }` opens a staging area under a **new epoch**, invisible to
   readers, and answers `upTo`: the relay's head at that moment, where the base will end. Another
   till's compaction that is still alive (a part within five minutes, and begun less than 20 minutes
   ago) is left alone: `409 compaction_busy`, retryable. Begins count against the compaction budget (above).
2. The till pulls every batch (all devices, its own included; most of them **before** the begin,
   the rest up to `upTo` after it), passes each op through `scrub`, and re-seals them as **base
   segments**: whole original batches of one device packed
   together (≤ 1 MB, ≤ 500 ops), each carrying the **original batch signatures** as attestations
   `{f, to, p, h, sig}`. `POST compact/part` stores each; per device the parts must continue the
   chain from genesis by seq and hash, exactly like batches. Parts count against the budget.
3. `POST compact/commit { erased }` checks, in one storage transaction, that for every device the base ends
   exactly where the chain continues: into the first batch pushed since `upTo` (its `p` is the base's
   last `h`), or at the device's head. It copies the batches pushed meanwhile (the tail) after the
   base, **deletes every blob** (they may hold erased data, or be under an old key), records the
   ops the scrub changed (`erased`: device and seq, below), and flips the meta to the new epoch. If
   the base is stale it answers `409 compaction_stale` and the client starts again (up to three
   times). A retried commit of the same id (its reply was lost) gets the same answer.
4. The old epoch's rows (batches, chunks, range rows) are then deleted by the object's alarm, 512
   rows a second (several small epochs in one run). An unfinished compaction is abandoned after an
   hour the same way; one that wrote nothing leaves nothing to delete.
5. Every till hears the new head (WebSocket) or sees it on its next pull: its cursor is from the old
   epoch, so it gets `cursor_ahead` and starts over (`reset` for the engine); ingest skips what it has.

**When the app compacts (R2-M2).** Every compaction and every rekey passes each op through the
ledger's scrub. After an erasure, the till that **wrote** it compacts at an idle moment, once nothing
more has been erased for two minutes. An erasure synced in from another till is that till's to
compact: it is covered once the relay moves to a newer epoch, or when it came in while this till
downloaded the relay's history from the start: a join, or a start-over on a newer epoch after it was
off or offline while another till compacted. The sync engine records which ledger rows such a
download took in (from its first page, a pull from no position or with `reset`, until a pull ends
caught up), kept on disk per relay, so this holds however the checks fall between its pages and
across a restart. Two edges each cost at most one extra fallback compaction, or skip one. A pull
that stops on a refused op leaves the record open until a later pull catches up, so another till's
erasure that comes in meanwhile counts as covered, even one pushed after the start-over. Only the
latest download is kept, so if a second start-over begins before an idle check has run, erasures
from the first wait for the fallback. Only if none of these happens within a day does this till
compact for it.
Erasures are tracked in the order the ledger received them, not by HLC, so one synced in late is
still owed. **A compaction never
crowds out a key change:** none runs while a key change is owed or while the device is offline; a
refusal for the day's allowance (`daily_limit`, 429 `quota_exceeded`) or a line too slow to finish
waits for the next UTC day; other failures back off (a quarter of an hour, doubling, at most a day);
and each till begins at most two erasure compactions a day. A key change refused because the day's
base bytes are used up, or because this till's own compaction holds the lock, is tried again and not
counted toward giving it up. A line too slow to finish it is tried again the next UTC day and
counted, so a line that stays slow ends in the owner being told (see Giving up).

**How a device's chain stays verifiable after compaction.** Scrubbing changes no id, seq, prevHash or
hash, so the original signature of every original batch, over
`(tenant, device, from, to, firstPrevHash, lastHash)`, still verifies, and the reader checks that the
attestations cover the segment end to end at real chain ends. The compacting till cannot forge another
device's ops (it has no other device's key), cannot drop or reorder them (the relay checks the chain
by seq and hash and that each base reaches the device's head), and cannot hide a change of content
(the reader's ingest recomputes each op's hash; a scrubbed op's content hash cannot match, and is
accepted only when a chained `patient.erased` op lists it with the placeholder's digest; ADR-024, in
the core ingest owned by SY1). The base is served as ordinary pull pages, so the scrubbed upsert can
arrive before the erase op from another device that vouches for it: the ingest stores it as *scrub
pending* (links to the previous and next op still checked, the stored hash kept; a till that holds
the original skips it as already stored, a placeholder never overwrites), across ingest calls, and
the erase op clears it when it arrives. If a pull reaches the head with anything still pending, the
engine stops with a `chain` block naming the op. A hostile till could upload garbage under a valid
header; readers refuse it (`bad_signature` or `bad_batch`) and the owner is told. What that costs and
how to recover is in the threat model ("a writable till turned hostile").

### Erased data must not come back

A compaction purges what the relay held at that moment. A till that has not yet ingested the erase
op still holds the original, and could upload it again. The relay cannot read either copy, so the
sender says what it holds:

- **The record.** The commit lists the ops the scrub changed (`erased`: ranges `[device, from, to]`;
  never content). The relay keeps them across later compactions and wipes and **never drops any**:
  one storage row per device and block of 4,096 seqs, holding that block's erased seqs as merged
  ranges (the commit's ranges are merged first and handled per range and block, never per seq, so
  huge or overlapping ranges cost nothing), so the record has no size limit and a batch (at most 500 ops) reads at most two rows (tested with 12,000
  ops of which 10,800 erased, the oldest still refused).
- **Batches and base parts** carry `sc`, a bitmap of the ops the sender holds scrubbed (one bit an
  op, 63 bytes for a full batch, in the header, so the AEAD binds it; canonical: exactly the bytes
  needed, no bit past the last op, no stray padding bits). The transport fills it from
  the engine's `isScrubbed(op)` hook (the ledger knows), and in a compaction also from the pulled
  batches' own `sc` and from what the scrub changed. The relay refuses a batch or part that covers a
  recorded seq without marking it: `409 erased_op` ("sync the erasure into this till first"). So
  after a wipe a lagging till cannot re-push the original, and a later compaction cannot put it back.
  **`sc` is self-declared by the sending till**: the relay cannot check that a marked op really is
  scrubbed. It stops an honest till that has not yet ingested the erasure (the case that matters
  for the record of processing); a hostile till holding the original can mark it and upload it
  anyway, as it could hand the data out by any other means.
- **Snapshots** state the cursor the till has ingested through (`PUT blob/snapshot/…?ingested=`;
  the engine passes its cursor). Once anything is recorded as erased, the relay refuses a snapshot
  unless that cursor is in the current epoch and at or after the last compaction's commit
  (`erased_op`): the base up to that commit holds the erase op.
- **The engine's rule** (SY1): after ingesting an erase op, compact; no snapshot upload until the pull
  has reached the head of the current epoch.

**What stays, and is not in our hands** (for the DPPA record; CLOUDFLARE.md says the same):

- **Cloudflare's point-in-time recovery** keeps every SQLite-backed Durable Object's history for
  **30 days**, so erased ciphertext can be restored by Cloudflare (or by us, with the account) for 30
  days after the compaction. It is ciphertext under the pharmacy's key.
- **Deleted rows** may linger in free pages of the object's SQLite file until reused. The KV API
  offers no `VACUUM`; storage is compacted by the platform. Again ciphertext only.
- **A snapshot uploaded after a wipe** by a till that never ingested the erasure: the wipe leaves no
  epoch with the erase op to ingest, so the snapshot rule cannot tell. The record still refuses that
  till's ops; the engine's rule (no snapshot before the erasure is ingested) covers the snapshot, and
  a compaction after the erasure re-syncs deletes every blob again.

"Deleted within minutes" therefore means: no longer served, and deleted from current storage; gone
from Cloudflare's recovery history after 30 days.

### Wipe

`POST wipe { confirm: <licenceId> }` (a writable till on the pharmacy's current key) asks to delete
the pharmacy's whole cloud copy. The relay answers `202 { pending: { at, due, by, forgetKey } }` and
**waits 24 hours** (`WIPE_WAIT_MS`): every pull carries `wipe` meanwhile, so each till shows a banner
on every screen, and any listed till may cancel with `POST wipe/cancel` (the owner PIN is asked
there; cancelling only protects). Asking again while one waits answers the one that waits. The
object's alarm runs it when due; one asked for under a sync key the pharmacy has since changed is
dropped. Anything that wipes the copy (a pharmacy reset, ADR-028) settles a waiting one. Only the
public test licence (made-up data, staging checks) is wiped at once (`200 { epoch }`). When it runs,
the wipe deletes batches, blobs, pairing tokens and any compaction in progress, under a
new epoch; the storage is counted back at once and freed by the alarm. The licence revision mark and
the newest licence stay, so a removed device stays out. The **sync key id stays** too: a till still
on an old key cannot pin its key by pushing first after the wipe. `forgetKey: true` clears it, when
the owner is re-pairing every till with a new key. The record of erased ops stays. Tills start over (`cursor_ahead`), and pushing again from their ledgers
rebuilds the copy (a till pushes only its own ops; ops of a device no longer present come back only
through a compaction from a till that holds them). The vendor's runbook: when a licence ends for good,
the owner (or the vendor on the owner's till) wipes; data stays on the tills and in their backups.

### Rekey: key rotation on device removal

After the vendor removes a device (new revision, handed to the relay with `POST revision` so the
device is refused at once), a remaining till runs `rekey(newSyncKey)`: a compaction whose base is
sealed under the new key, committed with the new `kid`. **While it runs the relay holds old-key
writes back** (pushes and blob writes answer `409 rekey_in_progress`, retryable): a lease that runs
five minutes from the begin or the last part, and **never longer than 20 minutes from the begin**
however often it is renewed. A rekeying till that dies releases the pharmacy by itself, and a till
that keeps pushing cannot make the base stale (tested: a till pushing one op after another during a
rekey; the rekey finishes on its first begin).

**Keeping the hold short.** The client **pulls, scrubs and seals the whole history before it
begins** (nothing is held while it downloads). After the begin it reads only the few batches pushed
since and streams the parts up, so the hold mainly covers the upload: the reference pharmacy's base,
about 66 MB, goes up in about 4.5 minutes at 2 Mbit/s and in 20 minutes at about 0.45 Mbit/s.

**Where the sealed parts wait.** They are **spooled**, not held in memory: the sealed history can be
as large as the pharmacy's cloud copy (256 MB at most), too much for a 4 GB till. The transport's
`spool` option takes `opfsOrMemorySpool` (the Origin Private File System in the web app and the
desktop webview, else memory) or a spool on the desktop shell's file system. Each run writes to a
folder of its own, deleted when the run ends, succeeds or fails. **One compaction or rekey runs at a
time per device** (a Web Lock across tabs, else within the process): a second gets
`CompactionRunningError` at once, so two runs never share or delete each other's parts. Parts left
by a run that never ended (the app closed or crashed) are deleted by `sweepOpfsSpool()` at app start
(skipped while another tab is compacting) and before the next run. A full disk aborts the write and
ends the run with `SpoolFullError`, whose `ownerMessage` the app shows.

**A line too slow to finish.** The relay answers **`compaction_expired`** when a compaction ran out
of time, and only then:

- the relay's compaction expiry: any compaction (a rekey too) is dropped an hour after its begin. An
  upload slower than about 0.15 Mbit/s (66 MB in an hour) cannot finish, even with the other tills
  closed;
- a rekey whose 20-minute hold ran out while the other tills kept writing (below about 0.45 Mbit/s):
  their old-key batches make the base stale at the commit.

The client turns it into **`CompactionTooSlowError`**, with no retry (the same line would fail again
and use up the day's budget); its `ownerMessage` tells the owner to try on a faster connection and,
for a key change, to ask staff to close the app on the other tills first (**the app should ask for
that before every rekey**, SY3/engine UI). Every other `compaction_stale` (another till's compaction
replaced this one, a wipe, a base that does not meet the tail) is retried as before, however late
(tested both ways).

From then on, once a rekey commits, the relay accepts only the new key id, every blob under the old key is deleted, and the removed device, which has only the old key, can
neither read the new base nor anything pushed after (tested). The other tills switch to the new key
by themselves ("Key handoff" below); one that cannot is told `wrong_key` ("pair again") and is
re-paired by QR. The relay id includes the key id, so their sync state starts afresh.

Only a till on the pharmacy's current key id (the `x-dawa-kid` header) may begin a compaction or a
rekey, or wipe: that stops a mis-paired or stale till (the relay cannot check that it holds the key).

**Test licences cannot rekey.** On staging, pharmacies on the public test licence are told apart by
their sync key id (ADR-016): a new key would route to a new, empty object and leave the rekeyed base
where nobody can reach it. The client refuses `rekey` on the test licence, and the relay refuses a
begin under another key on a test route; testers pair again with a new key instead.

### The owner removes a device in the app (owner removal notice)

The owner removes a device from **Devices & sync → Remove this device** (owner role and owner PIN,
checked again in the command layer; recorded as a `sync.device_removed` op), or a device retires
itself (**Retire this device**). The app signs a **removal notice** with the key of the device it
runs on: `{ v, licenceId, deviceId, pubKey, lastSeq, lastHash, reason, by, at, sig }`, where the
bound is the relay's head of the removed device and `reason` is `lost`, `broken`, `replaced` or
`retired` (`@dawa/licensing` `signRemovalNotice` / `verifyRemovalNotice`).

**Who may remove whom** (`mayRemoveDevice`, applied by the relay and by every till): a device
removes itself (`retired`), or a device that joined after it (`activatedAt`; on a tie the licence's
list order decides, so exactly one of two such devices is the older), at once. A **newer** device
may remove an **older** one only after a **24-hour wait** (`REMOVAL_WAIT_MS`):

- It asks (`POST removal/request`, owner PIN, recorded with `stage: 'requested'` and the reason the
  relay holds). The relay stamps the request with its own clock and lists it on every pull
  (`removalRequests`), with when it may be finished.
- The older device shows a banner on every screen with a one-tap **Cancel** (owner PIN, any owner;
  `POST removal/cancel`, recorded with `stage: 'cancelled'`). The list is published after every
  round, a blocked or failed one too (a hostile device's unopenable batch stops the sync, not the
  banner), and Cancel is its own call, so it works while sync is blocked. The banner and Devices
  match the request on device id and key.
- **The target must have been able to see it**: the relay notes the pull whose reply first carried
  the request to the target, and counts it as seen at the target's next authenticated call (it got
  that reply). The request matures a full 24 hours after that (and never before 24 hours after it
  was made), or a week after it was made while the target never saw it
  (`REMOVAL_UNSEEN_FALLBACK_MS`): a PC offline over the weekend gets a whole day with the banner
  once it is back, not seconds. The dialog says so. "Seen" means the device **received** the
  request (the banner is then on every screen for at least a day), not that a person looked at it:
  the relay cannot tell, and waiting for a human would let a broken or unattended PC block a
  rightful removal for ever. So a PC left syncing unattended for more than a day can be removed
  without anyone noticing.
- **Sync first on this path too** (the owner's rule): once the wait is over, a `lost` request is
  finished at once at the relay's head. For `broken` or `replaced`, the requester first sends a
  signed ask carrying the request's stamp (`waitFrom`; the relay checks it is its own, matured and
  not cancelled, and the target checks `at - waitFrom >= 24 h`). The target sends everything and
  retires itself at its own head when it is quiet with no cart open, under the same checks as any
  ask. Only if it has not within the 10-minute grace does the requester finish at the relay's head
  (never below what its own ledger holds of the target). **Cancel stops such an ask too**: it
  deletes the stored ask with the request; the relay serves a stamped ask only while its request
  stands (matured, not cancelled); and the target answers it only if that very request (requester,
  key, stamp) is in the list it received in the same round, and asks the relay once more right
  before signing its retirement (a Cancel that landed after that round's pull is honoured).
- The finishing notice carries the relay's stamp as `waitFrom`, dated no earlier than the end of the
  wait; the relay checks the stamp is its own, for that requester and key, not cancelled, and
  matured by its clock; every till checks `at - waitFrom >= 24 h`. A refused finish backs off (a
  minute, doubling, at most an hour); a refusal that cannot change is shown on the Devices row.
- **Stale requests go**: a request lapses 30 days after it was made (`REMOVAL_REQUEST_TTL_MS`), and
  is dropped when its requester is removed or when the licence no longer lists the target's key or
  the requester. A second newer device requesting the same target replaces the first request and
  restarts the wait (it only protects the target).

To remove an older device **at once**, the owner uses a device added before it (its PIN there):
that device removes it under the first rule. A stolen phone therefore cannot remove the
pharmacy's PC without the PC having been able to see a day's warning (a week if it stayed
offline). Limits: a relay that colludes with a stolen device could stamp a backdated request (the
tills cannot see real time, so this rests on the relay, like the other availability promises); and
a stolen device that is **older** and online can cancel every request to remove it, and remove
newer devices itself: only the vendor's licence revision removes it then.

**Removal-notice hardening.** Two further checks on every till:

- **The signed request.** A newer device's request is signed by that device (after the owner PIN
  there), bound to the licence, and carries only the target's id and key, the reason, the
  requesting device and its `at` (`signRemovalRequest`; no personal data). The relay takes it only
  from the device that signed it, with `at` within five minutes of its clock, keeps it with the
  request, and serves it with the pending requests. The notice that finishes the request, and an
  ask after it, carry that signed request: `mayRemoveDevice` refuses a "newer removes older"
  removal without one by the same device, for the same device, key and reason, whose `at` is no
  later than the relay's stamp (`waitFrom`) plus five minutes (`no_request`); the relay also
  requires the very request it holds. **What the tills can and cannot check** (#135 review S1,
  N1): the request and the notice are signed by the same device, so its `at`, the notice's
  `waitFrom` and `at` are all that device's word; a till checks that they are consistent and that
  the request binds the licence, the device, its key and the reason, but it cannot verify the
  24-hour wait. That rests on the relay (it stamps `waitFrom`, checks `at` against its clock, and
  requires the request it stored), and for a device since removed on the rule above. Likewise a
  request carries no nonce: that it was not cancelled is the relay's word too. A notice
  without a request is refused: requests made by an earlier version are made again (the RUNBOOK
  says so; cloud sync was not in production then).
- **Notices signed by a removed device.** A removed key can sign anything, and the relay is not
  trusted for order. A till ignores another device's removal signed by a device it knows was
  removed (a notice it holds, a licence bound, a removal it signed), unless it held that notice
  before it learned of the signer's removal. In a page the relay serves, a removal anywhere in
  the page counts against its signer (the relay orders the page); the till's own kept notices are
  judged in the order it took them. In a key handoff chain, such a notice counts when a **later**
  link carries its signer's removal and the link carrying the notice was made by another device
  that is not known to be removed (the chain's order shows when that maker held it; a link made by
  the signer itself shows nothing, #135 review M1). An earlier link may then leave the device of
  an ignored notice out or not; the final link may not leave it out (#135 review S2); a device never locks on a notice signed by a device it knows was removed. **The
  trade-off** (chosen over recording every signed removal in the signer's own ledger, which would
  order them for good but needs a new system op on every removal path): an honest removal made by
  a device that was itself removed later, which a till first sees together with or after that
  device's removal, is ignored there. Tills can then differ on it until the key change after a
  removal (S8, its handoff carries the notices its maker holds) or the vendor's revision settles
  it (a revision that drops the signer makes its notices unverifiable everywhere anyway).

**At the relay** (`POST removal`, authenticated like any write): the notice must verify against
the licence the request presents and be signed by the requesting device. In one transaction the
stated bound must be the relay's head of that device (else 409 `removal_bound` with the head in
`high`/`highHash`; the app signs again, three times at most) and at least one other listed device
must stay (else 409 `removal_refused`). The notice is stored (`X:<deviceId>`, kept through a wipe)
and from then on **that key is refused everything** (423 `device_removed`), checked at the entry and
again inside the push transaction, so a push already on its way cannot move the bound. The same
device id under a new key (added back by the vendor) is not affected. A refused notice blocks
nothing.

**The relay never locks or retires a till on its own word** (review M1). A 423 `device_removed`
carries the signed notice; the till locks only once that notice verifies against its licence for
its own key (else it says "the cloud refused this device as removed, but showed no valid removal",
and selling goes on). An ask (below) is a message signed by the asking device
(`signRemovalAsk`: target, key, reason, `at`, `until`, at most 15 minutes), checked by the target
with `verifyRemovalAsk` (signature, who-may-remove rule, expiry) before it does anything. A till
never retires itself when it is the last device it knows of: it counts the devices its signed
licence lists, less those removed by notices it has verified itself (kept on disk), so the relay
cannot change that count. It can only withhold a notice, and then the till counts one device too
many: it may refuse to retire although another device was in fact removed, which is the safe side.
The target allows its clock to run up to two minutes ahead of the asker's when it checks an ask's
expiry (`REMOVAL_ASK_SKEW_MS`); the relay checks the exact time. **The bound is never the relay's
word alone** (M2): a device retiring signs its own last change from its own ledger and refuses if
the relay holds anything else; a device removing another refuses a relay head below what its own
ledger holds of that device (or another op at that seq), on the first try and on a `removal_bound`
retry.

**At the tills**: notices ride along with every pull page (`removals`). Each till verifies them
against its own licence (signature, the rule above) and bounds the removed key exactly like a
licence bound (`beyond_removal`), before the batches of that page. The relay is not trusted for
this: a forged or rule-breaking notice is ignored, and a relay that keeps serving the removed key
past the bound is refused by the tills. Verified notices are **kept in the ledger**
(`sync_local`; each pull page's new notices in one awaited save, saves queued one after another, a
failed save offered again on the next pull), loaded and verified again when sync starts, and counted by `heldBeyondRemoval`, so
a relay that stops serving one after a restart cannot lift its bound.

**Sync first, then remove** (the owner's rule). The removing device first syncs, so it holds every
change the removed device ever sent; the bound is then the relay's head of that device.

- **Lost or stolen**: blocked at once at that head (a thief could otherwise send made-up sales).
- **Broken or replaced**: the remover asks first (`POST removal/ask` with the signed ask, same rule
  as a removal; kept about 10 minutes, `REMOVAL_GRACE_MS`). The relay wakes the device's socket
  (`{op:'removing'}`, which only makes it pull) and serves the signed ask on its pulls
  (`removing`); the device verifies it. That device, online, pushes everything it holds and, once
  nothing waits, retires itself with a notice at its own last change. The remover polls
  `POST removal/status` and shows "Asking … to send its last sales… (waiting up to 10 minutes)",
  then "All its sales arrived. Removed." and syncs once more to fetch them. If the device does not
  answer in time, the remover blocks it at the relay's head: "It didn't answer. Removed; sales it
  never sent are lost." The first notice for a key stands, so an answer at the last moment wins and
  nothing is lost. A device asked while a sale is still unsent, or with a cart open, waits for the
next round (within the ask's time). The remover keeps the ask (`sync_local`) until it sees the
removal on a later pull and records the owner's `sync.device_removed` then, so the record is
written even if the dialog was closed during the wait.

**The removed device** gets 423 `device_removed` with the notice and, once it verifies, shows a
full-screen "This device was removed" (or "…is retired") in place of the till, so it records no sale
that would be lost; its ledger stays on it. The mark is kept for that key only, and the relay
refuses that key for good: the device rejoins only set up afresh as a new device (a new key). The
screen's **Set up as a new device** (typed confirmation) does that: at the next start, before the
database opens, it wipes the ledger, the device key and id, the sync key, the licence copy, the
local network hub's records and the mark (in the desktop app also the native ledger and hub files,
`device_wipe`), clearing the "wipe pending" note last, so an interrupted wipe finishes at the next
start and never leaves a half-joined device. In the desktop app the computer's own window also asks
before erasing (`confirm_device_wipe`, with fixed words): that yes lets one `device_wipe` run within
10 minutes, and `device_wipe` asks itself when there is none. A no erases nothing and drops the
"wipe pending" note. The same window asks before a start-over is staged and before leaving the
pharmacy. The browser then waits for the pharmacy's code; the
join takes a seat as usual (activation request, or the test licence on a TEST build). A device
that joins after a removal never installed a revision listing the removed device: its key comes
from the current revision's `removed` entry. Cloud and LAN read the removed chain through the
per-device range index. They recompute original content hashes and save bounded rows of hashes
until the chain reaches the signed sequence and hash. A ledger already holding the exact signed
bound keeps its per-batch checks. When it needs proof, the normal delivery cursor stops before
the held page, including changes from other devices. The verifier can look ahead for erasure
evidence without applying the later pages. Separate checkpoints keep both passes from starting
over after an interruption. A missing range retries after a minute, then doubles up to an hour.
The checking pass handles at most 16 indexed or evidence pages or 20 seconds at a time, and
allows up to 5,000,000 ops for each removed device. The next round continues from the saved
position. At the cap, the hexadecimal hash rows alone take about 325 MB (310 MiB) per device,
plus database and erasure evidence overhead. The ordinary pull page keeps its own size limit.

A new `patient.erased` record pins the original hash and previous link alongside the
placeholder digest. A placeholder in a removed chain needs an exact match for this tuple and
patient. An erase by a device listed on the current licence can vouch from the local ledger or
from a pulled batch whose content hashes connect it to the author's signed endpoint. A later
erase by the removed device itself can also vouch once its recomputed hash is part of the chain
through the signed bound. Legacy erases lack the original links. If a match is missing, the
delivery cursor stays before the held page and retries back off while the till can still push
its own changes. The checkpoint stores hashes, cursors and evidence digests outside the ledger.
A till with no users and a sync
key for its installed licence waits for users even if it is the only device listed.
The Devices list shows a device as synced only once its signed head beacon holds another device's
ops (its first round brought the pharmacy's data); until then "waiting for its first sync", and
after 30 minutes "has not synced yet". **Retire** first sends everything (refused while changes wait, e.g. offline), so nothing is
lost.

**The vendor follows**: the signed revision that drops the device carries the same bound (the
relay's head cannot move once the device is blocked), and frees the seat; until then the device
stays listed (the seat is used) and the notice plus the tills' enforcement are the protection.

**The vendor's queue (part b).** The vendor key never leaves the vendor's computer, so the relay
queues the removals for it. Each verified notice the relay takes (`X:<deviceId>`, now with the
time it took it) is an entry while the newest licence the relay holds still lists that device with
that key, for 30 days (`REMOVAL_QUEUE_MS`; the block itself stays for good). Rows recorded before
this change have no time and are never queued (staging only: production sync was off); support
frees those seats with `remove-device`. A per-pharmacy key `rmq:tenant:<licenceId>` in the Worker's
KV (`USAGE`, expiring after 30 days by itself) indexes the pharmacies with entries; the object
holds the entries. The index is written before the object marks itself queued, and again on a
duplicate notice, so a failed KV write answers 500 and the app's retry repairs it; taking a
pharmacy out deletes the index key first, then the mark, then checks again (a removal taken in
between is put back). Never for the public test licence: its devices re-sign it themselves as
before.

`GET /v1/sync/vendor/removals` answers only a request signed by a vendor key
(`x-dawa-vendor: v1.<ms>.<nonce>.<sig>` over method, the relay's host, path and time, two minutes
either side: a header made for staging does not work on production; never the test key, even on
staging; a read, so no nonce store), checked in the Worker, which then asks each listed object (a
header only the Worker sets, stripped from anything a client sends) for its entries and its newest
licence. It answers 25 pharmacies a page (`next`, then `?after=`), so a request costs at most 25
KV reads and 25 object calls whatever the size of the queue; the CLI reads every page.

`dawa-licence pending-removals` lists the entries with each notice's **removal code**
(`removalCode`: eight Crockford base-32 characters from a hash of the notice's signature,
`XXXX-XXXX`), which the app shows the owner next to the removed device ("To free its seat, give
DawaTill this code: …"; not on TEST builds). The relay is trusted for none of it. The CLI verifies
the relay's licence with the vendor key and the notice against it (signature, who-may-remove rule),
and ages the entry by the earlier of the notice's signed time and the relay's. **A notice is
superseded** (`removalSuperseded`) when the licence lists its device with that key as activated
more than a day after the notice was signed: the vendor added the device back.
`verifyRemovalNotice` then refuses it, so the relay takes no such notice, drops its row when it
takes the licence that adds the device back (the device is served again), and the tills stop
bounding the key, all by the same rule. `activatedAt` is stamped by the vendor's own computer,
whose clock nothing checks, so the margin is a day: a vendor clock running ahead by less can never
un-remove a stolen device. A device added back within a day stays blocked (it fails closed) and is
set up afresh with a new key. **The relay takes a new notice only when its signed `at` is within
five minutes of the relay's clock** (`REMOVAL_NOTICE_SKEW_MS`; a notice it already holds is
answered as before), so no device can date a removal far ahead to keep it from ever being
superseded. Tills date notices, asks and key handoffs by the relay's clock (the `Date` of its last
answer, exposed to the app by CORS), so a till whose own clock is wrong can still remove a stolen
device; but **only within an hour of the till's own clock** (#128 review M2): the relay is not
trusted, and one that could set a till's signing clock freely could date the owner's removal days
back (so it counts as superseded and the stolen device keeps the key) or a key handoff hours
back. Beyond the hour the till signs nothing and says "Check this device's date and time"; an hour
can never reach the day of the supersede margin. A till never sends a removal that would not count
here (superseded), and never hands a new key to a device it signed a removal for, whatever any
later check says of that notice. A till does not take a notice dated more than a day ahead of its
own clock (it could never be superseded); a till whose own clock is more than a day behind would
therefore ignore real removals, so the app shows "This device's clock is behind. Set its date and
time." when that happens. The list of removals a till signed lives in memory only; after a
restart its kept notices do the same work (a removal that would not count is never sent). With
`--code`, the CLI needs the vendor's **own last licence** of the pharmacy (`--licence <file>`): it
signs revision + 1 only from that file, and only when the relay holds exactly it (same revision,
same signature). A relay behind it (a renewal or activation the owner has not installed yet, or a
compromised relay serving an older revision that had more seats) or ahead of it, or holding
another licence with that revision, gets nothing signed and the vendor is told which. A code two
entries share is refused. It signs at the notice's bound and posts the revision (`POST revision`),
writing the file only once the relay took it; it never moves the bound (a relay answering another
head gets nothing signed: a lower bound would make the tills drop ops they hold). The worst a relay
can do is hide an entry; the owner still has the code. The entry clears when the relay takes a
newer revision that no longer lists the device (the CLI's post, or a till that installed the
revision and syncs with it): the object then deletes the index
key once nothing waits. The removal itself does not change the sync key; the app changes it
right after the removal ("Key handoff" below). **TEST builds**: the device that removed another re-signs the
public test licence without it, with the bound, installs it and posts it (`POST revision`), in place
of the vendor; a retiring device only posts it. (On staging anyone with the sync key can post a
self-signed test licence, for instance adding a removed device back under a new key: accepted for
TEST builds only.) Tested: the relay (block, the bound race, the
rules, the last device, a lying relay refused by a till, the ask and its lapse), the web flow, and
the real Worker E2E (the PC removes the phone as broken; the phone, back online, sends a change it
made offline and removes itself; it locks; the test licence drops it).

### Key handoff: the remaining tills switch to the new key by themselves (part c)

A rekey (above) used to leave every other till on `wrong_key` until the owner re-paired it with a
QR code. After a lost or stolen device that is the moment the pharmacy can least afford it. The
**key handoff** gives the new key to each remaining till, end to end, with the keys the tills
already have: their Ed25519 device keys, listed in the vendor-signed licence.

**The message.** The till that rekeys (the remover, after the owner PIN) makes a fresh 32-byte
sync key and a fresh X25519 key pair (`eph`) for this message only. For each recipient it converts
the recipient's listed Ed25519 public key to X25519 (the birational map, `toMontgomery`), and
wraps the new key:

```
shared = X25519(eph.secret, toMontgomery(recipient.pubKey))   (all-zero result refused)
info   = "dawa-rekey-wrap-v1|" licenceId "|" oldKid "|" newKid "|" deviceId "|" pubKey "|" eph.public
kek    = HKDF-SHA256(shared, salt "dawa-rekey-v1", info)          (32 bytes)
w      = AES-256-GCM(kek, iv: 12 random bytes, newKey, additional data: info)
```

The signed message (`@dawa/sync` `rekey.ts`):

```
{ v:1, kind:"rekey", licenceId, by, oldKid, newKid, at, eph,
  to: [{ d, k, iv, w }],          every recipient: device id, its listed key, its wrapped key
  notices: [RemovalNotice],       the owner notices that justify leaving devices out
  sig }                           a device proof of `by` (purpose dawa-sync-rekey-v1) over
                                  sha256("dawa-sync-rekey-v1\n" canonicalJson(the rest))
```

The signature is the device-proof mechanism the batches use (the transport never holds the
device's secret; the app's signer does). The ephemeral secret is dropped once the message is made.

**Who gets it, and who does not** (`rekeyRecipients`, the same function on the sender and on every
receiver, from each one's own licence): every device the licence lists, with its listed key,
except (a) a key the till holds a verified removal notice for (its own, or one in the message), or
a removal bound in the licence, and (b) a device the vendor activated after the message's `at` (it
joined later and is paired with the new key by QR, as before). **A removed device never gets the
new key**: it is not a recipient, and an X25519 share is computed only for a recipient's key.

**At the relay.** The rekey's `compact/commit` carries the message. In the same transaction as
the epoch flip, the relay checks what it can (the signature against the presenting licence, `by`
is the requesting device, `oldKid` is the current key id, `newKid` the compaction's key id, the
notices verify, coverage against the licence the requesting device presents, which is never older
than the newest the relay holds, and the removals the relay holds; and `at` within five minutes of
the relay's clock, like a notice, so a remover cannot backdate it to leave out devices activated
since) and stores it as `K:<oldKid>`: the tills never see a new key id without its
message, nor a message for a key id the relay does not use. A rekey commit without a valid message
is refused (`400`). Messages are kept through wipes and compactions, the newest 16 (about 8 KB
each at most; a rekey costs one of the day's three anyway). `GET rekey?from=<kid>` (authenticated,
also on a read-only licence, whatever the till's key id) answers the chain from that key id, at
most 16 messages, oldest first. A removed device is refused it like everything else (`423`).

**At each remaining till** (`verifyRekey`, then `openRekey`; the relay is trusted for nothing):

1. well formed, for this licence, signed by `by` with the key this licence lists for it;
2. `by` is not removed: never by a notice the message itself carries; and, for the newest
   handoff (the relay's check at commit, and the tip of a till's chain), not by a verified notice
   the till holds or a licence bound either, whenever it was removed. An earlier link of a chain
   signed by a device removed only later is judged over the chain (below, #128 review N18); a carried notice that a later licence revision settled (its
   device no longer listed, or added back) is ignored, any other that does not verify, or is
   dated more than a day ahead of the till, refuses the message. (A notice whose signer a later
   revision dropped while its target is still listed no longer bounds the target here, exactly as
   `applyRemovalNotices` treated it before this change: the vendor's revision decides);
3. `oldKid` is the till's current key id: a message for an earlier key id is a **replay** and is
   ignored; `newKid` is not a key id this till already moved away from (no going back);
4. `at` is at most 24 hours ahead of the till's clock and at most 30 days old;
5. **nobody is locked out**: every device this till's licence lists, with its listed key,
   activated by `at`, that neither the message nor this till knows to be removed, is in `to`; no
   device the message itself removes is; no duplicates. A recipient this till knows was removed
   (perhaps only since: it rightly held that key then) is judged over the chain (below);
6. its own entry unwraps (the X25519 share needs the till's device secret: the app's
   `keyAgreement` callback), and the opened key's id is `newKid`.

Then the transport switches to the new key (new relay id, so the engine's cursor and pushed mark
start afresh) and calls `onRekey(newKey)`; the app stores the key and restarts sync. A message
that fails any step switches nothing; the till shows "The pharmacy's sync key changed and this
device could not take the new one. Add it again with the QR code from a device that syncs." (the
QR path, unchanged). Only a refusal does that: a dropped line, a server error or too many requests
while following leaves the till offline and the next round tries again, and a refusal that counts
devices differently (`coverage`, `bad_notice`, `not_recipient`) first fetches a newer licence
revision, if the relay holds one, and starts again with it.

**When a till follows.** On `wrong_key` from the relay (a push or blob write under the old key id),
or a pulled batch sealed under another key id, the till asks `GET rekey?from=<its kid>` (again
from the newest key id reached, while the relay has more) and checks **the chain as a whole**
before it switches at all (`verifyRekeyChain`, #128 review M3): each message as above, in order,
and then, with no clock, **the final key is handed to no device this till knows was removed** (its
own notices and bounds, every notice any message of the chain carries, and those a later vendor
revision has settled since). An earlier handoff may have given its key to a device removed since,
however the till knows of the removal: that device holds only the earlier key, under which nothing
is written once the chain is followed, so the final key alone decides. (Requiring a later message
to carry the device's notice, as a first version of the rule did, refused an honest chain of two
removals minutes apart once the vendor's revision had dropped the second device: its carried
notice is then settled and says nothing, #128 review M4.) **The signers of a chain** (#128 review N18): the final key must not have been made by a device
known to be removed (it holds that key, and no honest link can follow from it), or the chain is
refused (`signer_removed`); and no link may be signed by a device whose removal an **earlier**
link of the chain carries: by the chain's own order, with no clock, it signed after it was
removed. A device that changed the key and was removed only later (its notice in a later link)
made only an earlier key, under which nothing is written once the chain is followed: that chain
is followed, also by a till that already holds the device's notice (before, such a till refused
it and had to be paired again). A chain that ends handing the key to a known-removed device
(the relay cut it short, hid a removal from the rekeying till, or the owner's next key change has
not happened yet) is `chain_incomplete`: nothing is switched, the till stays offline and waits for
the next link, and nobody has to pair again. After 30 minutes of waiting it tells the owner what
ends it: "The pharmacy's sync key changed but a removed device still has it, so this device waits.
On a device that syncs, the owner opens Devices and presses Change the sync key. Or add this device
again with the QR code." It keeps following every round, so the owner's next key change ends the
wait by itself (#128 review S8). So two removals minutes apart, with a till that
learns of the second before it follows the first, end on the final key; and no backdating, by any
amount, can make a till take a key that a device it knows was removed holds. (An earlier version
judged each message by its own `at` with a slack; the relay controls the clock on both sides of
such a gap, so that traded safety against availability.) A till that was **offline** during the
rekey, or through several, catches up the same way when it is back, within 30 days and 16
rekeys; beyond that it is paired again by QR. The relay applies the same rule to a handoff it
takes: as the newest, it may give the key to no device the relay holds a removal for
(`409 handoff_coverage`).

**No op is lost across the switch.** The ledger is the only queue: the transport keeps unsent ops in
memory only and drops them at the switch; the engine pushes again from the relay's mark under the
new key. Everything the relay held before the rekey is in the rekeyed base (re-sealed, original
signatures kept); a push under the old key during the rekey is held back (`rekey_in_progress`,
retryable) and after the commit is refused (`wrong_key`), never half-taken; the till then switches
and pushes it again. Pulls restart from the new epoch (`cursor_ahead`), and ingest skips what the
till has. A crash between the switch and the app storing the key is harmless: the relay keeps the
message, and the till follows it again (the same key comes out).

**When the app rekeys.** Right after the owner removes a device, whatever the reason, also when a
broken or replaced device sent everything and retired itself: it still holds the key on its disk,
and a replaced device is sold or handed on. The same when a removal request finishes by itself:
the requesting device, having removed the older one after the 24 hours (or seen it send everything
and retire), changes the key in that sync round, and tries again in a later round, with a backoff, if that
fails (#128 review S8). What it owes is kept on disk, so an app restart in between does not
forget it (N15).

**One key change per removal, decided by order, not by clock** (#131 review M1). Each till keeps,
for its current key only, the removals that the verified handoff introducing that key carried
(its own rekey's, or the last one it followed). That handoff was built after each of them and
leaves each device out; a removed device cannot be paired again with the key by QR unless the
vendor adds it back (`removalSuperseded`). So a key change owed for a removal is dropped, before
or after its delay, once the current key's handoff carried that removal, whoever made it. When the
key came another way (by QR: nothing is known), the key is changed. Who held a key is never used:
a device paired by QR with the current key is in no handoff.

**After a self-retirement** (Devices, "Retire this device") the retiring device changes no key (it
is the one leaving). Every remaining device owes the key change when it first sees the
retirement, staggered by activation (N16, #131 review S2): the device activated first after ten
minutes, the next after twenty, and so on; each drops it once the current key's handoff carried
the retirement. A retirement that answered an ask is followed by the asking device's own key
change (S8), so normally nobody else makes one; if the first device is off, the next one does.
Retirements a device finds on its first round (after an upgrade, a reinstall, a new pairing) are
owed the same way (#131 review S1): a device paired by QR inherits what the pairing device knew of the key:
the code carries its removals (`r=` in the fragment, at most 16), and the new device counts only
those it verifies itself, with its own notices and bounds (#131 review S4). Whatever the row says,
from a switch or a pairing code, only removals this till itself holds as removed count (S5).

**Giving up** (N17, #131 review S3, M2). A failure is tried again with a backoff (a minute,
doubling, at most an hour); a dropped line, a server error, another till compacting or too many
requests this minute is not counted. The day's key changes (or compactions) used up is a
`429 daily_limit`: tried again only after midnight UTC, when the relay's day turns, and counted. A
line too slow to finish the key change is the same: tried again after midnight UTC, and counted
(review #183). A till asks the relay first with `compact/begin` `{ check: true }`, which runs the day's counts and
the "another till compacting" check and begins nothing, so a refusal costs one small request,
not a read of the whole history (a relay without the check begins for real; the till then reads
after that begin, as before). Failing for a day, it is given up
and the owner is told on that device: "The sync key could not be changed after a device was
removed. On this device, open Devices and press Change the sync key." The warning clears once the
key id changes, on any device (by hand here, or another device's key change). It shows only on
the device that owed it (its status line and Devices); the owner learns of it elsewhere only
through the tills that need the next key (the 30-minute message above). Changing the key by hand
also settles what this device owed, with one key change, not two. The removal dialog says "Changing the
sync key…" and then, plainly, whether it worked. **Devices & sync → Change the sync key** (owner,
owner PIN) does it any time (after a failure, or after a contested pairing code). Decided by the
licence, not the build: never on the public test licence (it cannot rekey, above), whose devices
are paired again as before. The handoff is built after the compaction's last pull, so a removal
that arrived meanwhile is counted; one that reaches the relay later still is refused
(`409 handoff_coverage`) and the rekey runs once more. Notices, asks and handoffs are dated by the
relay's clock, within an hour of the till's own (above).

**One key for signing and for key agreement.** The device's Ed25519 key signs (proofs, batches,
notices, handoffs) and, converted to X25519, receives the wrapped key. Reusing it is sound here: a
till runs the X25519 step only on an ephemeral key from a message whose signature it has already
checked, so nobody gets an oracle out of it, and the conversion is the standard one
(`toMontgomery`, the clamped first half of SHA-512 of the seed, as libsodium's
`crypto_sign_ed25519_sk_to_curve25519`). A separate key would need a licence format change.

**What it does not stop.** A device that is listed and not removed can sign a rekey (as it could
rekey or wipe before): the coverage rule means it must give the key to every other device, so it
can no longer lock them out with it. A device that joined after the message's `at` is paired by QR;
the relay takes an `at` only within five minutes of its clock, so a sender cannot backdate it to
leave out devices activated since. A relay that hides an owner's notice from a till and
serves a rekey signed by the removed device can make that till follow it, exactly as it could make
that till keep taking the device's batches: the notice is the protection, and the remover's own
rekey carries it.

**Tested** (`packages/sync/src/cloud/rekey.test.ts`, `apps/cloud-reader/src/sync/rekey-handoff.test.ts`,
the web `remove-device.test.tsx`): the honest path; a till catching up after two removals, and one
on the vendor's later revision; a till whose clock is an hour off (dated by the relay) and a
handoff dated ten minutes off (refused); a retired device left out; transient errors while
following; an oversized handoff; the newest 16 kept; a lying relay (every field changed, a wrapped key
swapped, a recipient dropped, an earlier message replayed, one message at a time, a message made
up); the removed device (no entry, none opens with its key, refused at the relay, its own rekey
refused by a till that holds the notice); a listed device leaving another out; a key that is not
the announced one; offline tills across two rekeys with every op arriving; a crash before the key
was stored; the relay refusing a key change without its handoff or with another device's. **A
mutation sweep** (`node scripts/rekey-mutation-sweep.mjs`) disables each guard of the handoff in
turn (verifyRekey, openRekey, the recipients rule, the transport's follow and relay clock, the
relay's checks, size limit, clock window and trim, the app's handling of transient errors, its
wait for an unfinished chain, the key change it owes after a removal (kept on disk, after a
retirement, given up after a day), and, since the removal-notice hardening, the signed request and the notices of removed signers) and runs the rekey, queue, relay and licensing removal and web removal tests: 117 of
117 are caught (the chain rule with each way a till knows of a removal, the chain's signers, the
relay clock bound and every check named above included). Four more are left out as equivalent (no
behaviour changes: a signer check the proof check already makes, the all-zero X25519 check
`@noble/curves` already makes, the licence-bound part of the check when building a handoff,
since a licence bounds only keys it no longer lists, and the filter on the removals kept at a key
switch, which the same filter when they are read back already makes). Each sweep so far also found gaps in the
tests, all now tested: the key id of an opened key; a handoff carrying its own signer's removal;
a superseded removal refused here rather than by the relay; the retry after a racing removal; a
handoff leaving out a device known removed; a recipient activated after `at`; a removal carried
earlier in the chain. Also tested (#128 review M4, S8): two removals minutes apart followed by a
till that first installed the vendor's revision dropping the second device (or both), with and
without that revision's bounds, at the relay and on its own; a final handoff still listing a
removed device, settled by the revision or not, refused; a finished removal request changing the
key (retried with a backoff, never on the test licence); the owner told after 30 minutes of
waiting, and the wait ending by itself on the next key.

Also tested (#128 review N15–N18, #131 review): the key change owed surviving a restart; after a
device retired itself, the remaining devices changing the key in activation order, once, and none
of them when the current key's handoff carried the retirement; a device paired by QR after the
last handoff and then retired getting its key change; retirements found on a first round owed
unless the key keeps them out; a finished removal request skipped only when the key keeps that
device out; giving up only after a day, dropped lines not counted, the warning kept across a
restart and cleared when the key id changes; a key changed by hand settling what was owed with one
key change; a chain whose earlier link was signed by a device
removed later followed, with or without its notice held; a link signed after an earlier link
carried its signer's removal refused.

**The LAN (ADR-027).** Rekeys never go over the LAN. Once the app runs the LAN transport, a key
change taken from the cloud must also restart the LAN transport under the new key (SyncProvider
restarts sync on `onRekey`, which should cover it); LAN5 wires and tests this (#128 review N14).

### Head beacons: a relay withholding batches from one till

Each till publishes a **beacon**, `beacon/<sha256(deviceId)>`: its view of every device's head
`{ seq, hash }` and the time, sealed and signed like a snapshot, writable only by that till, whose
version never goes down. `compareBeacons(local)` reads every till's beacon and reports:

- `fork`: another till saw a device's op at some seq with a different hash than this ledger has;
- `behind`: another till saw a device further than this till has, for longer than ten minutes,
  **and the relay's own heads say it holds that device that far**: the relay may be withholding
  batches from this till. A beacon past the relay's head is a producer that has not pushed yet
  (offline, over quota): nothing is withheld, nothing is reported;
- `rollback`: the relay serves this till's own beacon older than it last wrote;
- `missing`: this till's own beacon is gone although it wrote one in the current epoch (a
  compaction or wipe deletes every blob on purpose, so a beacon from an earlier epoch is not owed).

The time and epoch of the last beacon are kept in the till's state store, so `rollback` and
`missing` survive a restart. The engine publishes after each round, compares, and shows the owner
what it finds. A relay that serves this till no beacons at all reports `missing`; one that hides
only other tills' beacons is not detected (the transport does not know which tills should have
one).

## Threat model

Assets: the pharmacy's ledger (sales, stock, prices, customers and patients where recorded, user
records), its snapshots, and the integrity of what each till applies.

| Adversary / event | What they can do | Why it is contained |
|---|---|---|
| Someone who reads the Durable Object storage or the Worker (a Cloudflare insider, a leaked account token, us) | See per pharmacy: device ids, seq ranges, the chain-end hashes of each batch, sizes, arrival times, key id, number of tills, blob names and versions. Cloudflare request logs may record a WebSocket ticket (it names the tenant) | **Cannot read any op or snapshot** (AES-256-GCM, key only on tills). Metadata is the accepted leak (PLAN §3.4 "the server sees only metadata"). |
| The same, actively | Drop, delay, reorder or replay stored batches; serve one till an old view or an older snapshot; refuse service | **Cannot forge or alter a batch or blob** (AEAD over header and body, plus the producing till's signature). Reordering within a device is caught by `seq`/`prevHash`; a replayed batch is an idempotent duplicate at ingest; a blob carries its signed version. Withholding from one till is reported by the head beacons (`behind`, `rollback`). |
| A till restored from an old backup, or two installs claiming one device id | Write a second chain for the same device | Refused as `409 fork` (seq and hash must continue), and an overlap is checked against the relay's copy before carrying on (`conflict: 'fork'`); the till can first pull its own later ops (`own=`). |
| A relay re-created, or a till moved between servers, pharmacies or keys | A stale cursor would skip batches | Epoch in every cursor and `409 cursor_ahead`; client state keyed by `relayId`; the reader starts over. |
| Network attacker | See TLS traffic sizes and timing | TLS to Cloudflare; content is end-to-end encrypted regardless. |
| Someone holding a copy of the licence file (it is not secret: it is in exports' watermark metadata) | Nothing with a licence; may call the licence-less endpoints | Every licensed request needs a fresh proof by a till's private key. Licence-less calls: per-IP limit at the Worker, a separate per-pharmacy bucket, an HMAC ticket checked before routing, a pairing-token proof for `licence`. |
| Replay of a captured request | Nothing | Proof is single-use (nonce kept in the pharmacy's object), valid two minutes, bound to method, path, query and body; tickets are single-use. |
| A stolen or removed till | Until the vendor re-issues the licence without it: read and write like any till | The vendor (or anyone) posts the new revision to `POST revision`: the old revision is refused at once and sockets close. A `rekey` then puts everything under a new key it does not have. Its old batches stay verifiable. |
| A removed till that keeps writing | Sign more batches with its old key | **Bounded by the signed revision that removed it.** On a cloud-sync licence `dawa-licence remove-device --relay` records the removed key with the last op the relay holds of that device: `removed: [{ deviceId, pubKey, lastSeq, lastHash, removedAt }]` in the vendor-signed revision (cumulative; adding the same key back drops its entry, a later removal records a new one). The CLI posts the revision to the relay itself (`POST revision`). The relay first refuses a revision older than the one it holds (409 `stale_revision`), and treats the same revision number as a no-op only for the very licence it holds (byte-identical); another licence signed with that number, for instance by a vendor working from a stale file, gets 409 `revision_conflict` with the relay's revision, and the CLI writes nothing and says to start from the current licence: a licence file is not secret, so re-posting an old removal must not freeze a device added back since. It then compares each bound that is new (not identical to one its remembered revision carries) with its head of that device; when one differs it freezes **only that device** for an hour (its requests answered 423 `device_paused`, and the till says "Sync is paused: DawaTill is updating the licence…") and answers 409 `removal_bound` with the head, without raising the revision mark, so the other tills keep syncing on the revision they have. The CLI re-signs with that head and posts again, and writes the file only once the relay took that exact revision; then the mark rises and the device is refused for good. If the CLI gives up it says the device stays paused and to run it again. Every till reads the bounds from the same signed licence (`CloudInit.removedBounds`) and refuses, at pull, an op signed by a bounded key with a seq above `lastSeq`, or a different op at `lastSeq` (`beyond_removal`; checked per batch, so a batch straddling the bound is refused whole: an honest relay frozen at the bound never sends one). Deterministic, so the tills converge, and independent of the relay, which is trusted for availability, not integrity. A device the current licence lists again with that key is unbounded. **Ops held before the bound** (taken from a relay that ignored the mark, or reported a lower head than the truth to the vendor): at start a till counts them (`heldBeyondRemoval`) and shows a sync warning ("…made after it was removed… contact support"); they are never changed or deleted, since the ledger is append-only and hash-chained, so such a till and the others can differ until support resolves it. That warning is also the evidence of a relay that lied about the head: a lying relay cannot get rogue ops past the bound, but can pick a low or forked bound. **Still needed: a rekey.** The removed device holds the sync key and can read whatever the relay serves; `remove-device` says to have the owner change it. A removal signed offline (`--no-relay-bound`, warned) has no bound: that key then verifies at any seq until the rekey. **A replaced key** (`--replace-device-key`) is not bounded: the lookup keeps one key per device id, so the old key verifies nothing of that device once the new one is listed. That is a liveness cost, not a security one: its legitimate ops that a till had not pulled yet (a till joining later, a base re-sealed with original signatures) no longer verify there (`bad_signature`); the tills that hold them keep them. Keying the lookup by device and key (the batch's signer) would let the old key be bounded like a removal; not built. The cloud and LAN transports apply these bounds; the file relay will need the same check. Tested: `transport.test.ts` (bound, fork at the bound, unbounded, unknown key), the Worker (409 with the head and only that device frozen; removed, added back and removed again), the CLI, `heldBeyondRemoval`. |
| A stolen till, removed by the owner in the app | Keep syncing with its key until the vendor re-issues the licence | **Blocked at once** by the owner's signed removal notice (owner PIN on an older device): the relay refuses that key (423 `device_removed`) and every till bounds it at the notice's `lastSeq`, independently of the relay. It can only ask to remove an older device: removed after 24 hours once that device could see the banner (a week if it stayed offline), with Cancel there meanwhile, even while its sync is blocked. It still holds the sync key: the owner is told to have it changed. |
| The relay (or someone on its path) and the vendor's removal queue | Make the vendor sign a licence revision nobody asked for: drop a device, move a bound, re-sign a forged licence, or bring back an older revision (more seats, a dropped feature) under a new number; replay an old notice of a device added back since; read the queue | The queue answers only a vendor-signed request bound to the relay's host (never the test key). `pending-removals` verifies each notice (signature, who-may-remove rule, not superseded by the device being added back) and ages it by its signed time; it signs only from the vendor's own last licence file, only when the relay holds exactly that licence, and only at the notice's own bound; a relay answering another head or another licence gets nothing signed. Hiding an entry delays the seat only: the owner reads the removal code to support. Tested: `vendor-queue.test.ts` (licensing: forged, rule-breaking, foreign, stale entries, test key; relay: vendor auth, a client claiming the Worker's header, expiry, test licence never queued). |
| A legitimate till turned hostile (malware on a pharmacy PC, a stolen till not yet removed) | Write wrong ops under its own name; overwrite its own blobs. With a writable licence also: ask to **wipe** the cloud copy (it waits 24 hours, shown on every till, which can cancel it); **rekey** to a key no other till has, locking every till out (`wrong_key`); **commit a forged or garbage base**, which the relay accepts (it cannot read it), after which every reader stops with `bad_signature`/`bad_batch` and a new compaction cannot read the history | Cannot write as another till or overwrite another till's blob (signature, owner binding); its ops are attributed to it and hash-chained (the same trust as a LAN till). **No data is lost from the tills**: the cloud is a relay, every till keeps its full ledger and its backups. **Recovery** (runbook in CLOUDFLARE.md, cloud sync section): the vendor removes the till (new revision, `POST revision`: refused at once); a remaining till wipes with `forgetKey` and the owner re-pairs the others with a new key (SY3 QR); each till pushes its ledger again. Ops of a device that no longer exists come back only if a till that holds them compacts afterwards (their original signatures travel in the base); otherwise they stay on the tills and in their backups, not in the cloud copy. Budgets bound what such a till can cost: 8 compactions (3 of them rekeys) and three bases a day, rate limits. **The bound on holding the pharmacy hostage**: a rekey holds other tills' writes back for at most 20 minutes each, so at most an hour a day; a compaction keeps other tills from compacting (`compaction_busy`) for at most 20 minutes each; a base may hold only devices and ops the relay already holds, so made-up parts cannot keep a staging alive or grow it. A designated "owner till" for wipe and rekey (or an owner confirmation on another till) is a possible later step; not built. |
| A mis-paired till (wrong key) | Fill the stream with unreadable batches | Refused by key id; told to pair again. |
| Erasure of a patient's data (`patient.erased`, ADR-024) | The ledger scrubs earlier payloads in place, keeping their hashes; the relay still holds the original batches until a compaction | A compaction (run by the engine after an erasure syncs) replaces the history with a scrubbed base and the relay deletes the old ciphertext and every blob. Until it runs, only holders of the sync key can read the old copy. Receivers verify scrubbed ops through the chained erase op (core ingest). Cloudflare's point-in-time recovery keeps the old ciphertext 30 days. |
| A hostile till runs a compaction | Upload garbage, or a base that drops ops | The relay checks every device's chain by seq and hash and that each base reaches the head; readers check the original signatures over each range and the ops' hashes, and refuse what does not verify (and stop: recovery as in the row above). It cannot drop ops silently or forge another till's. |
| A till that has not ingested an erasure | Upload the erased original again (a re-push after a wipe, a new base, a snapshot) | The relay's record of erased ops refuses batches and parts that do not list them as scrubbed, and snapshots from a till behind the current epoch (`erased_op`); the residual gaps are listed under "Erased data must not come back". |
| Someone probing `POST licence` | Nothing | Needs a proof of a live, unclaimed (or self-claimed) pairing token from the QR and the private key of a device the newest revision lists, or a licensed till's own copy and key; a uniform 404 otherwise; per-IP and per-pharmacy limits that never touch the tills' budget. |
| Someone who photographed the pairing QR | The sync key, and the token until a device claims it | A claim needs a request signed by the key it names (checked before the claim), so a garbage proof claims nothing. The joining device claims the token as soon as it opens the code (10 minutes at most, single use); a later attempt is refused and counted, and the PC showing the code warns the owner. A photographer who claims first with their own key gets no licence: the vendor's tool signs a further device only when the relay confirms that this device and key claimed the code its activation request proves it scanned (`pairing/check`); the real phone is told to use a new code. They keep the sync key but no seat, so the relay serves them nothing; the owner should rekey (ADR-025 §6). Showing the code is recorded in the audit trail (and is not shown if that record fails). |
| Another pharmacy | Nothing | Its licence routes to its own object; a header naming another tenant is refused; the key is per tenant (HKDF info includes the licence id). |
| Test key holders (it is public by design, ADR-016) | Use staging sync with the one test licence | Production never trusts the test key (build check); staging Workers have their own objects, never production's; test tenants are split by sync key id. |
| Flood / cost attack | Burn the free allowance | Licence signature or ticket HMAC checked before an object wakes; per-IP limit for licence-less calls; per-till and per-pharmacy rate limits; daily upload and storage quotas; no request held open; the optional WAF rule (CLOUDFLARE.md C6). |
| Logs | Leak data | Logs hold operation, status, time and size only: no licence, pharmacy, device, content (tested). |

## Consequences

- Owners can sync tills and branches through our cloud without trusting it with their data; losing
  every till and the sync key means the cloud copy is unreadable (the backup recovery key remains the
  way back, ADR-011).
- The transport is independent of the engine: ADR-025 decides when to push and pull and how to apply;
  it keys its sync state by `relayId` and branches on `conflict` and `reset`.
- The Worker gained a second Durable Object class, a new migration tag and a rate-limiting binding;
  `check-bundle.mjs` checks both objects are declared for production and staging, that production
  refuses the test licence and keeps `SYNC_ENABLED = "false"`, and that staging binds no production
  namespace or address.
- Free-plan headroom (once enabled) is roughly 15 to 30 pharmacies (CLOUDFLARE.md C5b); the Workers
  Paid plan lifts it.
- Compaction rewrites every row once (rows written against the free plan's daily allowance): run it
  after an erasure, not routinely.
- Desktop TEST builds must not point sync at staging unless the desktop CSP lists
  `reader-staging.dawatill.app` (it does not today).

### Pharmacy start-over

`POST /v1/sync/reset` takes a version 1 signed reset envelope. It binds a random
request ID, creation time, the licence, the initiating device, both sync key IDs and the full
set of removal notices. Each notice uses `pharmacy_started_over` and follows
the standard signature, removal authority, time and relay head checks. The
caller needs a writable licence and the current sync key. The last device stays.
A new request must cover every other current device or show that it has already
been removed. The older-device protection still applies.

The relay records the notices, wipes the data and reserves the new key ID in
one Durable Object transaction. It records the result against the ID and the
signing key in that transaction. An exact retry returns the recorded epoch
before it examines the new key or touches the new data. A different envelope
under the same ID is refused. The first application expires after one hour, and each removal notice still uses the existing five-minute time check. Receipts stay for 30 days. The earlier key is forgotten. A new generation
of erased-op records lets the owner begin again at sequence 1, while ordinary
wipes and compaction continue to respect erasures in their current generation. The relay alarm removes the previous generation’s rows.

A removal for start-over carries no history entitlement on the new ledger.
A reset boundary signed by a device that may remove the other listed devices travels with pairing links. Clients reject dates more than five minutes ahead of their clock. The boundary excludes licence bounds
for history removed before the reset, on both cloud and LAN. Seat release uses
the usual vendor queue, with no old history bound for a start-over removal.
The individual removal and wipe endpoints keep their ordinary behaviour.
