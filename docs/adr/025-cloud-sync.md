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
`rebuildProjections` does. `ingestRemoteOps`, the one door every remote op goes through (sync and
backup segments alike), now:

1. refuses an op from a **newer app**: an unknown type or `schemaVersion > OP_SCHEMA_VERSION`
   (`OpFromNewerAppError`). There is no per-type version, so **any change to what an existing op
   means must bump `OP_SCHEMA_VERSION`**;
2. with a bound (sync passes 24 h; a restore none), refuses an op dated further ahead of this
   device's clock (`OpFromFutureError`, reported as a `clock` block naming the device);
3. skips an op it already has, also when the same op comes twice in one delivery; two different
   ops at one device position are a fork, never "tampering";
4. verifies the chains as before (seq continuity and SHA-256 per device, from the stored heads);
5. sorts the new ops by `(hlc, id)`, and finds the **late** ones: those sorting before the newest op
   already stored;
6. applies them in place only if each late op **commutes** with every op already applied after it.
   Otherwise the projections must be **replayed**: either now, in the same transaction (restore,
   tests, tools), or, with `replay: 'defer'` (what sync uses), the ops are stored without being
   applied and `replay_due` is written to `sync_local` in the same transaction, so a power cut
   cannot lose it. While a replay is due, further remote ops are stored without being applied too.
   `CommandBus.replayIfDue()` runs it (one transaction); any rebuild also clears it. The rows of a
   restore that is still being finished (no `ledger.restored` op yet) are kept across a replay.

A local op is never late: `dispatch` checks in its transaction that the new op sorts after every
stored op and re-seeds the clock if not (a second bus on the file, or a restore under it, could
otherwise slip one in without the check). Ops that arrive in order (the normal case when devices
are online) are applied incrementally, as a local op is. By induction every device's projections
equal a rebuild of its ops (once any due replay has run).

**Commutation is decided from footprints** (`sync-order.ts`, `opFootprint`): the projection state
each op touches, as keys with a mode:

| Mode | Meaning | Commutes with |
|---|---|---|
| `create` | inserts the row if missing, then last-writer-wins fields | `create`, `add` |
| `need` | updates a row another op creates (nothing happens if it is not there yet) | `need`, `add` |
| `add` | a commutative contribution: a movement into a sum, a write to an LWW register, a maximum | `create`, `need`, `add` |
| `rw` | reads state and writes from what it read (first wins, settle what is open) | nothing |

Footprints over-approximate. An op type that is not listed is `global` and never commutes, so a late
one always replays. The listed ones, and why:

| Op | Footprint |
|---|---|
| `product/generic/supplier/customer/price_list.upserted` | `create` own row (+ `add lifecycle:P` when `product.upserted` sets `active`) |
| `location.upserted` | `create` own row; `rw loccodes` when it sets a code or a branch |
| `product.discontinued` / `reactivated` | `need product:P`, `add lifecycle:P` |
| `product.removed` | `need product:P`, `rw lifecycle:P` (removed is sticky), `rw barcodes:P`, `rw barcode-codes` (frees its codes) |
| `product_unit.upserted` | `add unit:P:L` (+ `add barcodes:P` with a barcode) |
| `product_barcode.upserted` | `add barcodes:P`, `rw barcode-codes` |
| `setting.changed`, `notification_pref.set`, `alert_rule.*`, `price_list_item.set` | `add` on its own register |
| `batch.status_changed` | `need batch:B`, `add status:B` |
| `stock.moved` | `add inflow:B` when positive, nothing when negative |
| `batch.received` | `create batch:B`, `add status:B`, `add inflow:B`, `rw unalloc:P` (settles no-stock sales) |
| `grn.posted` | per line: `create batch:B`, `add status:B`, `rw inflow:B` (cost merge averages over inflow), `rw unalloc:P`; `rw unit:P:L` with a price suggestion |
| `sale.completed` | `create sale:S`, `rw salenumber:N` (the first sale keeps its number); `add unalloc:P` per no-stock line (a line from a batch touches nothing order-sensitive) |
| `sale.voided` / `sale.refunded` | `need sale:S`, `rw reversal:S` (first reversal wins), `add inflow:B` per batch line, `rw unalloc:P` per no-stock line |
| `wholesale.invoice_issued` | `create sale:S`, `rw salenumber:N`, `create doc:D` (+ `add unalloc:P` per no-stock line) |
| `wholesale.payment_received` | per allocation `need doc:D`, `add docpaid:D` (the status is recomputed from totals) |
| `alert.raised` | `add alert:K` (highest tier, then earliest HLC: a maximum); a `downgraded` refresh `rw` |
| `alert.resolved` / `alert.dismissed` | `rw alert:K` |
| `alert.read` | `rw read:A:U` (the first read time is kept) |
| `outbox.queued` | `create outbox:O`, `rw outbox-dedupe:K` (one message per key, first wins) |
| `outbox.status_changed` | `need outbox:O`, `add outboxstatus:O` |
| `expiry.acknowledged` | `add expack:B` (highest tier, latest time, then op id: a maximum) |
| `backup.completed` | `add backup:<destination>` (latest, ties by backup id: a maximum) |
| `eula.accepted` | nothing (its own row) |
| `duty.started` / `duty.ended` | `create` / `need duty:D` (+ `rw dutyend:D`) |
| `shift.opened` / `shift.closed` | `create` / `need shift:H` |
| `patient.upserted` / `patient.consent_recorded` / `patient.erased` | `rw patient:P` (the first upsert creates the row; an erase wipes it and blocks later data) |
| `patient.contacted` | `add patient:P` (its own contact row, a maximum of the last contact) |
| `patient.accessed` | nothing (audit only) |
| everything else (wholesale returns, users, roles, licence, restores, counts, ...) | `global` |

**Unique codes take one coarse key per domain** (`barcode-codes`, `loccodes`): an op can free a code
its payload does not name (a barcode row re-pointed, a shelf renamed, a product removed), so a
per-code key cannot see the conflict (review #84, MUST). These ops are rare.

To make more ops commutative, three projection rules became maxima, with tie-breaks on ids rather
than on arrival: two raises of one alert keep the highest tier, then the **earliest** HLC (on one
device the earliest raise was also the first, so nothing changes there); expiry answers break a tie
on the op id; backups on the backup id. A customer's creation time is the earliest, always as an
ISO time. Migration 10 rebuilds the projections once, so an updated PC holds exactly what a phone
building from the same ops holds.

**How it is tested.**
- `sync-convergence.test.ts` (simulation in `sync-random.testkit.ts`): 2 and 3 simulated devices
  (real ledgers, real commands and guards), random actions, random offline periods and random
  delivery interleavings that keep each device's chain in order. Actions: sales with and without a
  batch, voids and refunds of any device's sales, deliveries (`batch.received` and GRNs, also into
  an existing batch), product edits, prices and price lists, barcodes and shelves competing for a
  small shared pool of codes (re-pointed and renamed), stock moves, batch status, customers,
  settings, discontinue / reactivate / remove, shifts, alerts raised on every device's cycle and
  resolved, dismissed and read, expiry answers, backups, wholesale invoices on account and payments.
  Profiles: `mixed`, `counter` (only commuting ops, for the in-place path), `skewed` (clocks hours
  apart) and `day` (a trading day). 100 scenarios; every device must equal every other AND a rebuild.
- `sync-conflicts.test.ts` (scenarios in `sync-scenarios.testkit.ts`): one test per known conflict,
  including the review's barcode re-point, shelf rename and three-device removal, an alert
  escalated on one device while resolved on another, a wholesale payment arriving before its
  invoice, one outbox dedupe key queued on two devices, a duty end arriving before its start (and
  two ends), and a patient edit arriving before the patient's creation.
- **`sync-controls.test.ts`: the negative controls, automated.** Each control weakens one footprint
  entry (an `rw` or `need` made `add`, or a key dropped), runs every scenario and 24 random runs with
  that table, and fails unless at least one of them diverges. Covered: delivery `rw unalloc`, sale
  reversal `rw reversal` and `need sale`, the no-stock line's `unalloc`, removal's order keys,
  discontinue's `need product`, GRN `rw inflow`, `rw barcode-codes`, `rw loccodes`, alert status
  `rw`, a payment's `need doc`, `rw outbox-dedupe`, a duty end's `need duty` and `rw dutyend`, and
  `rw patient`. Kept without a control because they are covered twice: removal's `rw lifecycle` alone (also
  protected by `need product`) and removal's `rw barcode-codes` alone (claims are `rw` themselves);
  `need batch` on a status change and `need shift` on a close cannot be reached (a status change and
  a close always follow what they update on the same device's chain, which arrives in order).

### 2. Other conflict rules (PLAN §3.4)

- **Stock** is a sum of movements: concurrent sales commute. **Oversell across devices is
  allowed** and shows as negative stock on every device (the existing variance and stock reports
  show it); nothing is refused after the fact, because the goods have physically left.
- **Credit limits** are checked on the device that writes the invoice, against what it knows: two
  devices selling on account to one customer while offline can together pass the limit, as with
  oversell. The receivables report shows it.
- **Entity attributes**: per-field last-writer-wins by HLC (unchanged).
- **Reversals**: the earliest void or refund of a sale (in ledger order) wins everywhere; the other
  op stays in the ledger (and in the audit) but changes nothing: no stock comes back a second time
  and no second cash-out is counted in its shift. Two devices reversing the same sale at once is a
  real-world mistake, and the second till may really have paid the customer, so the later one is
  also recorded in `sync_conflicts` (kind `sale_reversal`: the sale, the first and the later
  reversal ids) and listed under Devices & sync with the amount that till's cash may be short by.
  (Whole-project review R1-M1: a void used to apply after a refund, so stock came back twice and
  both drawers counted a cash-out.)
- **Receipt and invoice numbers**: one sale for each number (a unique index on `sales.number`,
  ledger step 17). When two sales arrive with one number, the earliest in ledger order keeps it;
  the later sale still counts (stock and money) and is shown as `<number> (<sale id>)`, recorded in
  `sync_conflicts` (kind `sale_number`) and listed under Devices & sync. A sale written on this
  device with a number already in use is refused. The next automatic number counts every sale in
  the till's series, whichever device wrote it, so a number a synced sale holds is skipped. The day
  close lists numbers missing from each till's series and numbers given to two sales.
- **Wholesale returns** of the same goods on two desks: the later one in ledger order keeps its
  goods (quarantine) but not its money, and is recorded as a `wholesale_return` conflict (ADR-031).
- **Unique codes**: the earliest claim in ledger order keeps a barcode or shelf code; the later
  claim stays in the ledger, is not applied, and is recorded in the **`sync_conflicts`** projection
  (kind, code, winner, loser), derived from the ops like any projection. `listSyncConflicts` returns
  the ones still open, keyed by the losing **product** (its losing barcode never got a row): open
  until that product holds a barcode written after the clash (a new one, the losing barcode
  re-pointed, or the winner's moved to it) or is removed; a losing shelf stays open while it still
  carries its id as its code; SY3b lists them under Devices & sync and the till warns when a contested code is
  scanned, because scanning it now finds the OTHER product. No ingest or rebuild can throw on a
  clash any more.
- **Shifts**: a shift is closed only by its own till (`guardShiftClosed`, new). All ops on a shift
  then sit on one device's chain, which always arrives in order. Carry-over: an owner-only "close an
  abandoned shift" op (`global`) for a till that died or was replaced.
- **Erasure on request** (ADR-024, patients): `patient.erased` scrubs the payloads of earlier
  `patient.upserted` ops in place, keeping their stored hashes, and lists them with the digest of
  the placeholder; only a chained erase op vouches for a scrubbed op. Under sync:
  - a device pushes ops as stored, so a scrubbed op can reach another device. The ingest
    (`ingestRemoteOps`) verifies it by chain link and the placeholder digest when a `patient.erased`
    op, stored or in the same delivery, names it AND it is a `patient.upserted` of that erase's own
    patient. An erase naming anything else (a sale, another patient's record: forged or damaged)
    vouches for nothing;
  - an op of ANOTHER device that is exactly the placeholder but has no voucher yet (its erase is
    later in that device's chain, in a later page, or in a compacted relay's base, ADR-026) is
    stored, checked by link, and recorded as **scrub pending** in `sync_local` with its device and
    stored hash; the erase that names it clears it. Once a round has pulled everything the relay
    holds, any pending one stops sync with a `chain` block naming the op. A placeholder of this
    device's own chain is refused outright. A placeholder carries no personal data, and a device
    that already holds the original skips it as the same op (same id and hash), so neither a forged
    erase nor a blanked op can empty a record a device holds;
  - a pending scrub is **never counted as valid**: `verifyLedgerIntegrity` reports it apart
    (`pendingScrubs`, "waiting for another device" in the audit screen) and is not `valid` until
    the erase arrives. `sync_local` is a device-local table anyone with the file can write, so it
    vouches for nothing: only a chained `patient.erased` op does (#82's rule). Only a restore
    accepts a backup with pending scrubs (sync starts over and still stops if the erase never
    comes);
  - **an edit concurrent with the erase** (the phone adds an address offline while the PC
    erases) is not listed by that erase, which could not know it. Whenever a device holds a
    `patient.upserted` of an erased patient that no erase lists, it records the patient as owed in
    `pending_erasures`; upkeep (`finishPendingErasures`, the system principal, also run by the sync
    engine after each pull and before its push) writes a follow-up `patient.erased` that lists and
    scrubs it. The guard allows such a follow-up only for an owed patient. Two devices writing one
    each is harmless: both list the same placeholders, and the erased time stays the first erase's.
    Because the engine finishes it before pushing, the editing device's original never reaches the
    relay; an edit pushed before the erase was written is on the relay until compaction (SY2b);
  - a contact made on another device that sorts after the erase is not linked to the record;
  - an erase arriving from another device re-applies the scrub on the receiving device, and an
    original that arrives after its erase is scrubbed on arrival, before any projection reads it.
    The erase also drops the patient's field times, so the eraser, every other device and a
    rebuild hold the same rows;
  - withdrawing the "keep records" consent clears each health field as a last-writer-wins write of
    that field (ADR-024 §3): an older edit from another device cannot bring the data back;
  - tests: `packages/sync/src/engine.test.ts` (offline erase across pages, erase in a later round,
    no erase, two forged erases, an edit concurrent with the erase, a contact after it, consent
    withdrawal against an offline edit) and `packages/core/src/sync-erasure.test.ts` (a
    `sync_local` row never vouches; an own-chain placeholder is refused);
  - the cloud relay still holds the original ops in ciphertext; only the pharmacy's devices hold the
    key.
  - **Blocking: cloud sync is not switched on for any pharmacy until** the relay re-uploads or
    compacts erased ranges (ADR-026, SY2b). The scrubbed-op verification has shipped here.
- **Document numbers**: still `<TYPE>-<4 chars of the device id>-<seq>`. When the ledger shows
  another device whose id ends in the same 4 characters, the device switches to its last 8
  (`documentPrefix`). Device ids are now 8 base-36 characters from the crypto generator; the odds of
  two of a pharmacy's devices sharing 4 are about 1 in 1.7 million. Numbers printed before two such
  devices first synced can still repeat; sale ids (not numbers) are what everything links to, and a
  refund looked up by number must handle two hits (SY3b).

### 2a. Clocks

HLC wall times are 13 digits, always (`formatHlc` refuses more): the ledger order compares HLC
strings, and a 14-digit time would sort before every op. A remote op dated more than 24 h ahead of
this device's clock is refused with a `clock` block naming the device (fix the date on either
device; nothing is skipped). Within that bound HLC adopts the remote time as usual. The licence
screen's "your clock is behind" warning now compares with the latest PHYSICAL time this device
itself wrote an op at (`sync_local`), so a phone with a fast clock does not make the PC look wound
back. The simulation's `skewed` profile runs devices hours apart.

### 3. The sync engine (packages/sync, SY1)

`SyncEngine` moves ops between the ledger and an **`OpRelay`**: a store-and-forward service every
device pushes its own chain to and pulls everyone's ops from, in the order the relay accepted them.
That order keeps causality (a device pushes an op only after pulling what it depends on), so in
normal operation late ops are rare. The engine does not rely on it: the ingest above is correct for
any delivery order.

One round is **pull, then push**:
- **Pull** pages from the stored cursor. Before the ingest it admits the longest prefix of the page
  (in relay order) that is safe: a known op type and envelope version (the ingest checks again), the
  same pharmacy (`tenantId` of this ledger's ops; all devices of a pharmacy share it), and no gap in
  any device's seq. The cursor moves in the SAME transaction as the ops and only past a whole page,
  so nothing is ever skipped: a block stops the round and the next round starts again from the same
  place. The ingest runs with `replay: 'defer'` and the 24 h clock bound; the round reports
  `replayDue`, and **at most one replay** runs afterwards, when the till is idle (below).
- **Push** this device's own ops after the acknowledged position, in batches. The relay acks the
  highest seq it holds for the device; it accepts an op only if it continues the chain it holds
  (seq and `prevHash`). An ack below what was sent is a fork only if the relay took none of the
  batch; a relay that took part of it (a size cap) is sent the rest.
- Pull comes first so that a device whose ledger is behind its own chain on the relay (restored from
  an older backup, or reinstalled) gets its own later ops back before it can write a conflicting op
  with the same seq. If it already did, the relay refuses it and the round reports **fork**.

Blocks are reported, never skipped: `update_app`, `wrong_pharmacy`, `chain` (tamper check failed),
`fork`, `gap`, `clock`, `invalid`, `restore_unfinished`, and `restored_ledger` (this device's own ops include
credential ops with the placeholder payload from a backup, ADR-011 §4, which no other device could
verify; such a device is set up again from the cloud instead, SY3/SY4). Network errors are thrown
(offline is not a block). Concurrent `syncOnce()` calls share the round in progress.

Position per device and **relay** is in the new **`sync_state`** table (migration 10: `device_id`,
`relay_id`, `transport`, `pull_cursor`, `pushed_seq`, `synced_at`). A cursor is a position in ONE
relay's log, so it is keyed by the relay's identity (`OpRelay.relayId`: for the cloud, 32 hex from
the server, licence and sync key id, ADR-026; a hub's id), never by transport kind: two hubs, or a
recreated cloud log, never share a position. Cursors are opaque. The relay's answers (ADR-026): a
pull whose cursor belongs to an older log comes back from the start marked `reset`, and the engine
keeps ingesting (it skips what it holds) and asks the relay with an empty push how much of this
device's chain it holds, moving the pushed position back if less; a push is judged only by the
relay's `conflict`: `fork` stops with a fork block, `gap` moves the pushed position back to what the
relay holds and sends again. It
is device-local, not a projection (a rebuild leaves it), and keyed by device because a backup copies
every table: a ledger restored onto another device starts its own position (a restore also clears
the table, SY4). `sync_local` holds the other device-local facts: `replay_due` and this device's
physical clock high mark. Own ops seen in a pull count as pushed, so a re-bootstrapped
device does not resend its chain.

Pushing sends each op's stored payload bytes as hashed, never a re-validated copy (a schema default
would change the bytes and break the chain for everyone else).

`MemoryRelay` implements the relay rules in memory; the engine tests and later the cloud relay's
conformance tests use it.

### 4. Cloud relay (SY2)

Designed and built in SY2; the transport, encryption and threat model are in
[ADR-026](026-cloud-sync-transport.md) (in PR #83). What this ADR requires of it:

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
  is internet. Each device keeps one cursor per relay (`sync_state` is keyed by relay id).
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

**On the PC** (any device that has the sync key): **Devices & sync** (also opened from the header's
sync dot) lists the licence's devices with the time of each one's newest change, this device's sync
status, and **Add a phone or another computer**. Showing the code needs `settings.manage` (owner by
default), enforced by the command bus, not only the screen: the bus checks it before the key or a
token is made (`assertMayDispatch`), and the showing is recorded as a `sync.device_code_shown` op
(who, when, whether the key was made, whether a pairing token was issued; no secret), which the
audit trail lists. The code is for

```
https://app.dawatill.app/?join#l=<licenceId>&f=<deviceId>&n=<trading name>&k=<sync key>&p=<pairing token>
```

Only the bare `?join` flag is in the query; everything else is in the fragment, which browsers never
send to a server (none of the licence id, device id and name is secret, but none belongs in the app
host's logs either).

The **pairing token** (ADR-026) is registered with the cloud when the code is shown. It is single
use and short lived: 10 minutes until a device first uses it; from then on it works for that device
only (for as long as the vendor may take to add it) and is used up when the device gets its
licence. A device that opens the code claims it at once, so a photograph of the screen is of no use
afterwards: anyone else is told the code was already used. The token itself never travels: the new
device sends a proof made with it (`pairingMac`), signed with its own device key, and the cloud
checks that signature against the key named in the request **before** the code is claimed, then
binds the claim to that device id and key: a photographer without a valid signature cannot claim it
and lock the real phone out, and one who claims first with their own key never gets a licence (the
vendor signs the real phone's key; the real phone is told the code was used and the owner shows a
new one). The PC asks the cloud what became of the code while it is shown (`pairing/status`): once
a device claims it the code is hidden and the PC names that device; if another device tried it
too, the PC warns that someone may have photographed the screen. The code also hides itself after
the 10 minutes, and once the licence lists one more device; "Show a new code" makes a fresh one.

**Binding the seat to the scan.** The new device's activation request carries a `join` proof
(`pairingJoinProof`: HMAC keyed with the token's hash over the licence, device id and public key,
signed with the rest of the request). Before signing a further device into a cloud-sync licence, the
vendor's tool (`dawa-licence sign-activation --relay`) asks the relay (`POST pairing/check`) whether
that device, with that key, claimed a code the proof was made with; otherwise it refuses. It also refuses a
code that was **contested** (another device tried it after the claim: whoever claimed first may be
the photographer), printing the device id to confirm with the owner. A request without a proof (a
device set up without a code) is signed only with `--no-pairing-check` (refused for a request that
carries a code: that one is always checked), and a contested code the owner confirmed by phone only
with `--accept-contested-code`, followed by a rekey. A request with a **new key for a device id the licence already lists** is
refused outright unless `--replace-device-key` (with a loud warning): a device id is not secret (it
is in every code), and signing would hand that device's seat, and the pharmacy's data, to the new
key. A photo of the code plus a made-up activation request therefore gets no seat.

**Change the sync key after a removal or a photographed code.** Every code carries the same
pharmacy sync key: a new token is made each time, but the key is permanent until a rekey (ADR-026).
After a device is removed from the licence, or after the PC warned that another device tried a code,
the owner should change the sync key (rekey) once the devices they want are added; until a rekey,
the photographer holds the key but no seat, so the relay refuses them and they can read nothing it
serves them. The PC's warning says so. If this device cannot
reach the cloud within 15 s, the code is shown without a token (and says so), and the new device's
licence has to be pasted.

The first time, it makes the pharmacy's **sync key** (32 random bytes, `sync/sync-key.ts`), kept in
this device's storage like the device key (never in the ledger, a backup or the cloud), and sync
starts at once. The key is only in the fragment, which browsers never send to a server.

**On the new device**, start-up moves the key into its storage and takes it out of the address bar
and history before anything else runs (`consumeJoinLink`). **Only a fresh device joins**
(`vetPendingJoin`, when the ledger opens): one licensed to another pharmacy ignores the link, and
one that already wrote anything of its own beyond its licence and agreement does not join (it would
push its users, products and sales, or its own copy of the catalogue, into the pharmacy). Both say
why. A device that holds nothing but the built-in catalogue (opened once before) is offered "Erase
this device and join", which wipes its browser data at the next start and then joins with the same
code; a device with real data is never offered that, and the desktop app (data in a file) never
is. The device is "joining" until its first full sync:
- it does **not** seed the base catalogue (that would add thousands of duplicate ops to the shared
  ledger);
- the activation screen says it is joining which pharmacy, and the request code names that licence.
  The vendor adds the device's key to the licence as today (a seat, ADR-010). **Get my licence**
  fetches the newest revision from the cloud (`POST /v1/sync/licence`, ADR-026: only with a proof
  of the pairing token and the sync key's id, and only if that revision lists this device's key,
  proven by a device proof), or the licence can be pasted. A licence of another pharmacy is refused
  while joining;
- after the licence (and the agreement), **Getting <pharmacy>'s data** shows the changes received
  until the first round finishes. Only then does the app start, so there is no first-run setup: the
  users, PINs, roles, products and stock all come from the other devices, and everyone signs in
  with their usual PIN. "Use this device on its own" cancels the join.

**Licence revisions.** Adding a device re-issues the licence; the cloud then refuses the older
revision. A device whose sync is refused for an older revision fetches the newest one itself, with
its own older copy as the proof (vendor-signed, listing it, and the key that signs the request), and
installs it, so the PC keeps syncing after a phone was added, however long the vendor took. No
pairing token is needed for that.

**Status.** A dot in the header (hidden when sync is not set up): "Synced 10 s ago", "Offline,
12 changes waiting", "Sync stopped: …" (an engine block or the cloud refusing the device, in plain
words). A round runs every 20 s while visible and online, when the browser comes back online or the
page is shown again, 1.5 s after a local change, and when the relay's socket says another device
sent something. Other devices' changes refresh the stock, the catalogue and the till's search
index.

**Replays wait for a free till** (review #84, SHOULD 1). A late op that does not commute leaves a
`replay_due` mark; the round never replays itself. The service runs the replay at most once per
round, only when no cart is open on either desk (the till's cart, or a wholesale invoice in
progress) and there has been no keyboard or touch input for 30 s (`sync/activity.ts`), with
"Updating from other devices…" over the app while it holds the database.
Until then the status reads "Changes from other devices show when the till is free". A till that
is never quiet for 30 s still catches up: once a replay has waited 15 minutes, the next moment with
no open cart runs it, and every shift close runs it. **Sync now**
on Devices & sync replays at once unless a cart is open (the person asked and is waiting). A device
that is still joining has no till to protect and replays at once.

**Conflicts.** A barcode or shelf code claimed by two products (first claim wins, ADR-025 §2)
appears under **Needs attention** on Devices & sync, naming both products and the code. So does a
sale voided or refunded on two devices (first reversal wins), with the receipt number, the device
that did the later one and the cash its drawer may be short by; nothing in the ledger settles it, so
it stays listed. The same goods of an invoice taken back on two desks are listed the same way
(ADR-031). Scanning a
contested barcode at the till does not add either product, whatever form the scanner sends (the
EAN-13, the same code as a 14-digit GTIN with a leading 0, or a GS1 element string): it warns that the
barcode was given to two products and asks the cashier to search the product by name, so a wrongly
labelled pack is never sold as the other item. The till re-reads the list after every local
catalogue change, so a fix made on this device takes effect at once.

**The relay's answers** (ADR-026). The position is kept per relay id (32 hex from the server,
licence and key id: a new key or server starts from the beginning). Cursors are opaque. A pull
whose cursor belongs to an older log (the relay was compacted or rebuilt) comes back from the start
marked `reset`; the engine keeps ingesting (it skips what it holds). A push decides only on the
relay's `conflict`: `fork` stops with a fork block; `gap` (the relay holds less of this chain than
it acknowledged) moves this device's pushed position back to what the relay holds and sends again.

**Keeping the data.** The PWA asks `navigator.storage.persist()`; Devices & sync warns when the
browser may clear the data, and on an iPhone in Safari (not added to the Home Screen) that Safari
deletes a website's data after 7 days without use.

**Refused device ids.** `dev-web-local` (the fallback id of a browser that keeps no data) never
syncs: two such devices would share one chain.

**Not yet:** bootstrapping from an encrypted snapshot instead of all ops (SY4 measures whether the
first download is too slow on a phone), and phone layouts for Sell, Receive and Stock (SY3a, another
PR).

### 7. Hardening (SY4)

- **Two devices in Playwright** (`e2e/sync.spec.ts`, a PC and a joined phone over the transport's
  in-memory server): both sell offline, then sync, and show the same stock; a barcode given to two
  products offline, where the late change waits while the PC's cart is open ("Changes from other
  devices show when the till is free"), then both devices list the clash and a scan of the code adds
  neither product.
- **Two devices through the real relay Worker** (`e2e-sync-worker/`, `pnpm test:sync-worker`, its own
  CI job): the Worker runs under `wrangler dev --local --env staging` (Durable Objects in a local
  SQLite) and the app is a TEST build pointed at it, as on staging. A PC and a phone join with the
  code (the PC adds the phone to the test licence and hands it to the relay; the phone fetches it),
  download, and a product made on the phone reaches the PC. It found two staging-only faults the
  in-memory relay could not: the Worker's CORS allow-list lacked the `x-dawa-kid` header (every
  browser sync request looked offline), and a staging Worker configured with only the real vendor
  key refused the test licence (the built-in test key is now trusted wherever test licences are
  allowed).
- **Backup and restore.** A restore clears `sync_state`: positions described the replaced ledger,
  so sync starts over, which is idempotent. A restored ledger whose credential ops are placeholders
  does not resend what the relay already holds; a placeholder the relay never received stops the
  push with `restored_ledger` (it could not be verified anywhere else).
- **Licence cut-off.** The cloud refuses an older licence revision. A device that is refused fetches
  the newest revision; when that no longer lists it (the vendor removed it), sync stops with "This
  device is no longer on the pharmacy's licence…". Its unsent changes stay on it, nothing is
  deleted, and it can be added again with the QR code. Devices of earlier revisions (a till
  removed since) still verify, so their old ops keep syncing.
- **Erasure on request** over sync: see §2 (scrubbed ops vouched by their erase, kept as pending
  until it arrives, a forged erase refused).
- **Replay timing.** The deferred replay runs at an idle moment (§6), after **Sync now** when no
  cart is open, and after each shift close. Measured in Chromium on the 20,000-product, two-year
  reference ledger (98,321 ops; `e2e/performance.spec.ts`, `[PERF_SYNC_REPLAY]`, in a slow CI-like
  container): a **full** replay took **252 s**. Far over the budget even at an idle moment, so a
  replay normally starts from a checkpoint (below). With the undo journal (below), on the same ledger
  (98,241 ops, Chromium, 4 December 2026 run): full replay 161 s; setting a checkpoint 153 ms; 300
  product edits after it 24.8 s with the journal on vs 21.4 s off (+16 %, about 11 ms per edit in the
  browser); the replay from the checkpoint 1.29 s, within the 2 s budget. A full replay is now only
  the fallback (no checkpoint, an op older than it, an erasure, a restore, a migration). The pilot PC and phone figures
  go in RUNBOOK §16 [VALIDATE].
- **Checkpointed replay (blocking for switching sync on): a row-level undo journal.** A first
  design copied every projection table at the checkpoint; on the reference ledger the copy took
  6.9 s to take and 48 s to put back, so it was replaced. Now, while a checkpoint is set, triggers on
  every projection table (`PROJECTION_TABLES`, 51 tables) record what changes after it: the first
  old image of a row updated or deleted (`ckpt_old_<table>`, keyed by rowid) and the rowid of a row
  inserted (`ckpt_new`). Taking a checkpoint is clearing the journal and writing its record in
  `sync_local`: the (hlc, id) of the newest op it reflects, that op's stored hash, the schema
  version and the projection-rules version (`PROJECTION_VERSION`, bumped with any change to how an
  op is applied). A replay rolls back (deletes the inserted and changed rowids, re-inserts the old
  images with their rowids), then re-applies only the ops after the position, journaling again. It
  falls back to a full replay whenever the journal cannot be vouched for. A checkpoint is set at an
  idle moment when there is none, at each shift close, and when the journal has grown past 20,000
  rows; never while a replay is due. Rules:
  - **Coverage**: a schema test fails when a table is neither a journaled projection (three
    triggers each) nor a listed device-local table (`ops`, `parked_carts`, `pending_erasures`,
    `sync_state`, `sync_local`), and when any table is `WITHOUT ROWID` or virtual (the journal
    keys on rowid). A test deletes a row, lets a new row reuse its rowid, and gets both back exactly.
  - **Cap**: the journal counts its rows; at 100,000 it stops and spoils the checkpoint (the next
    replay is full, then a new checkpoint is set at idle), so a till that is never idle cannot grow
    it without bound.
  - **Equivalence**: an op that sorts before the checkpoint's position is missing from it, so its
    arrival drops the checkpoint. `sync-checkpoint.test.ts` runs the random sim (three profiles,
    one with patients, consent and erasures; replay now and deferred; 10 seeds each) with
    checkpoints taken at random moments and checks every device equals a full rebuild, and that
    the checkpoint path ran. Negative controls (not dropping it on an earlier op, not journaling a
    table) fail it.
  - **Erasure**: a `patient.erased` or a withdrawn "keep records" consent newer than the checkpoint
    drops it (record and journal), so no old image outlives an erasure; the test erases, takes a
    newer checkpoint, forces a replay from it (a late op between that checkpoint and a newer local
    op; the test asserts the replay started from the checkpoint) and finds the data in no table.
  - **Invalidation**: a backup restore drops it first thing in its transaction, before any table
    is emptied, so the replaced ledger's rows are never copied into the journal (tested with a
    probe on the journal); migrations drop every `ckpt_*` table before they
    run; another schema version or projection version, a journal that overflowed or is missing, or
    a different op or hash at its position makes it unusable (dropped, full replay; the test's late
    op sorts after the checkpoint, with an untampered control that does replay from it, so
    removing either check fails it); a relay
    `reset` drops it. Backups never include `ckpt_*` tables.
  - **Integrity**: the checkpoint is local state and is never read by the integrity check, which
    always verifies the whole chain and recomputes stock from the movements. A journal can only
    change where a replay starts, never what counts as valid.
  - **Cost on the sale path** (`sync-checkpoint-perf.test.ts`, `[PERF]`): a 3-line cash sale, journal
    off vs on, p50 1.52 vs 1.70 ms and p95 2.26 vs 2.93 ms (Node SQLite); asserted p95 < 50 ms and
    the median under twice the unjournaled one. In the browser (this build's SQLite in Chromium,
    `[PERF_SALE_JOURNAL_X1]` in `e2e/performance.spec.ts`, 100 sales each way in alternating blocks,
    unthrottled), the dispatch of the same sale on the 20,000-product reference ledger took p50
    117.5 vs 124.2 ms and p95 162.6 vs 184.5 ms (journal off vs on: +6 % and +13 %); at 2,000
    products 99.9 vs 109.3 ms and 136.5 vs 143.2 ms. The till's budget is the whole 3-item sale
    (under 10 s at 4x throttle; 1.2 s measured in the same run).
  - **Progress**: a replay reports how far it is every 500 ops; the "Updating from other
    devices…" overlay shows a bar and a percentage. It starts only with no cart open on either desk.
- **Documentation:** RUNBOOK §16 (adding a phone, every day, troubleshooting), LICENSING.md
  (cloud sync and seats).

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
  at 45k ops). So sync never replays in the middle of selling:
  - at most **one replay per round**, deferred (`replay_due`), however many pages needed one;
  - it runs only when the till is **idle**: no open cart, no shift close in progress, no input for
    30 s. It shows "Updating from other devices…" while it runs. Until then the other devices'
    changes wait (the status says so) and this device keeps selling on what it shows;
  - a replay is never started while a cart is open, however long it has been due; a till that is
    never idle gets it at the next shift close;
  - every replay waits for the 30 s idle gate (or Sync now, or a shift close); the pilot PC and
    phone timings (§7) decide whether a shorter gate is safe for small ledgers;
  - measured with the `day` profile (two devices, a trading day of mostly sales from batches, alert
    cycles, deliveries, wholesale, a few no-stock sales and voids, syncing every few actions):
    **6 % of deliveries** need a replay (17 of 281). The test fails above 25 %;
  - a replay normally starts from a projection checkpoint taken at an idle moment, so it re-applies
    only the ops since then (§7).
- Footprints are hand-written. A new op type is `global` (safe) until someone adds a footprint and
  tests; a wrong footprint would make devices diverge. The randomised test and the automated
  negative controls are the guard.
- The two numbering edge cases above (numbers printed before two look-alike devices first synced).

### Follow-up / Validation
- SY2 (ADR-026): cloud relay and encryption; conformance tests run the engine against it as
  against `MemoryRelay`.
- LAN: after SY4; the [VALIDATE] items in §5 first, on a real hotspot with no data, with an Android
  phone and an iPhone.
- SY3: a joining device must skip `seedBaseCatalogue`. `getOrCreateDeviceId` falls back to the fixed
  id `dev-web-local` when storage is unavailable; two such devices would share one chain, so sync
  must refuse that id (SY3). SY3 also runs the deferred replay at idle moments, lists
  `listSyncConflicts`, and warns at the till when a contested barcode is scanned.
- Carry-overs: an owner-only "close an abandoned shift" op; refund lookup by a receipt number that
  two devices printed; stock-take counts must carry the counted quantity and a snapshot HLC (not a
  delta), or concurrent sales elsewhere are counted twice.
- SY4: replay timing in the browser; restore and sync together; licence revision cut-off.
- Phase 2 (M10 carry-over): per-field LWW for user fields and the last-owner rule under concurrent
  edits stay `global` (users and roles always replay when late) until reviewed.
