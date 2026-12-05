# ADR-027: Sync with no internet (the Windows app as the pharmacy's local relay)

- **Status:** Proposed (LAN1: this ADR; LAN2: the hub; LAN3: the LAN transport; LAN4: pairing and
  status UI; LAN5: bridging to the cloud).
- **Date:** 2026-12-05
- **Milestone:** LAN1–LAN5
- **PLAN references:** §3.4 (`lan-hub` transport), §3.1 (offline first), §13 (security), §14
  (licence, seats); ADR-010 (licence), ADR-025 (sync engine, §5 "LAN, planned"), ADR-026 (cloud
  transport, envelope, threat model, removal notices)

## Context

Many pharmacies sit on a MiFi or a phone hotspot that often has no data. The tills are then on one
Wi-Fi network with no internet, and today they stop syncing (ADR-025/026: devices sync only through
the cloud relay). What we want to be able to tell the owner: **"nothing is lost, and the tills stay
in step even when the internet is down."**

The engine is already transport-agnostic (`OpRelay`), its position is kept per relay id, the ingest
is idempotent and order-independent, and every till verifies everything itself and trusts a relay for
availability only (ADR-026). What is missing is a relay that lives on the pharmacy's own network,
a way for a phone's PWA to reach it, and a way for ops to cross between that relay and the cloud.

## What a phone's PWA can and cannot do on a LAN (verified)

The PWA is served over https from `app.dawatill.app`. Checked in this repository's container with
Chromium 158 (headless, Linux) through Playwright, from an https page that the browser treats as
public (`--ip-address-space-overrides`), against servers on a non-loopback address marked `local`.
Scripts: `e2e-lan/` (LAN3) re-runs the WebRTC part in CI.

| Way to reach the hub | Result |
|---|---|
| `fetch('http://<LAN IP>:port')` | **Blocked**: mixed content ("This request has been blocked; the content must be served over HTTPS"). |
| The same with Chrome's `targetAddressSpace: 'local'` and the Local Network Access permission granted | Works in Chromium 158. Without the permission (refused, or never asked): **fails**. Not available in iOS Safari (WebKit has no such exemption and blocks active mixed content). It would also need the app's CSP to allow `http:` everywhere. **Rejected.** |
| The hub serves the PWA itself over `http://<LAN IP>` | Not a secure context: no service worker, no OPFS, no `crypto.subtle`, no camera. And it is another origin, so another storage: the phone's ledger lives under `app.dawatill.app`. **Does not work.** |
| The hub serves https with a self-signed certificate | A `fetch` from the app's origin fails certificate validation (no interstitial for subresources); a service worker refuses an invalid certificate. Installing a local CA on every phone is too much to ask and is a power to intercept anything. **Rejected.** |
| A public certificate for a DNS name pointing at the hub's LAN IP | Needs DNS, which a hotspot with no data cannot resolve (ADR-025 §5). **Rejected.** |
| mDNS discovery from the PWA | A web page cannot browse mDNS. **Not possible.** |
| A native phone shell | There is none in this repository (the phone is the PWA). Not needed. |
| **WebRTC data channel to the hub, signalled one way by the QR code** | **Works.** The page builds the hub's side of the session itself from the QR (address, port, ICE credentials, DTLS certificate fingerprint); the hub runs ICE-lite and answers whatever connects. The channel opened and carried data in both directions; with a wrong fingerprint in the QR the browser refused the hub's certificate (DTLS alert 46). It worked with and without the Local Network Access permission, and needs no CSP change (CSP does not govern WebRTC). |

**The probe, for real devices.** `apps/desktop/lan-hub` has a `probe` example (built for Windows by
CI as the `dawa-lan-probe-windows-TEST` artifact): a hub that echoes, printing a QR code per
address of the PC. The QR opens `lan-probe.html` (a static TEST page in the web app, on every
preview and staging build) on the phone, which connects with nothing but the QR's details and shows
PASS or FAIL with the browser's ICE states, timings and throughput, and a "Copy the result" button
for the report. The order of checks: iPhone Safari first (the riskiest), then the iPhone as an
installed Home Screen app, Android Chrome, the phone hotspot, client isolation, another PC.
`e2e-lan/probe.spec.ts` runs the same page against the same probe in Chromium in CI.

**Not verified here, to be checked on real devices before we promise it (`[VALIDATE]`):** Android
Chrome on a phone; iPhone Safari (WebKit also uses libwebrtc, and the method needs nothing Safari
lacks, but no WebKit browser is in this container); the Windows WebView2 of another PC; a real
hotspot with no data; Windows Firewall's first-run prompt for the hub's UDP port. Chrome plans to
put WebRTC under Local Network Access too; it would then ask the owner once ("allow access to
devices on your local network"), which the app explains when it happens.

## Decision

### 1. The hub: the Windows app is the pharmacy's local relay

- Any Windows app (Tauri) can be the hub; the owner turns it on in **Devices & sync → Local
  network** (one per pharmacy is the norm; two hubs work, they are simply two relays). It runs while
  the app is open, which on the pharmacy's PC is all day. **There is no hub without a PC:** two
  phones alone keep syncing through the cloud only (ADR-025 §5's phone-to-phone idea stays future
  work).
- **Split:** a thin Rust module (`apps/desktop/src-tauri/lan-hub`, its own crate, built and tested
  on Linux CI without Tauri) terminates WebRTC: one UDP socket (default port 47820, configurable),
  `str0m` (sans-IO WebRTC, pure-Rust `rust-crypto` backend so it builds on Windows without
  OpenSSL), ICE-lite, DTLS server with a long-lived certificate kept in the app's data folder, SCTP
  data channels. It only moves framed messages between each connected client and the webview (Tauri
  events and one `lan_send` command). **The relay's rules run in TypeScript** in the hub PC's
  webview (`@dawa/sync` `LanHub`), so they are unit-tested in Node, shared with the tests' in-memory
  relay, and verify licences and device proofs with `@dawa/licensing` as the cloud does.
- **Storage:** the hub keeps the sealed batches (the exact `DWS1` envelopes of ADR-026, which it
  cannot read without the sync key and never needs to open) in its own SQLite file next to the
  ledger, never in the ledger: the ledger stays the only copy of this device's ops (ADR-025 §3).
  Losing the hub file loses nothing: tills push again from their ledgers (`reset`, as after a cloud
  rebuild).
- **Rules: the same as the cloud relay**, on the same envelope: one log in acceptance order with
  cursors `<epoch>:<n>` (a new epoch whenever the file is new), a device's chain continued only by
  seq **and** hash (`seq_gap`, `seq_overlap` with `high`/`highHash`, `fork`), a duplicate only when
  the range and its last hash match, own batches left out of a pull unless `own=` asks, `held` for
  the overlap check, `heads`, the first key id pinned (`wrong_key`), a page cap. Not on the hub:
  blobs, beacons, compaction, wipe, rekey, pairing tokens, quotas beyond size caps (LAN; nothing is
  billed).
- **Bridging (§5)** adds one thing the cloud relay does not have today: accepting another device's
  batch, as is.
- **Resource bounds.** A LAN costs nothing, but the hub PC's disk, memory and CPU are the till's.
  In the Rust layer: at most 16 tills connected or connecting at once (a browser may try a few
  address pairs; one that has not opened its channel within 15 s is dropped), 64 KB per message
  (requests are framed smaller), 4 MB/s per till averaged over two seconds (over it, the till is
  dropped and reconnects), 16 MB queued towards one till (a till that does not read is dropped,
  not buffered). In `LanHub`: 512 MB of stored batches (then `quota_exceeded`, "sync through the
  cloud"; about eight times the reference pharmacy's whole history, ADR-026), 240 requests a
  minute per device and 1,200 for the hub, 20,000 remembered proof nonces, the cloud's batch and
  page size caps. Only a valid connectivity check for this hub's ICE username and password starts a
  session at all.

### 2. Discovery and pairing: a QR code on the hub, no mDNS

The hub shows **one QR code** (and a "Copy link" for another PC with no camera):

```
https://app.dawatill.app/?lan#v=1&l=<licenceId>&k=<kid>&h=<hub deviceId>&a=<ip:port>[,<ip:port>…]&u=<ice ufrag>&p=<ice pwd>&f=<sha-256 fingerprint, base64url>
```

- Only the `?lan` flag is in the query; the rest is in the fragment, which browsers never send.
  Nothing in it is secret: it is an address and the hub's certificate fingerprint. It does **not**
  carry the sync key or a pairing token: the LAN code connects devices that are already the
  pharmacy's (joined with the ADR-025 §6 code, licensed). Joining a new device with no internet is
  not possible (the vendor signs its seat) and stays so.
- A device opening it checks `l` and `k` against its own licence and sync key id ("this code is for
  another pharmacy" otherwise), stores the hub record in device-local storage, and from then on
  connects by itself whenever it can, on every sync round. The addresses are every private IPv4
  address the hub PC has (Wi-Fi and Ethernet, at most four). When the router gives the PC a new
  address, the hub's status says so and the phone needs the QR again (an address reservation on
  the router avoids it; RUNBOOK).
- **The pin:** the browser refuses the session unless the hub's DTLS certificate matches `f`, so a
  device on the same Wi-Fi cannot pose as the hub. (It would gain nothing that a lying relay does
  not have anyway, see §4, but the pin also keeps the session's metadata private on an open Wi-Fi.)

### 2a. Which networks work: hotspots and client isolation

Every till talks only to the hub PC, never to another phone, so what matters is whether a phone can
reach the PC:

| Setup | Expected | If it does not work |
|---|---|---|
| PC and phones on the pharmacy's router or MiFi | Works, unless the router isolates its Wi-Fi clients ("AP isolation", "client isolation", common on guest networks and some MiFi defaults) | Turn client isolation off in the router's settings, or use the main (not guest) network, or connect the PC to the router by cable (isolation is usually Wi-Fi to Wi-Fi only), or make the PC the hotspot |
| **The PC is the hotspot** (Windows "Mobile hotspot") | Works whatever the isolation setting: the PC is the access point, so every phone talks to it directly | `[VALIDATE]` Windows may refuse to start Mobile hotspot with no internet connection to share; if so, use a router or a phone hotspot |
| A phone is the hotspot; the PC and other phones join it | The hotspot phone reaches the PC (it is the PC's gateway). Other phones reach the PC unless that hotspot isolates clients; Android and iPhone hotspots normally do not | `[VALIDATE]` per phone; otherwise make the PC the hotspot |
| Windows treats the Wi-Fi as a **Public** network | Windows Firewall blocks the hub's incoming UDP port | When Windows asks the first time, allow the app on **Private** networks and set this Wi-Fi to Private (Settings → Network → Properties); the installer adds the rule for private networks (LAN4) |

A blocked network looks the same to the phone as a PC that is off: "Local network: not connected".
The probe (below) tells them apart on site: "FAIL … ice: checking → failed" on every address
means the packets do not get through (isolation, firewall, another network).

### 3. Transport: the cloud transport, tunnelled

- **The client is `CloudSyncTransport` unchanged**, created with `baseUrl` `https://lan-<hub
  deviceId>.dawatill.invalid` and a `fetch` that carries each request over the data channel (method,
  path, the two auth headers, body; answered with status and body; framed and chunked at 16 KB,
  since a data channel message has a size limit). Every client check therefore applies on the LAN
  exactly as on the cloud: AES-GCM over header and body, the batch signature against the licence,
  chain ends, removal bounds and verified removal notices, `cursor_ahead` → `reset`, the overlap
  check through `held`, `seq_gap`/`fork`. Its `relayId` is `sha256(origin | licence | kid)` as
  always, so it differs from the cloud's and from any other hub's: **each relay has its own cursor
  and pushed position** in `sync_state`.
- On the hub PC itself the same transport talks to `LanHub` in-process (the `fetch` calls it
  directly), so the hub PC syncs with its own relay like any other till.
- Each device runs **one engine per relay** (cloud, LAN), one round at a time per device (a lock
  in the sync service: the cloud round, then the LAN round). Rounds are serialised, so two
  ingests never race; they could not corrupt anything (each is one transaction and skips held ops),
  but one at a time keeps the deferred-replay accounting simple.
- Notifications: the hub sends a tiny `{head}` message on the channel when a batch arrives, which
  starts a round (the cloud WebSocket's role). No polling while connected; a reconnect attempt per
  round when not.

### 4. Who may use the hub, and why a lying hub is harmless

**The hub is untrusted for integrity, like the cloud relay.** Everything in ADR-026's threat model
holds on the LAN unchanged, because the bytes are the same envelopes and the client checks are the
same code: a hub (or anyone on the Wi-Fi) cannot forge, alter or reorder a device's ops; it can
withhold or delay them, which the tills already tolerate (and the cloud, when online, fills in).

What the hub checks (to keep junk out of its file and refuse removed devices early; not what tills
rely on):

- **Licence, offline.** Every request carries the licence file and a device proof, as on the cloud.
  The hub verifies the vendor signature (pure crypto, no network), that the device is listed, and
  the proof's signature and payload hash. It keeps the **newest licence revision it has seen** (its
  own, and any newer vendor-signed one a client presents) and refuses older revisions
  (`stale_revision`), so a device the vendor removed is refused as soon as any till that holds the
  new revision has talked to the hub. The TEST licence is accepted only by a TEST build.
- **Clocks.** A proof's two-minute window (ADR-022) assumes clocks set from the internet; offline,
  a phone and the PC can drift further. The hub does not apply the window: it refuses a proof nonce
  it has seen (kept per hub, bounded), and the DTLS session already prevents replay on the wire.
  A wrong clock still cannot do harm: ops dated more than 24 h ahead are refused by every till's
  ingest (ADR-025 §2a), and the licence screen's own clock checks are unchanged.
- **Lapsed licence**: pull works, push needs a writable licence (judged by the hub's clock, as the
  device judges its own; ADR-010). **Seats**: a seat is a listed device; with no listed key there
  is no valid proof, so no unlisted device can use the hub. Nothing is counted offline beyond that,
  and nothing needs to be.
- **Feature**: the same `cloud-sync` licence feature (one sync entitlement; the TEST licence has it
  implicitly), and the same app switch: LAN sync is offered only where cloud sync is.
- **Removed devices**: the hub refuses a key whose owner's removal notice it holds (its own
  verified notices, ADR-026 §"owner removal"), and serves every notice it holds with each pull page,
  so a till that only ever sees the LAN learns the removal and bounds that key itself. A removal
  bound in the licence (`removed`) is enforced by every till as on the cloud. Removing a device is
  still done through the cloud (the bound is the cloud's head of that device); offline removal is
  not part of this ADR.

### 5. Ops reach the cloud through any device that has internet (bridging)

The engine pushes only its own chain, and the cloud accepts a batch only from the device that wrote
it (`header.d` = the requester). So today a phone's sale made on the LAN reaches the cloud only when
that phone itself gets internet. To meet "nothing is lost" when only the PC has internet:

- **The bridge copies sealed envelopes as they are.** A device connected to both relays (normally
  the hub PC, which holds the LAN envelopes on disk) compares the two relays' heads per device and
  copies each missing batch, unchanged, from the relay that has it to the one that does not:
  LAN → cloud with a new authenticated cloud endpoint **`POST forward`**, cloud → LAN by reading the
  raw batches of a pull. The batch is still sealed and **signed by the device that wrote it**; the
  forwarder cannot change a byte, and every reader verifies that original signature. A relay that
  takes a forwarded batch applies exactly its push rules (tenant, key id, seq **and** hash
  continuity, the erased-ops record, removal); in addition the device named in the header must be in
  the licence the forwarder presents and not removed.
- **No duplicates.** A batch is the same bytes wherever it travels, and relays continue a chain only
  by seq and hash: the same range arriving twice is a duplicate (same range and last hash), and
  ingest skips ops it holds (same id and hash). An op is never re-sealed or re-signed by anyone but
  its author.
- **No forks.** Two different histories for one device are refused as `fork` by whichever relay sees
  the second, exactly as today; bridging does not make one possible, because nobody but the author
  can sign a range.
- **Batches line up across relays.** A relay never takes a batch that starts inside one it holds
  (`seq_overlap`). If a device cut its chain differently for each relay ("1–5" to the cloud,
  "4–6" to the hub), the bridge could not forward "4–6". So a device cuts its chain **once**: the
  engine records the cut points it pushed (`sync_local`, this device's own chain only, pruned below
  the lowest position every relay holds, capped) and pushes the same ranges to every relay. A batch
  the bridge still cannot place is skipped (never split, never re-sealed): that device delivers it
  itself on its next round with that relay. Bridging is an optimisation of delivery; correctness
  never depends on it.
- **Cursors across two relays.** Each relay has its own log, its own epoch, and its own cursor and
  pushed position on each device (`sync_state`, keyed by relay id). A relay that holds more of this
  device's chain than this device last sent (because a bridge forwarded it) acknowledges the higher
  seq, which the engine already accepts when its ledger holds those ops (ADR-025 §3). Ops seen from
  both relays are ingested once.
- **What `POST forward` adds to the cloud's threat model.** A licensed, writable till can now put a
  batch for **another** device on the relay. It cannot forge one (no key of that device: readers
  refuse it as `bad_signature`), but a hostile till could forward garbage under another device's
  header and so occupy that device's next range on the relay, after which the real device's push is
  a `fork`. This is a denial of service by a till that could already wipe or rekey the pharmacy's
  cloud copy (ADR-026, "a legitimate till turned hostile"), with the same recovery. A forwarded
  batch is attributed in the relay's log to the forwarder as well, for support.
- LAN5 touches the Worker (`routes.ts`, `core.ts`, `tenant.ts`) and the cloud transport, which the
  owner-removal work is changing; it is done last, small, and rebased on that work.

### 6. Status the owner sees

Minimal and non-technical: one line under Devices & sync, and a QR code on the hub.

- On the hub PC: **Local network: connected (2 devices)**, or **Local network: off**, with a
  switch and the QR code ("Scan this with each phone").
- On another device: **Local network: connected**, or **Local network: not connected** (and
  "Scan the code on the PC" when none is stored).

Nothing about WebRTC, ports or certificates is shown. A refusal (a code of another pharmacy, a
batch that does not verify) is said in a short line under the status. The header's sync dot is the
cloud's, unchanged for now (it reads "Offline, n changes waiting" while only the LAN is reachable,
which is true of the cloud); folding the LAN into it waits for the owner-removal work that is
changing that code.

## Tests

- **Hub rules** (`@dawa/sync`, Vitest): the `LanHub` against the engine's conformance tests (as
  `MemoryRelay` and the cloud core): chain by seq and hash, duplicates, gaps, overlaps, forks, own
  ops, epochs and `cursor_ahead`, licence revision, device proof, removed keys.
- **Two tills through the local relay with the cloud offline** (Node, real ledgers and engines, the
  real transport tunnelled to a real `LanHub`): both sell offline from the internet, sync on the
  LAN only, show the same stock; then the cloud comes back and everything reaches it once, through
  the bridge, with no duplicate and no fork; the cursors on both relays are right afterwards.
- **Adversarial**: a lying hub (tampered envelope, a batch re-sealed under another device's name,
  a withheld batch then a later one: `gap`, a replayed batch: no duplicate, a forged removal notice:
  ignored), a replayed request and a replayed op, a removed device (refused by the hub; its
  post-removal ops served by a lying hub are refused by the tills: `beyond_removal`).
- **Real WebRTC** (Playwright, Chromium): the Rust hub (test binary of the `lan-hub` crate) and a page
  that opens the channel from QR data alone; a wrong fingerprint is refused.
- `cargo test` of the `lan-hub` crate on Linux and on the Windows desktop job.

## Deviations from PLAN.md

- PLAN §3.4 `lan-hub` describes an HTTP/WebSocket hub, and PLAN's delivery table has phones use the
  PWA "served from the pharmacy's own desktop hub over the LAN". Neither works from a secure https
  PWA (above). The hub speaks WebRTC; the PWA stays served from `app.dawatill.app` and cached by its
  service worker.
- PLAN's "pairing key" in the hub QR is not needed: devices are paired with the pharmacy already
  (sync key, licence); the LAN QR only says where the hub is and pins its certificate.
- mDNS discovery is not done (a PWA cannot use it).

## Alternatives considered

- Chrome's Local Network Access exemption over plain HTTP: Chrome only, needs a permission, an
  `http:` CSP, and does not exist in Safari.
- WebRTC with a two-way QR exchange (the PC reads the phone's answer with a webcam): most pharmacy
  PCs have no webcam; the one-way ICE-lite method needs no answer at all.
- A Node sidecar for the hub: a second runtime to ship and update; the Rust part is small and the
  rules run in the webview the app already has.
- Re-sealing other devices' ops on the bridge with the bridge's signature: readers would have to
  trust the bridge for other devices' ops, which breaks "one till cannot forge another's ops".

## Consequences

- With the PC on, the tills stay in step with no internet; when the internet returns, everything
  reaches the cloud once, through whichever device has it.
- A phone that is on the LAN keeps a second cursor; nothing else in the engine changes.
- The desktop app opens one UDP port on the local network; Windows asks the owner to allow it the
  first time (RUNBOOK).
- The `[VALIDATE]` items above decide whether we tell iPhone owners the LAN works. If iPhone Safari
  does not connect, iPhones keep cloud sync only, and the status says "Local network is not
  available on this phone".
