# ADR-026: Cloud sync transport (end-to-end encrypted, one Durable Object per pharmacy)

- **Status:** Proposed (SY2; the sync engine and its merge rules are ADR-025, owned by SY1).
  **Off in production** (`SYNC_ENABLED = "false"`) until the preconditions in "Before production"
  are met; on in staging for testing.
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
  own batch holding a seq), `POST pairing` (registers a pairing token; a write, so a read-only
  licence cannot). Without a licence: `GET ws?ticket=…`, `POST licence`, `POST revision` (below).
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
- **Rotation (a precondition for production, below):** on removing a device, the owner re-pairs the
  remaining tills with a new sync key. The relay must then accept the new `kid` and start a new epoch:
  an authenticated, device-signed "rekey" from a till that holds the new key, which wipes the old
  batches and blobs (they are under the old key) and is followed by a fresh snapshot plus tail. Not
  built in SY2.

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
**pairing token** (`createPairingToken()`: 24 random bytes, only its SHA-256 is stored, valid 24 hours,
at most five live) and puts it in the pairing QR next to the sync key. The phone sends
`{ licenceId, deviceId, kid, token, nonce }` with a device proof (purpose `dawa-sync-licence-v1`) over
the exact body. The answer is that licence text only if the token is live, the licence verifies with
the vendor key and lists `deviceId` with the public key that signed, and the proof is new. Every other
case is the same 404. The licence is not secret; this keeps the endpoint useless to anyone without the
QR, and to them it says nothing about which devices exist. Client: `fetchLicenceForDevice(...)`.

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
  everything before it. Only when the re-send stops below `high` does it ask `GET held?seq=` for its
  own batch holding its last op (one reverse lookup in the device's range index) and compare that.
  Same chain: it continues from `high + 1` and delivers the rest. Different chain:
  `conflict: 'fork'`, even when the relay's mark is above what was sent.
- **Nothing of an op is stored outside the ledger.** The `SyncTransport.push` path keeps unsent ops in
  memory only (offline: retried with exponential backoff and jitter, to 30 s per step, then in the
  background); after a restart the app pushes again from the ledger, and `readOwnOps` lets the
  transport refill a gap the server reports. The `SyncStateStore` holds only the server's high mark for
  this device and the pull cursor (both keyed by `relayId`); the cursor is saved only by
  `commitCursor`, after the engine applied the page, so a crash pulls the page again. The engine path
  stores neither.
- A batch that does not open or verify stops the pull with `SyncBatchError` naming its cursor; the
  cursor is not advanced past it. The engine decides what to tell the owner.

### Limits and quotas (free plan)

1 MB per batch, 500 ops per batch, 32 MB per snapshot, 16 snapshots, per pharmacy 256 MB stored and 64
MB uploaded a day, 60 requests a minute per till and 240 per pharmacy, 10 unauthenticated calls a
minute per pharmacy and 20 per IP (staging: 64 MB and 32 MB). Request counters are kept in the
object's memory (they reset if the object is evicted; the daily upload count and the storage total
are stored). Bodies are read as a stream and abandoned past the limit; a declared length over the
limit is refused before reading.

## Before production (preconditions for `SYNC_ENABLED = "true"`)

Chosen for this PR: **listed as preconditions**, not implemented. Production stays off until each
exists, with tests:

1. **Purge of erased personal data from the relay.** A device-signed compaction that replaces the
   batches up to a cursor with a fresh sealed snapshot plus the tail after it, and deletes every batch
   holding an op that a `patient.erased` op scrubbed (ADR-024). Until then erased data would stay on
   the server as ciphertext indefinitely.
2. **Tenant wipe** when a licence ends or the owner asks (all batches, blobs, marks), and the storage
   it frees counted back (today `usedBytes` only grows and a full quota stops pushes for good).
3. **Key rotation** on device removal (re-pair with a new sync key; device-signed rekey that starts a
   new epoch and wipes data under the old key), so a removed or lost till's copy of the key protects
   nothing new.
4. **Cross-till head comparison** (detecting a relay that withholds batches from one till), in the
   engine (ADR-025).

## Threat model

Assets: the pharmacy's ledger (sales, stock, prices, customers and patients where recorded, user
records), its snapshots, and the integrity of what each till applies.

| Adversary / event | What they can do | Why it is contained |
|---|---|---|
| Someone who reads the Durable Object storage or the Worker (a Cloudflare insider, a leaked account token, us) | See per pharmacy: device ids, seq ranges, the chain-end hashes of each batch, sizes, arrival times, key id, number of tills, blob names and versions. Cloudflare request logs may record a WebSocket ticket (it names the tenant) | **Cannot read any op or snapshot** (AES-256-GCM, key only on tills). Metadata is the accepted leak (PLAN §3.4 "the server sees only metadata"). |
| The same, actively | Drop, delay, reorder or replay stored batches; serve one till an old view or an older snapshot; refuse service | **Cannot forge or alter a batch or blob** (AEAD over header and body, plus the producing till's signature). Reordering within a device is caught by `seq`/`prevHash`; a replayed batch is an idempotent duplicate at ingest; a blob carries its signed version. Withholding (a "fork" view) is detectable only by comparing heads between tills (precondition 4). |
| A till restored from an old backup, or two installs claiming one device id | Write a second chain for the same device | Refused as `409 fork` (seq and hash must continue), and an overlap is checked against the relay's copy before carrying on (`conflict: 'fork'`); the till can first pull its own later ops (`own=`). |
| A relay re-created, or a till moved between servers, pharmacies or keys | A stale cursor would skip batches | Epoch in every cursor and `409 cursor_ahead`; client state keyed by `relayId`; the reader starts over. |
| Network attacker | See TLS traffic sizes and timing | TLS to Cloudflare; content is end-to-end encrypted regardless. |
| Someone holding a copy of the licence file (it is not secret: it is in exports' watermark metadata) | Nothing with a licence; may call the licence-less endpoints | Every licensed request needs a fresh proof by a till's private key. Licence-less calls: per-IP limit at the Worker, a separate per-pharmacy bucket, an HMAC ticket checked before routing, a pairing token for `licence`. |
| Replay of a captured request | Nothing | Proof is single-use (nonce kept in the pharmacy's object), valid two minutes, bound to method, path, query and body; tickets are single-use. |
| A stolen or removed till | Until the vendor re-issues the licence without it: read and write like any till | The vendor (or anyone) posts the new revision to `POST revision`: the old revision is refused at once and sockets close. **It keeps the sync key** until rotation (precondition 3). Its old batches stay verifiable. |
| A legitimate till turned hostile (malware on a pharmacy PC) | Write wrong ops under its own name; overwrite its own blobs | Cannot write as another till or overwrite another till's blob (signature, owner binding). Its ops are attributed to it and hash-chained; this is the same trust as a LAN till. |
| A mis-paired till (wrong key) | Fill the stream with unreadable batches | Refused by key id; told to pair again. |
| Erasure of a patient's data (`patient.erased`, ADR-024) | The ledger scrubs earlier payloads in place, keeping their hashes; the server still holds the original batches | **Erased personal data would stay on the server as ciphertext** until compaction (precondition 1), which is why production is off. Only holders of the sync key can read it. Receivers verify scrubbed ops through the erase op (core ingest), which needs batches to stay seq-contiguous, as they are. |
| Someone probing `POST licence` | Nothing | Needs a live pairing token from the QR and the private key of a device the newest revision lists; a uniform 404 otherwise; per-IP and per-pharmacy limits that never touch the tills' budget. |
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
- Desktop TEST builds must not point sync at staging unless the desktop CSP lists
  `reader-staging.dawatill.app` (it does not today).
