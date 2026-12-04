# ADR-026: Cloud sync transport (end-to-end encrypted, one Durable Object per pharmacy)

- **Status:** Proposed (SY2; the sync engine and its merge rules are ADR-025, owned by SY1)
- **Date:** 2026-12-04
- **Milestone:** SY2
- **PLAN references:** §3.3 (Cloudflare Durable Objects per tenant), §3.4 (op record, hash chain,
  `SyncTransport`, the `cloud` transport, zero-knowledge mode, encryption), §13 (security and
  privacy), §14 (licence, devices, anti-resale); ADR-011 (backup crypto), ADR-016 (Cloudflare and the
  test licence), ADR-022 (the Worker, the device proof), ADR-023 (phone link, the first Durable Object)

## Context

PLAN §3.4 lists a `cloud` transport: owner remote view, several tills, several branches, off-site
copy. The ledger already gives every op a per-device `seq` and hash chain, and
`CommandBus.ingestRemoteOps` already verifies and applies ops from other devices idempotently
(ADR-025 builds the engine around it). This ADR is only the **transport**: how ops and snapshots
travel through our Cloudflare Worker without the Worker (or anyone who gets into it) being able to
read a pharmacy's sales, patients or prices.

Constraints: free Cloudflare plan first (5 GB of Durable Object storage per account, 100,000 rows
written a day, KV 1,000 writes a day); the same Worker as cloud reading and the phone link
(`apps/cloud-reader`); a till must keep working offline and catch up later; no third-party runtime
service.

## Decision

### Shape

- **One SQLite-backed Durable Object per pharmacy** (`TenantSync`, binding `SYNC`, named
  `tenant:<licenceId>`, migration tag `v2-tenant-sync`). Pharmacies are isolated by construction: a
  request only ever reaches the object of the licence it carries.
- Endpoints under `/v1/sync/`: `POST push` (one sealed batch), `GET pull?after=<cursor>` (paged),
  `GET heads`, `PUT|GET blob/<key>` (sealed snapshots for a new till; photos later),
  `POST ticket` + `GET ws?t=<licenceId>&ticket=…` (WebSocket "something new" notice) and
  `GET wait?after=<cursor>` (25-second long-poll fallback), and `POST licence` (below).
- Client: `CloudSyncTransport` in `@dawa/sync` (`createCloudTransport`, then
  `init({ syncKey, licenceJson, licence, deviceId, signer })`, `push`, `pull`, `commitCursor`,
  `subscribe`, `putBlob`, `getBlob`, `heads`). It implements `SyncTransport`.
- The sync engine (ADR-025) drives it through `asOpRelay(transport)` (`CloudOpRelay`): `push(deviceId,
  ops)` sends once and returns `{ acceptedSeq }`, the highest seq of this device the server holds;
  `pull(cursor, limit, { includeOwnAfterSeq? })` returns one page `{ ops, cursor, more }`. The adapter
  keeps no state: the engine stores the cursor and its pushed seq in the ledger, in the same
  transaction as the ingest.

### What travels: the envelope

Every upload is `"DWS1" | u16 header length | header JSON | AES-256-GCM ciphertext+tag`.

```
header = { v:1, kind:"ops", t:<licenceId>, d:<deviceId>, f:<fromSeq>, to:<toSeq>, n:<count>,
           p:<prevHash of op f>, h:<hash of op to>,
           dir:"up", kid:<16 hex>, iv:<12 random bytes, base64url> }
         { v:1, kind:"blob", t, d, key:<name>, dir:"up", kid, iv }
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

### Keys

- **Sync key:** 32 random bytes made on the first till. It is never sent to the server. Handing it to
  another till is pairing (SY3: a QR code shown on a till that already has it); it can also be wrapped
  into the backup header like the backup data key (ADR-011), so a restore keeps syncing.
- `encKey = HKDF-SHA256(syncKey, salt "dawa-sync-v1", info "enc|<licenceId>")` (AES-256-GCM).
- `kid = HKDF-SHA256(syncKey, salt "dawa-sync-v1", info "kid|<licenceId>")`, first 8 bytes in hex. It
  is in every header. The server remembers the first `kid` it saw for a pharmacy and refuses others
  (`409 wrong_key`), so a mis-paired till is told plainly and cannot fill the pharmacy's stream with
  batches nobody can read; a till that pulls with the wrong key gets "pair again", not "damaged".
  Rotating the key is a later, explicit step (not in SY2).

### Who may call: authentication

Each request carries the licence file (`x-dawa-licence`, base64url) and a **fresh, single-use device
proof** (`x-dawa-device`, purpose `dawa-sync-v1`) bound to
`sha256("dawa-sync-req-v1\n" METHOD \n path?query \n sha256(body))`.

1. The Worker verifies the licence signature (pure, no storage) and routes to that licence's object.
   A made-up licence never wakes an object.
2. The **object** runs the shared `authenticate()` (ADR-022/023): vendor key (the public test key only
   on a staging Worker, and only as the one test licence), not lapsed, device listed, proof signature,
   two-minute clock window, **nonce never seen before**, and the licence **revision not older than the
   newest seen**. The nonce and the revision mark live in the object's own storage: strongly
   consistent per pharmacy (KV is eventually consistent and allows only 1,000 writes a day on the free
   plan). The revision mark is also read from and raised in the shared KV mark now and then, so
   reading, the phone link and sync agree on the newest revision.
3. Feature `cloud-sync` (the staging test licence does not need it). A read-only (lapsed) subscription
   may still pull and fetch snapshots: data is never held hostage (PLAN §14.3). Pushing needs a
   writable licence.
4. Only then is the body read, never past the limit, and it must hash to what the proof was bound to.
5. A push must come from the device it says it is from (`header.d` = the device that signed the
   request), for this pharmacy (`header.t` = licence id).

A WebSocket cannot carry headers from a browser, so it signs in with a ticket: 24 random bytes from an
authenticated `POST ticket`, stored hashed, single-use, valid 60 seconds. When the object sees a newer
licence revision it closes every socket (a till may have been removed); tills reconnect with fresh,
fully checked tickets.

### A device the vendor just added (`POST licence`)

A phone joining (SY3) is added by the vendor in a new licence revision, which the owner installs on a
PC; the phone itself has no licence file listing it, so it cannot authenticate. The object keeps the
newest licence revision any authenticated request used (raised, never lowered). The phone sends
`{ licenceId, deviceId, nonce, at }` with a device proof (purpose `dawa-sync-licence-v1`) over the
exact body. The answer is that licence text only if it verifies with the vendor key and lists
`deviceId` with the public key that signed; the proof is single-use. Every other case is the same 404,
so the endpoint does not reveal which pharmacies or devices exist. The licence is not secret; this
only keeps it to devices the vendor actually added. The phone verifies it as usual before installing
it, then syncs normally. Client: `fetchLicenceForDevice(...)`.

### Notifications

`subscribe(onNew, { after })` announces cursors past the caller's own position (`after`, the
engine's cursor; the relay adapter's `subscribe` uses the cursor its last `pull` returned). The
WebSocket carries a cursor number only. Long-polling asks `wait?after=<that position>`; when the
answer comes back at once with nothing new (a proxy that cuts held requests, an older server) it waits
1 s, 2 s, 4 s ... up to 30 s before asking again, so it can never spin.

### Ordering, cursors and offline

- Each accepted batch gets the next **cursor**, a per-pharmacy integer that only goes up.
  `pull(after)` returns batches with a higher cursor, oldest first, at most 64 batches or 4 MB per
  page, and skips the caller's own batches (the cursor still moves past them).
- `pull` takes `limit` (ops per page, in whole batches) and `own=<seq>`: the caller's own batches
  holding ops after that seq are then included. A till restored from an older backup, or reinstalled,
  gets its own later ops back before it writes, instead of forking its own chain.
- **The chain continues by seq and hash** (the relay rule of ADR-025). Per device the server accepts a
  batch only if `fromSeq = highest held + 1` **and** `p` equals the held last hash (the genesis hash,
  64 zeros, for a device's first batch). Re-sending a held
  range is a harmless duplicate only if `h` matches too (a lost reply, re-sealed with a new nonce, so
  bytes cannot be compared). Otherwise: a gap is `409 seq_gap`, a partial overlap `409 seq_overlap`, a
  different chain `409 fork`, each with the server's high mark. The relay adapter returns that mark as
  `acceptedSeq` and the engine decides (below what it sent and not a gap it can fill: a fork to report).
- **Nothing of an op is stored outside the ledger.** The `SyncTransport.push` path keeps unsent ops in
  memory only (offline: retried with exponential backoff and jitter, to 30 s per step, then in the
  background); after a restart the app pushes again from the ledger, and `readOwnOps` lets the
  transport refill a gap the server reports. The `SyncStateStore` holds only the server's high mark for
  this device and the pull cursor, which is saved only by `commitCursor`, after the engine applied the
  page, so a crash pulls the page again (ingest is idempotent). The engine path stores neither.
- A batch that does not open or verify stops the pull with `SyncBatchError` naming its cursor; the
  cursor is not advanced past it. The engine decides what to tell the owner.

### Limits and quotas (free plan)

1 MB per batch, 500 ops per batch, 32 MB per snapshot, 16 snapshots, per pharmacy 256 MB stored and 64
MB uploaded a day, 60 requests a minute per till and 240 per pharmacy (staging: 64 MB and 32 MB).
Request counters are kept in the object's memory (they reset if the object is evicted; the daily
upload count and the storage total are stored). Bodies are read as a stream and abandoned past the
limit; a declared length over the limit is refused before reading.

## Threat model

Assets: the pharmacy's ledger (sales, stock, prices, customers and patients where recorded, user
records), its snapshots, and the integrity of what each till applies.

| Adversary / event | What they can do | Why it is contained |
|---|---|---|
| Someone who reads the Durable Object storage or the Worker (a Cloudflare insider, a leaked account token, us) | See per pharmacy: device ids, seq ranges, the chain-end hashes of each batch, sizes, arrival times, key id, number of tills | **Cannot read any op or snapshot** (AES-256-GCM, key only on tills). Metadata is the accepted leak (PLAN §3.4 "the server sees only metadata"). |
| The same, actively | Drop, delay, reorder or replay stored batches; serve one till an old view; refuse service | **Cannot forge or alter a batch** (AEAD over header and body, plus the producing till's signature). Reordering within a device is caught by `seq`/`prevHash`; a replayed batch is an idempotent duplicate at ingest. Withholding (a "fork" view) is detectable only by comparing heads between tills or with Drive backups; out of scope for SY2 and noted for ADR-025. |
| A till restored from an old backup, or two installs claiming one device id | Write a second chain for the same device | Refused as `409 fork` (seq and hash must continue); the till can first pull its own later ops (`own=`). |
| Network attacker | See TLS traffic sizes and timing | TLS to Cloudflare; content is end-to-end encrypted regardless. |
| Someone holding a copy of the licence file (it is not secret) | Nothing | Every request needs a fresh proof by a till's private key. |
| Replay of a captured request | Nothing | Proof is single-use (nonce kept in the pharmacy's object), valid two minutes, bound to method, path, query and body. |
| A stolen or removed till | Until the vendor re-issues the licence without it: read and write like any till | After re-issue, from the first request with the new revision the old one is refused everywhere (revision mark) and sockets are closed. **It keeps the sync key**: rotating the key on removal is a later step (key rotation). Its old batches stay verifiable. |
| A legitimate till turned hostile (malware on a pharmacy PC) | Write wrong ops under its own name | Cannot write as another till (signature). Its ops are attributed to it and hash-chained; this is the same trust as a LAN till. |
| A mis-paired till (wrong key) | Fill the stream with unreadable batches | Refused by key id; told to pair again. |
| Erasure of a patient's data (`patient.erased`, ADR-024) | The ledger scrubs earlier payloads in place, keeping their hashes; the server still holds the original batches | **Erased personal data stays on the server as ciphertext** until a later compaction or re-upload replaces those batches. Only holders of the sync key can read it. Receivers verify scrubbed ops through the erase op (core ingest), which needs batches to stay seq-contiguous, as they are. Compaction is a later step (below). |
| Someone probing `POST licence` | Nothing | Needs the private key of a device the newest revision lists; a uniform 404 otherwise; rate-limited. |
| Another pharmacy | Nothing | Its licence routes to its own object; a header naming another tenant is refused; the key is per tenant (HKDF info includes the licence id). |
| Test key holders (it is public by design, ADR-016) | Use staging sync with the one test licence | Production never trusts the test key (build check); staging Workers have their own objects, never production's. |
| Flood / cost attack | Burn the free allowance | Licence signature checked before an object wakes; per-till and per-pharmacy rate limits; daily upload and storage quotas; the optional WAF rule (CLOUDFLARE.md C6). |
| Logs | Leak data | Logs hold operation, status, time and size only: no licence, pharmacy, device, content (tested). |

Not in scope here: key rotation and re-encryption, cross-till head comparison (detecting a server
that withholds batches from one till),
compaction of old batches behind a snapshot, and photo blobs (the blob endpoint is ready for them).

## Consequences

- Owners can sync tills and branches through our cloud without trusting it with their data; losing
  every till and the sync key means the cloud copy is unreadable (the backup recovery key remains the
  way back, ADR-011).
- The transport is independent of the engine: ADR-025 decides when to push and pull and how to apply.
- The Worker gained a second Durable Object class and a new migration tag; `check-bundle.mjs` checks
  both are declared for production and staging, that production refuses the test licence, and that
  staging binds no production namespace or address.
- Free-plan headroom is roughly 15 to 30 pharmacies (CLOUDFLARE.md C5b); the Workers Paid plan lifts it.
