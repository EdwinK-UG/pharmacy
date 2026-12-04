# ADR-025: Cloud sync (one pharmacy on the PC and the owner's phone)

- **Status:** Accepted (SY1: the sync engine). The SY3, SY4 and LAN sections are the plan they implement.
- **Date:** 2026-12-04
- **Milestone:** SY1 (engine), SY2 (cloud relay), SY3 (adding a device), SY4 (hardening)
- **PLAN references:** §3.1 (principles 1, 4), §3.3 (Cloudflare Durable Objects), §3.4 (op record,
  merge rules, transports, encryption), §4.1 (performance), §13 (security), §14.3–§14.4 (seats,
  device activation); ADR-002, ADR-011 (backup, redaction), ADR-013 (migrations), ADR-016 and
  ADR-022 (Worker, device proof, staging), ADR-023 (phone link relay), ADR-024 (patients: erasure), ADR-026 (cloud transport)

## Context

The owner wants the same pharmacy, on the same licence, as the full app on their phone (Android
Chrome or iPhone Safari PWA) and on the PC (Chrome PWA or the Windows app). Stock, sales, receiving,
products and users must stay in step through our Cloudflare cloud. Every device keeps working
offline and catches up when it is online again. Stock and money must be exactly right.

The ledger already had most of what sync needs (PLAN §3.4): ULID + HLC + a per-device hash chain on
every op, projections updated in the op's transaction, a rebuild that replays all ops in
`(hlc, id)` order, per-field last-writer-wins registers (`entity_field_hlc`), per-device document
number series, and `CommandBus.ingestRemoteOps` (verifies each device's chain from its stored head,
skips ops it already has). Backup restore (ADR-011) used it to apply Drive op segments.

What was missing, found by a randomised multi-device test written for this milestone:

1. **Projections depended on arrival order.** `ingestRemoteOps` applied ops in the order they
   arrived. Several projections are not commutative, so two devices that received the same ops in
   different orders ended up different, and different from a rebuild. Seen in the test: no-stock
   sales (Q06) settled against a different delivery; a void applied before the sale it voids
   (delivery across two device chains is not causal) and then overwritten by the late sale;
   `customers.created_at` taken from whichever op arrived first.
2. **Two UNIQUE constraints could stop sync forever.** `product_barcodes.code` and
   `locations(branch_id, code)`: two devices giving one barcode (or shelf code) to two products (or
   shelves) while offline made the second insert throw, in the ingest AND in a rebuild.
3. **A rebuild is too slow to run on every out-of-order arrival.** Measured in Node on a ledger of
   one year at 100 sales a day (2,000 products, 45,452 ops): **17.3 s**. In the browser on the 4 GB
   pilot PC, and on a phone, expect several times that, with the database write-locked.
4. **Document numbers** use the last 4 characters of the device id (`RCP-AB12-000001`). Two devices
   whose ids end alike would print the same receipt numbers.
5. **Nothing stopped one device from closing another device's shift** (the UI never does it).

## Decision

### 1. The canonical order, and when an op may be applied out of it (core, SY1)

Projections are defined as "every op applied in `(hlc, id)` order", which is what
`rebuildProjections` does. `ingestRemoteOps` now:

1. verifies the chains as before (seq continuity and SHA-256 per device, from the stored heads);
2. sorts the new ops by `(hlc, id)`;
3. finds the **late** ones: those sorting before the newest op already in this ledger;
4. applies them in place only if each late op **commutes** with every op already applied after it;
   otherwise it inserts the ops and **replays** all projections, in the same transaction
   (`replayProjections`, shared with `rebuildProjections`). The rows of a restore that is still
   being finished (`ledger_restores` / `redacted_ops` with no `ledger.restored` op yet) are kept
   across that replay, because no op produces them yet.

Ops that arrive in order (the normal case when devices are online) are applied incrementally, as a
local op is. By induction every device's projections equal a rebuild of its ops.

**Commutation is decided from footprints** (`sync-order.ts`, `opFootprint`): the projection state
each op touches, as keys with a mode:

| Mode | Meaning | Commutes with |
|---|---|---|
| `create` | inserts the row if missing, then last-writer-wins fields | `create`, `add` |
| `need` | updates a row another op creates (nothing happens if it is not there yet) | `need`, `add` |
| `add` | a commutative contribution: a movement into a sum, a write to an LWW register | `create`, `need`, `add` |
| `rw` | reads state and writes from what it read (first wins, settle what is open) | nothing |

Footprints over-approximate. An op type that is not listed is `global` and never commutes, so a late
one always replays. The listed ones, and why:

| Op | Footprint |
|---|---|
| `product/generic/supplier/customer.upserted` | `create` own row (+ `add lifecycle:P` when `product.upserted` sets `active`) |
| `location.upserted` | `create` own row; `rw loccode:C` when it sets a code (codes are unique) |
| `product.discontinued` / `reactivated` | `need product:P`, `add lifecycle:P` |
| `product.removed` | `need product:P`, `rw lifecycle:P` (removed is sticky), `rw barcodes:P` (frees them) |
| `product_unit.upserted` | `add unit:P:L` (+ `add barcodes:P` with a barcode) |
| `product_barcode.upserted` | `add barcodes:P`, `rw code:C` |
| `setting.changed` | `add setting:K` |
| `batch.status_changed` | `need batch:B`, `add status:B` |
| `stock.moved` | `add inflow:B` when positive, nothing when negative |
| `batch.received` | `create batch:B`, `add status:B`, `add inflow:B`, `rw unalloc:P` (settles no-stock sales) |
| `grn.posted` | per line: `create batch:B`, `add status:B`, `rw inflow:B` (cost merge averages over inflow), `rw unalloc:P`; `rw unit:P:L` with a price suggestion |
| `sale.completed` | `create sale:S`; `add unalloc:P` per no-stock line (a line from a batch touches nothing order-sensitive) |
| `sale.voided` / `sale.refunded` | `need sale:S`, `rw reversal:S` (first reversal wins), `add inflow:B` per batch line, `rw unalloc:P` per no-stock line |
| `shift.opened` / `shift.closed` | `create` / `need shift:H` |
| everything else (wholesale, users, alerts, outbox, licence, backup, counts, ...) | `global` |

So the common case, a phone sale from a named batch that reaches the PC after the PC posted a
delivery of something else, is applied in place. A replay happens only for real conflicts: a
no-stock sale and a delivery of the same product written concurrently, two reversals of one sale,
a refund into a batch that a concurrent delivery adds to, and late ops of `global` types.

**How it is tested.**
- `sync-convergence.test.ts`: 2 and 3 simulated devices (real ledgers, real commands and guards),
  random actions (sales with and without a batch, voids and refunds of any device's sales,
  deliveries, product edits, prices, barcodes, stock moves, batch status, customers, settings,
  discontinue / reactivate / remove, shifts), random offline periods and random delivery
  interleavings that keep each device's chain in order. Two profiles: `mixed` and `counter` (only
  ops that commute, to exercise the in-place path). 80 scenarios; every device must equal every
  other AND a rebuild. A final test asserts all three paths ran (in order, late in place, replay).
- `sync-conflicts.test.ts`: one test per known conflict (no-stock sale vs two deliveries, void vs
  refund either way round, two refunds, a void delivered before its sale, a shift closed / product
  removed delivered before what creates them, a product discontinued before it reaches a third
  device, a refund vs a delivery adding to the same batch, barcode and shelf code clashes, oversell).
- **Negative controls**, run by hand when the footprints were written: weakening any one of
  `batch.received rw unalloc`, `sale.* rw reversal`, `sale.* need sale`, the no-stock sale line's
  `add unalloc`, `product.removed rw lifecycle/barcodes`, `need product` on discontinue/reactivate,
  `grn.posted rw inflow`, `rw code` or `rw loccode` makes at least one test fail. (`need batch` on a
  batch status change is kept although no delivery shape found breaks it: a status change always
  follows its batch's receipt on the changing device's chain.)

### 2. Other conflict rules (PLAN §3.4)

- **Stock** is a sum of movements: concurrent sales commute. **Oversell across devices is
  allowed** and shows as negative stock on every device (the existing variance and stock reports
  show it); nothing is refused after the fact, because the goods have physically left.
- **Entity attributes**: per-field last-writer-wins by HLC (unchanged). `customers.created_at` now
  keeps the earliest value, so it no longer depends on arrival order.
- **Reversals**: the earliest void or refund of a sale (in ledger order) wins everywhere; the other
  op stays in the ledger (and in the audit) but changes nothing. Two devices reversing the same sale
  at once is a real-world mistake the audit shows.
- **Unique codes**: the earliest claim in ledger order keeps a barcode or shelf code; the later
  op stays in the ledger and is not applied. No ingest or rebuild can throw on it any more.
- **Shifts**: a shift is closed only by its own till (`guardShiftClosed`, new). All ops on a shift
  then sit on one device's chain, which always arrives in order.
- **Erasure on request** (ADR-024, patients): `patient.erased` scrubs the payloads of earlier
  `patient.upserted` ops in place, keeping their stored hashes, and lists them with the digest of
  the placeholder; only a chained erase op vouches for a scrubbed op. Under sync:
  - a device pushes ops as stored, so a scrubbed op can reach another device. The receiving ingest
    verifies it by chain link and digest when a `patient.erased` op in the same delivery or already
    in its ledger vouches for it, as the integrity check does (built when the patients change and
    this one are both merged, whichever lands second);
  - an erase arriving from another device re-applies the scrub on the receiving device (it is
    `global`, so a late one replays), so every copy converges to the scrubbed state;
  - the cloud relay still holds the original ops in ciphertext; only the pharmacy's devices hold the
    key. Removing those copies from the relay (re-uploading the scrubbed range) is a follow-up
    (ADR-026).
- **Document numbers**: still `<TYPE>-<4 chars of the device id>-<seq>`. When the ledger shows
  another device whose id ends in the same 4 characters, the device switches to its last 8
  (`documentPrefix`). The odds of two of a pharmacy's devices sharing 4 base-36 characters are
  about 1 in 1.7 million; numbers printed before the two devices first synced can still repeat, and
  the sale ids (not the numbers) are what everything links to.

### 3. The sync engine (packages/sync, SY1)

`SyncEngine` moves ops between the ledger and an **`OpRelay`**: a store-and-forward service every
device pushes its own chain to and pulls everyone's ops from, in the order the relay accepted them.
That order keeps causality (a device pushes an op only after pulling what it depends on), so in
normal operation late ops are rare. The engine does not rely on it: the ingest above is correct for
any delivery order.

One round is **pull, then push**:
- **Pull** pages from the stored cursor. Before the ingest it admits the longest prefix of the page
  (in relay order) that is safe: a known op type and envelope version (`OP_SCHEMA_VERSION`; a newer
  one blocks with "update this device"), the same pharmacy (`tenantId` of this ledger's ops; all
  devices of a pharmacy share it), and no gap in any device's seq. The cursor moves in the SAME
  transaction as the ops and only past a whole page, so nothing is ever skipped: a block stops the
  round and the next round starts again from the same place.
- **Push** this device's own ops after the acknowledged position, in batches. The relay acks the
  highest seq it holds for the device; it accepts an op only if it continues the chain it holds
  (seq and `prevHash`).
- Pull comes first so that a device whose ledger is behind its own chain on the relay (restored from
  an older backup, or reinstalled) gets its own later ops back before it can write a conflicting op
  with the same seq. If it already did, the relay refuses it and the round reports **fork**.

Blocks are reported, never skipped: `update_app`, `wrong_pharmacy`, `chain` (tamper check failed),
`fork`, `gap`, `invalid`, `restore_unfinished`, and `restored_ledger` (this device's own ops include
credential ops with the placeholder payload from a backup, ADR-011 §4, which no other device could
verify; such a device is set up again from the cloud instead, SY3/SY4). Network errors are thrown
(offline is not a block). Concurrent `syncOnce()` calls share the round in progress.

Position per device and transport is in the new **`sync_state`** table (migration 9: `device_id`,
`transport`, `pull_cursor`, `pushed_seq`, `synced_at`). It is device-local, not a projection (a
rebuild leaves it), and keyed by device because a backup copies every table: a ledger restored onto
another device starts its own position. Own ops seen in a pull count as pushed, so a re-bootstrapped
device does not resend its chain.

Pushing sends each op's stored payload bytes as hashed, never a re-validated copy (a schema default
would change the bytes and break the chain for everyone else).

`MemoryRelay` implements the relay rules in memory; the engine tests and later the cloud relay's
conformance tests use it.

### 4. Cloud relay (SY2)

Designed and built in SY2; the transport, encryption and threat model are in
[ADR-026](026-cloud-sync-transport.md). What this ADR requires of it:

- It implements `OpRelay` through `asOpRelay(transport)`: pull pages after an opaque cursor in
  acceptance order, push a device's own chain once (no second queue), ack the highest seq held for
  the device (also on a gap, an overlap or a fork, so the engine decides).
- It continues a device's chain only by seq **and** `prevHash` (the hashes travel in the clear
  header; they reveal nothing about content), so a second history for one device is refused at the
  relay (fork), not discovered later by every receiver.
- A device can get its own ops back (`includeOwnAfterSeq`): a reinstalled or restored device must
  catch up with its own chain before writing. Other pulls leave own ops out.
- The first op of a device chain must link to the genesis hash.
- The ledger is the push queue: no second copy of ops outside the ledger.
- Zero knowledge: ops are encrypted on the device with the pharmacy's sync key (AES-256-GCM, AAD
  binding licence, device, seq range and key id); the server never sees the key or payloads.
- Licence feature `cloud-sync` (hyphenated like the shipped `cloud-reading`; PLAN §14.4's
  `cloud_sync` was an example). Pull works on a lapsed licence (data is never held hostage), push
  needs a writable licence.

### 5. No-internet sync on the pharmacy's own network (LAN, planned after SY4)

Many pharmacies use a MiFi or a phone hotspot that often has no data bundle. The devices are then on
one Wi-Fi network with no internet. The engine is already transport-agnostic: a LAN relay is one more
`OpRelay` (same rules as `MemoryRelay`), so nothing above it changes. Design notes, not built yet:

- **The Windows app is the hub** (PLAN §3.4 `lan-hub`): it runs the relay in the Tauri shell (Rust,
  axum), holding the same encrypted batches as the cloud, and forwards them to the cloud when there
  is internet. Each device keeps one cursor per relay (`sync_state` is keyed by transport).
- **The phone PWA is served over https** (`app.dawatill.app`) and is a secure context. Browsers
  block a secure page from calling `http://192.168.x.x` (mixed content; Chrome's Private Network
  Access rules add a preflight on top). Camera, service worker and OPFS need a secure context too,
  so serving the app itself over plain http from the hub is not an option either.
- **Options, to be validated:**
  1. **WebRTC data channel** between the phone and the hub (or another phone), with the
     offer/answer exchanged by **QR code** (the hub shows a QR, the phone scans it and shows its
     answer as a QR the hub's webcam reads, or a short code typed in). WebRTC works from a secure
     page to a LAN peer with no server and no certificate. ICE host candidates on a hotspot with
     no internet need no STUN. [VALIDATE] Android Chrome and iOS Safari now hide host IPs behind
     mDNS `.local` names: do they resolve on a phone hotspot with no internet? Does iOS allow mDNS
     on a personal hotspot?
  2. **A hub with a real TLS certificate** for a name like `hub-<id>.lan.dawatill.app` that
     resolves to the hub's LAN address. This needs DNS, which a hotspot with no data cannot
     resolve, and certificate renewal needs internet. [VALIDATE] whether a DNS entry cached on the
     phone is enough; probably not reliable. Rejected as the primary path.
  3. **Pairing issued by the hub**: once a phone has paired over QR, it keeps the hub's identity
     (a public key) and a pairing secret, so later sessions reconnect with WebRTC signalling over
     a channel that still works offline. [VALIDATE] which channel: the PWA cannot open raw sockets.
- **Phones with no hub PC**: two phones can sync directly over a WebRTC data channel opened by QR
  (each acts as the relay for the other: the one with the higher (deviceId) holds the log). The
  ops and merge rules are the same; the encrypted batches can be relayed to the cloud later by
  whichever device gets internet first. [VALIDATE] battery and background limits: a PWA only syncs
  while it is open.
- **Security**: the same sync key and device proofs as the cloud. A LAN peer is just another relay:
  it can delay or withhold ops, but cannot forge or alter them (hash chains, AAD, device proofs).

### 6. Adding a device (SY3b)

**On the PC** (any device that has the sync key; the permission is `settings.manage`, owner by
default): **Devices & sync** (also opened from the header's sync dot) lists the licence's devices
with the time of each one's newest change, this device's sync status, and **Add a phone or another
computer**. That shows a QR code for

```
https://app.dawatill.app/?join=<licenceId>&from=<deviceId>&name=<trading name>#k=<sync key>
```

The first time, it makes the pharmacy's **sync key** (32 random bytes, `sync/sync-key.ts`), kept in
this device's storage like the device key (never in the ledger, a backup or the cloud), and sync
starts at once. The key is only in the fragment, which browsers never send to a server.

**On the new device**, start-up moves the key into its storage and takes it out of the address bar
and history before anything else runs (`consumeJoinLink`). The device is "joining" until its first
full sync:
- it does **not** seed the base catalogue (that would add thousands of duplicate ops to the shared
  ledger);
- the activation screen says it is joining which pharmacy, and the request code names that licence.
  The vendor adds the device's key to the licence as today (a seat, ADR-010). **Get my licence**
  fetches the newest revision from the cloud (`POST /v1/sync/licence`, ADR-026: only if that revision
  lists this device's key, proven by a device proof), or the licence can be pasted. A licence of
  another pharmacy is refused while joining;
- after the licence (and the agreement), **Getting <pharmacy>'s data** shows the changes received
  until the first round finishes. Only then does the app start, so there is no first-run setup: the
  users, PINs, roles, products and stock all come from the other devices, and everyone signs in
  with their usual PIN. "Use this device on its own" cancels the join.

**Licence revisions.** Adding a device re-issues the licence; the cloud then refuses the older
revision. A device whose sync is refused for an older revision fetches the newest one (which lists
it too) and installs it itself, so the PC keeps syncing after a phone was added.

**Status.** A dot in the header (hidden when sync is not set up): "Synced 10 s ago", "Offline,
12 changes waiting", "Sync stopped: …" (an engine block or the cloud refusing the device, in plain
words). A round runs every 20 s while visible and online, when the browser comes back online or the
page is shown again, 1.5 s after a local change, and when the relay's socket says another device
sent something. Other devices' changes refresh the stock, the catalogue and the till's search
index.

**Keeping the data.** The PWA asks `navigator.storage.persist()`; Devices & sync warns when the
browser may clear the data, and on an iPhone in Safari (not added to the Home Screen) that Safari
deletes a website's data after 7 days without use.

**Refused device ids.** `dev-web-local` (the fallback id of a browser that keeps no data) never
syncs: two such devices would share one chain.

**Not yet:** bootstrapping from an encrypted snapshot instead of all ops (SY4 measures whether the
first download is too slow on a phone), and phone layouts for Sell, Receive and Stock (SY3a, another
PR).

### 7. Hardening (SY4, planned)

Two browser contexts in Playwright (a sale on each offline, then sync, identical stock), backup and
restore with sync (a restored device re-bootstraps; `restored_ledger` and `fork` paths), a licence
revision that removes a device cuts it off at the relay, performance budgets, documentation
(`docs/hosting/CLOUDFLARE.md`, `docs/pilot/RUNBOOK.md`, `docs/pilot/LICENSING.md` seat note).

## Deviations from PLAN.md

Implements PLAN §3.4 as written, with these refinements:
- The `SyncTransport.push/pull` interface stays for file and Drive transports; relays (cloud, later
  the LAN hub) implement the narrower `OpRelay` (push own chain, pull pages after a cursor), which
  the engine needs for exact cursors and acknowledgements.
- Cloud zero-knowledge is the only mode (PLAN called it optional); there is no reason for the
  server to read pharmacy data.
- The LAN hub transport is planned on WebRTC rather than the plain HTTP/WebSocket hub PLAN §3.4
  describes, because a PWA served over https cannot call an http LAN address (§5).
- PLAN's conflict table is unchanged; this ADR adds the canonical-order rule, footprints, and the
  first-claim rules for unique codes and reversals.

## Alternatives Considered

- **Always rebuild after a sync.** Simple and correct, but 17 s in Node for one year of a busy
  pharmacy (far more in a browser, with writes blocked). Kept only as the fallback.
- **Make every projection commutative.** The ideal, but Q06 settlement and the GRN cost merge are
  order-defined by design; making them order-free would change what the owner sees. Footprints keep
  today's meaning and replay only when the order really matters.
- **"Order-free op types" without footprints** (the first version written here). Correct only with
  a pair rule ("late op AND everything after it order-free"), which replays whenever any delivery or
  reversal was posted meanwhile: about twice as many replays in the randomised test.
- **PowerSync / ElectricSQL** (PLAN §3.3): a server component and a vendor roadmap we don't control.
  Our data is already a ledger.

## Consequences

### Positive
- Every device converges to exactly what a rebuild of the same ops gives, whatever the delivery
  order, with an incremental path for the normal case.
- Nothing is skipped silently; every refusal is a named block that the status indicator can explain.
- Two latent multi-device crashes (unique barcode and shelf codes) and the cross-device shift close
  are fixed.

### Negative / Trade-offs
- A real conflict on a large ledger replays all projections in one write transaction (17 s in Node
  at 45k ops). The sales screen waits for it. SY4 measures it in the browser on the pilot PC and
  phone, and decides whether a replay must be deferred to an idle moment.
- Footprints are hand-written. A new op type is `global` (safe) until someone adds a footprint and
  a test; a wrong footprint would make devices diverge. The randomised test and the negative
  controls are the guard.
- The two numbering edge cases above (numbers printed before two look-alike devices first synced).

### Follow-up / Validation
- SY2 (ADR-026): cloud relay and encryption; conformance tests run the engine against it as
  against `MemoryRelay`.
- LAN: after SY4; the [VALIDATE] items in §5 first, on a real hotspot with no data, with an Android
  phone and an iPhone.
- SY3: a joining device must skip `seedBaseCatalogue`. `getOrCreateDeviceId` falls back to the fixed
  id `dev-web-local` when storage is unavailable; two such devices would share one chain, so sync
  must refuse that id (SY3).
- SY4: replay timing in the browser; restore and sync together; licence revision cut-off.
- Phase 2 (M10 carry-over): per-field LWW for user fields and the last-owner rule under concurrent
  edits stay `global` (users and roles always replay when late) until reviewed.
