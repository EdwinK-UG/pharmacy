# ADR-027: Sync with no internet (the Windows app as the pharmacy's local relay)

- **Status:** Proposed (LAN1: this ADR; LAN2: the hub; LAN3: the LAN transport; LAN4: the app,
  pairing and status; LAN5: the hub proxies a till's own cloud pushes, and the cloud's v2 request
  binding).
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
availability only (ADR-026). What is missing is a relay that lives on the pharmacy's own network, and
a way for a phone's PWA to reach it. When the internet comes back, each device sends its own changes
to the cloud as today; a phone that never gets internet itself can send them through the hub PC
(§5, a proxy of that phone's own requests).

## What a phone's PWA can and cannot do on a LAN (verified)

The PWA is served over https from `app.dawatill.app`. Checked in this repository's container with
Chromium 158 (headless, Linux) through Playwright, from an https page that the browser treats as
public (`--ip-address-space-overrides`), against servers on a non-loopback address marked `local`.
`e2e-lan/probe.spec.ts` re-runs the WebRTC part in CI (from LAN2).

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
installed Home Screen app, Android Chrome, the Windows WebView2 of another PC, a hotspot with no
data, and the iPhone itself as the hotspot. **The results are a merge gate for LAN2**: they are
recorded in RUNBOOK §16 (and summarised here) before the hub's code is merged. The probe's DTLS is
`str0m` 0.26 with its pure-Rust `rust-crypto` backend (`dimpl`, ECDSA P-256 certificates); the same
stack ran the Chromium check above.

**Not verified here, to be checked on real devices before we promise it (`[VALIDATE]`):** Android
Chrome on a phone; iPhone Safari (WebKit also uses libwebrtc, and the method needs nothing Safari
lacks, but no WebKit browser is in this container; older WebKit filtered host candidates without
camera permission); the Windows WebView2 of another PC; a real hotspot with no data; the iPhone as
the hotspot (the PC at 172.20.10.x); Android with "no internet" Wi-Fi and mobile data on (the system
may prefer cellular; libwebrtc normally still gathers on Wi-Fi); whether an iPhone Home Screen app
gets a Local Network prompt; Windows Firewall for the hub's UDP port. Chrome plans to
put WebRTC under Local Network Access too; it would then ask the owner once ("allow access to
devices on your local network"), which the app explains when it happens.

## Decision

### 1. The hub: the Windows app is the pharmacy's local relay

- Any Windows app (Tauri) can be the hub; the owner turns it on under **Devices & sync → Local
  network** (one per pharmacy is the norm; two hubs are simply two relays). It runs while the app is
  open, which on the pharmacy's PC is all day. **There is no hub without a PC:** two phones alone
  sync through the cloud only (ADR-025 §5's phone-to-phone idea stays future work).
- **Split.** A thin Rust crate (`apps/desktop/lan-hub`, no Tauri dependency, tested on Linux and
  Windows CI) terminates WebRTC on one UDP port (default 47820, the next three if taken): `str0m`
  0.26 with pure-Rust crypto (`rust-crypto`: no OpenSSL to build on Windows), ICE-lite, a DTLS
  server with a long-lived certificate in the app's data folder, SCTP data channels. It only moves
  messages between each till and the webview. **The relay's rules run in TypeScript** in the hub
  PC's webview (`@dawa/sync` `LanHub`): unit-tested in Node, and verifying licences, device proofs
  and removal notices with `@dawa/licensing` as the Worker does.
- **Its own file.** The hub keeps the sealed batches (the exact `DWS1` envelopes of ADR-026, which it
  never opens) in its own SQLite file next to the ledger, never in the ledger: the ledger stays the
  only copy of a device's ops (ADR-025 §3). **Losing the hub file loses nothing**: tills push again
  from their ledgers. The facts that must survive the file are kept **outside it**, in the hub PC's
  ledger `sync_local` (device-local, never synced): the newest licence revision seen and its bytes,
  the verified removal notices, and the record of erased ops (§4).
- **The same rules as the cloud relay**, on the same envelope, for what the tills need: one log in
  acceptance order with cursors `<epoch>:<n>` (a new epoch whenever the file is new or emptied), a
  device's chain continued only by seq **and** hash (`seq_gap`, `seq_overlap` with
  `high`/`highHash`, `fork`), a duplicate only when the range and its last hash match, own batches
  left out of a pull unless `own=` asks, `held` for the overlap check, `heads`, the pharmacy's key id
  only (`wrong_key`), the cloud's batch and page size limits. A device may push only its own batches
  (`wrong_device`): the hub never takes another device's batch.
- **Not on the hub** (the till's transport has them for the cloud; they are switched off for a LAN
  relay so nothing calls them and fails as a 404): blobs and snapshots, head beacons
  (`checkHeads`), WebSocket tickets (`subscribe` uses the channel's own head notice instead),
  pairing tokens and `licence` fetches, `POST revision`, `removal`, `removal/ask`, `removal/status`,
  compaction, wipe, rekey. **Removal, wipe, rekey and compaction never go over the LAN.**
- **Resource bounds.** In the Rust layer: at most 16 tills connected or connecting, at most 8 new
  sessions (DTLS handshakes) a second, one that has not opened its channel within 15 s dropped,
  64 KB per channel message, 4 MB/s per till averaged over two seconds (over it, the till is dropped
  and reconnects), 16 MB queued towards one till. In `LanHub`: 4 MB per reassembled request (as the
  cloud's pull page), the cloud's batch and page caps, 240 requests a minute per device and 1,200 for
  the hub (after a new epoch every till pushes its whole chain again: the per-device rate paces it),
  and **512 MB of stored batches**. **A device's share** is the cap divided by the devices the
  licence lists (at least 64 MB): a device past its share gets `quota_exceeded` and syncs through
  the cloud, without blocking the others, so one till cannot fill the hub. (With more than eight
  listed devices the 64 MB minimum shares add up to more than the cap; the full-hub rollover below
  covers that.) **When the hub as a whole
  is full** it starts a new, empty epoch instead of refusing (copying the old batches would fill it
  again), so the tills do not get stuck with no internet to fall back on; each pushes its own chain
  again. **A loop guard**, for full-hub rollovers only: if the hub fills again within an hour of its
  last full-hub rollover, it stops taking batches and says "Local network full" (the tills sync
  through the cloud, and the owner can start the local network afresh); a pharmacy whose history
  really exceeds the cap therefore does not roll over forever. **An erasure always purges at once,
  whatever the guard says** (M8): the guarantee is that the erased data is gone; erasure rollovers
  are not counted by the guard. A rollover loses nothing (every op is in its author's ledger, and those
  already ingested in the hub PC's), but a device away at that moment takes its LAN-only ops with
  it until it returns, and the hub's own fork evidence goes with the old file. Only a valid ICE check for this hub's username and password starts a session at all.

### 2. Discovery and pairing: a signed QR code on the hub, no mDNS

The hub shows **one QR code** (and "Copy the link" for another PC with no camera):

```
https://app.dawatill.app/?lan#v=1&l=<licenceId>&k=<kid>&h=<hub deviceId>&a=<ip:port>[,…]&u=<ice ufrag>&p=<ice pwd>&f=<sha-256 fingerprint, base64url>&t=<issued at>&s=<signature>
```

- Only the `?lan` flag is in the query; the rest is in the fragment, which browsers never send.
- **Signed by the hub PC's device key** (`s`: Ed25519 over a canonical text of every other field,
  purpose `dawa-lan-link-v1`). Anyone can type a link, so a device accepts one only when `l` and
  `k` are its own licence and sync key id, `h` is a device its licence lists, the signature verifies
  against `h`'s listed key, and `h` is not removed (no licence bound, no verified notice). The link
  carries no secret: not the sync key, not a pairing token. It connects devices that are already the
  pharmacy's (joined with the ADR-025 §6 code, licensed); joining with no internet stays impossible
  (the vendor signs the seat).
- `t` (when the link was made) decides between two links of the same hub: a device keeps the newest
  (the hub's addresses changed). Links do not expire: they carry no secret, and removal revokes them.
- **When the hub PC is removed or retired**, tills refuse its link and drop its stored record, and
  the hub stops serving (and turns itself off) when it sees its own notice or a revision without it.
  A LAN-only till learns of that from the hub itself, the cloud or a newer licence; a removed hub
  that never serves its own notice is used by a LAN-only till until the till hears it otherwise.
- A device that accepts a link keeps the hub record in device-local storage and connects by itself
  on every round. Its addresses are the hub PC's private IPv4 addresses: 10/8, 172.16/12,
  192.168/16 and carrier-grade 100.64/10 (some hotspots hand those out), at most four.
- **The answer the till writes** for the hub: `a=ice-lite`, `a=setup:passive` (the browser is the
  DTLS client, the hub the server), the offer's `mid` and BUNDLE group, the hub's ICE username and
  password, `a=fingerprint:sha-256 <f>`, `a=sctp-port:5000`, `a=max-message-size:262144`, and one
  host candidate per address tried (an IP literal: nothing has to resolve `.local`).
- **The pin.** The browser refuses the session unless the hub's DTLS certificate matches `f`, so
  nobody on the Wi-Fi can pose as the hub of a genuine link. The hub cannot authenticate the
  browser's certificate (it gets no answer from it), so it accepts any: a till is authenticated by
  its device proof on every request (§4).

### 2a. Which networks work, and what the owner does when one does not

Every till talks only to the hub PC, never to another phone, so what matters is whether a phone can
reach the PC:

| Setup | Expected | If it does not work |
|---|---|---|
| PC and phones on the pharmacy's router or MiFi | Works, unless the router isolates its Wi-Fi clients ("AP isolation", "client isolation", common on guest networks, some MiFi and carrier hotspot defaults) | Turn client isolation off in the router's settings, or use the main (not guest) network, or connect the PC to the router by cable (isolation is usually Wi-Fi to Wi-Fi), or make the PC the hotspot |
| **The PC is the hotspot** (Windows "Mobile hotspot") | Works whatever the isolation setting: the PC is the access point | `[VALIDATE]` Windows may refuse to start Mobile hotspot with no connection to share; then use a router or a phone hotspot |
| A phone is the hotspot; the PC and other phones join it | The hotspot phone reaches the PC (it is its gateway). Other phones reach the PC unless the hotspot isolates clients | `[VALIDATE]` per phone, the iPhone in particular; otherwise make the PC the hotspot |
| Windows treats the network as **Public** (common for hotspots, and a re-created hotspot may come back as a new Public network) | Windows Firewall would block the hub's incoming UDP | **When the owner turns the hub on and the rule is missing, the app says in one line why, then Windows asks once (UAC) to add an inbound rule: this program only, the hub's UDP ports (47820–47823), from the local subnet, on every profile.** The `netsh` text is fixed; its only value is the program's own path (checked to be absolute and to hold no quote), and `netsh` and PowerShell run from the Windows system folder by full path (never by bare name, which an elevated run would look up in user-writable places). One prompt at a time. Declined: the hub runs, and the card says phones may not reach it on some networks, with "Try again" (not before a few seconds, and never by itself); a failed `netsh` is said apart. A rule that blocks the program (for example after "Cancel" on Windows' own prompt) is found (the enabled inbound rules for the program, read through PowerShell's NetSecurity cmdlets, whose actions are not translated; the program's path reaches PowerShell only in an environment variable, never as script text; where that cannot be read, our rule is looked up by name with `netsh`, and where neither can tell, the owner is asked as for a missing rule) and said ("Windows is blocking phones. Allow DawaTill in Windows Firewall."), with no prompt. The installer cannot add the rule: it installs per user, without elevation. **The rule stays after uninstalling**: it names this program's path only, so it lets nothing else in; it can be removed in Windows Defender Firewall's advanced settings. `[VALIDATE]` on a real hotspot that is re-created |

**On an untrusted network** (a café Wi-Fi) the open port is acceptable under these conditions, which
the hub keeps: it listens only while the hub switch is on; any packet that is not a STUN check
authenticated with this hub's username and password (or part of a session one started) is dropped
silently, with no error response, so the port reveals nothing; the parsing before authentication
(the STUN header, in the hub crate and str0m) is the only exposure and is fuzzed in `cargo test`.
Someone who holds a shared link can complete ICE and DTLS, but needs a listed device key for anything
else, and is rate-capped. The hub turns itself off when the PC joins a **different network** than
the one it was turned on for, and says why until the owner turns it on again. A network is told by
its **default gateway**: the gateway's address and, when both the start and now know it, its
hardware (MAC) address (IP Helper), **not** by the PC's own address: a new DHCP address on the same
network keeps the hub on (the status shows the new address, and phones need the code again). A
gateway whose hardware address is hidden (some phone hotspots) or missing from the neighbour table
is told by its address alone, so the check never turns the hub off on an unknown; what was unknown
at the start (no network yet, or the hardware address) is recorded once known and compared from
then on; a hotspot that
comes back with a new random hardware address turns it off (the safe direction: the owner turns it
on again). The Windows network profile name was left out: the gateway is enough, with no COM.

**The hub's identity** (ICE username and password, DTLS certificate) is kept in the app's data
folder, readable by that Windows user only, so the code tills scanned survives restarts. It belongs
to one pharmacy and sync key (#130 review N4): a new licence or key gets a new identity, so a device
removed for leaking the code (followed by a rekey) cannot even complete ICE with the hub any more,
and the tills scan the new code; a running hub asked to serve another scope restarts with the new
identity. An identity file that does not say its scope (from before this) is replaced: one re-scan
after the update (sync was not in production yet). The file is readable by its user only (set on
every write and load) and replaced atomically (a temporary file, synced, then renamed).

**Telling "no hub" from "hub unreachable".** A phone with no stored hub shows "Local network: off"
and "Scan the code on the PC". With one it shows "not connected" when the hub does not answer; the
probe (above) then tells isolation and the firewall ("FAIL … checking → failed" on every address)
apart from a PC that is off.

**Address changes.** MiFi leases are short. The hub shows its address under the status, and the
turn-on flow suggests reserving the PC's address on the router (RUNBOOK). A phone tries every
address it stored; when the PC's address changed, the hub's status says so and the phones need the
code again (a paced scan of nearby addresses was considered and left out: it would be slow and look
like a port scan).

**Sleep and throttling.** The relay's rules run in the webview. Tauri's `backgroundThrottling` is
not supported on Windows, so the app window's WebView2 arguments add Chromium's
`--disable-background-timer-throttling --disable-renderer-backgrounding
--disable-backgrounding-occluded-windows` (after wry's defaults). WebView2 cannot change them at
run time, so they apply to the app at all times, hub or not; the till app is meant to stay
responsive anyway. While the hub is on, the page also holds a Web Lock (Chromium does not freeze a
page that holds one), and the app keeps the system awake (`SetThreadExecutionState(ES_CONTINUOUS |
ES_SYSTEM_REQUIRED)` on a thread of its own for as long as the hub runs; the screen may sleep). If
Windows sleeps anyway (lid closed), the hub is simply off until it wakes.

**Restore and reinstall.** The hub record is device-local, so a restored or reinstalled device knows
no hub until it scans again. It catches up its own chain from each relay it knows before it writes
(the engine pulls first, ADR-025 §3). If the hub holds more of its chain than it got back from the
cloud, its next LAN push is refused as `fork` and **the fork block is raised** for the owner, as on
the cloud; it is never skipped.

### 3. Transport: the cloud transport over the data channel

- **The till's client is `CloudSyncTransport`**, created with `baseUrl`
  `https://lan-<hub deviceId>.dawatill.invalid` and a `fetch` that carries each request over the
  data channel. Every client check therefore applies on the LAN as on the cloud: AES-GCM over header
  and body, the author's batch signature against the licence, chain ends, removal bounds and
  verified notices, `cursor_ahead` → `reset`, the overlap check through `held`, `seq_gap`/`fork`.
  Its `relayId` is `sha256(origin | licence | kid)` as always, so it differs from the cloud's and
  any other hub's: **each relay has its own cursor and pushed position** in `sync_state`.
- **Two transport options**, both small: the request binding and proof purpose are supplied by the
  caller (§4: the LAN signs v2 with the hub's relay id and the channel's challenge), and the
  features of §1 "Not on the hub" are off for a LAN relay.
- **Framing.** A request or answer is `u32 head length | head JSON | body`, cut into frames of at
  most 16 KB (`kind u8 | request id u32 | last u8 | data`). Request ids number the requests on one
  channel; at most 8 may be unanswered; a reassembled message is at most 4 MB; a request still in
  flight when the channel drops fails at once (the engine reports "not connected" and the next
  round starts again; nothing is half-applied, since the cursor moves only with an applied page).
  The hub sends two more kinds: the **challenge** when the channel opens (§4), and a **new head**
  notice when a batch arrives, which starts a round on the till.
- On the hub PC itself the same transport talks to `LanHub` through an in-memory channel.
- **One engine per relay, independent rounds.** A device runs a cloud engine and a LAN engine on the
  same ledger. They do **not** share a round lock: a cloud round retrying on a MiFi with no data must
  not hold the LAN round back. Each ingest is one database transaction that skips ops already held,
  positions are per relay, and the deferred replay is the ledger's own (`replay_due`). Transactions do
  not interleave by luck: the database layer runs one at a time on the one connection (`@dawa/db`'s
  driver holds a mutex for each transaction, in the browser over OPFS SQLite in its worker and in the
  desktop shell over the Rust connection). Each LAN request times out after 10 s and a LAN round
  after 60 s.
- **A LAN `reset` does not discard the projection checkpoint.** A new hub epoch (a new file, an
  erasure, a full hub) re-serves ops the till already holds, which ingest skips; an op that sorts
  before the checkpoint drops it anyway (the equivalence rule, ADR-025 §7). Only the cloud's
  `reset` (a compaction) keeps discarding it.

### 4. Who may use the hub, and why a lying hub is harmless

**The hub is untrusted for integrity, like the cloud relay.** The bytes are the same envelopes and
the client checks are the same code: a hub (or anyone on the Wi-Fi) cannot forge, alter or reorder a
device's ops; it can withhold or delay them. What the hub checks keeps junk out of its file and
removed devices out of the tills' view; tills do not rely on it.

**Request proofs, v2: a challenge per channel and the relay's identity (no nonce store).** The
cloud's v1 binding covers method, path, query and body only, so a proof made for one relay could be
replayed at another with the same paths. LAN requests use a new binding and purpose:

```
purpose  dawa-lan-v1
bind     sha256("dawa-sync-req-v2\n" relayId \n challenge \n METHOD \n path?query \n sha256(body))
```

- The hub sends a fresh random **challenge** (16 bytes) when a channel opens; every proof on that
  channel binds it. A proof is useless on another channel, at another hub and at the cloud; nothing
  needs to be remembered, and no clock is needed (offline clocks drift). There is **no nonce
  store**. Replay within a channel is not possible from outside it (DTLS), and the hub replaying a
  till's request to itself gains nothing.
- The hub accepts **only** v2 with its own relay id and the channel's challenge.
- **The cloud moves to v2 too** (LAN5, after the owner-removal work): `purpose dawa-sync-v2`, the
  same binding with the cloud's relay id and `-` for the challenge. The **Worker derives its relay id
  from a configured canonical origin** (`SYNC_CANONICAL_ORIGIN`: `https://reader.dawatill.app`, or
  the staging one), the licence id and the request's key id, **never from `request.url`** (a route
  or alias hostname would otherwise fail every proof). It accepts v1 or v2 until a minimum app
  version (a date in the Worker's settings), then v2 only. Accepting v1 meanwhile is safe: LAN
  proofs are v2 with a hub's relay id and a challenge, so they never match a cloud binding, and only
  older cloud clients, which never talk to a hub, sign v1. Tested with the staging origin.

**Licence, offline.** Every request carries the licence file. The hub verifies the vendor signature
(pure crypto), that the licence is this pharmacy's and includes sync (`cloud-sync`; the TEST licence
only in a TEST build), that the device is listed, and the proof.

- **The newest revision.** The hub keeps the newest revision any till showed it, **outside its
  file** (`sync_local`), and refuses older ones, so a device the vendor dropped is refused as soon as
  any till that holds the new revision has talked to the hub. The same number with different bytes
  is `revision_conflict` (ADR-026). The hub **serves the newest licence it holds** with every pull
  page (`licence`), and a LAN-only till installs it when it verifies (the cloud's "fetch the newer
  revision" path, offline).
- **Lapsed licence:** pull works, push needs a writable licence, judged by the hub's clock. A wrong
  clock on the hub PC can therefore let a lapsed till push, or refuse a paid one, while offline:
  accepted (the till judges its own licence by its own clock too, ADR-010, and the cloud judges again
  when it is reached). **Seats** are the listed devices; nothing else is counted offline.

**Removed devices (M1, M5).** A removal notice carries no proof that the cloud accepted its bound:
any writable till can sign one offline, with any `lastSeq`, for a device that joined after it. On
the cloud that is harmless (the relay takes a notice only at its own head, in the push
transaction); on the LAN nothing checks the bound. So **notices learned on the LAN are scoped to
the LAN, and provisional**:

- **On a till, two kinds of notice, stored apart.**
  - *Global* notices (`sync_local`, as today) come only from a **direct** answer of the cloud (a
    pull's `removals`, or a `device_removed` answer to a request the till itself sent to the cloud,
    not through the proxy) or from bounds in a vendor-signed licence (`removed`). They bound that key
    on every relay.
  - *LAN* notices are the ones a LAN relay serves. They bound that key **only on that LAN relay**,
    and live in that LAN transport's memory and beside the hub record (device-local storage, outside
    the ledger: `sync_local` travels in backups, so a LAN notice kept there would come back after a
    restore). The LAN transport is built **without** the `onNotices` hook (only the cloud transport
    saves to the global set), and with `replaceNotices`. It is given the global notices as
    `savedNotices`, read-only: they are fixed bounds that no page replaces, so a hub cannot lift a
    global bound by leaving it out.
  - **LAN notices are not sticky** (M7): the hub serves its complete current set with every pull
    page and every `device_removed`, and a till **replaces** its LAN set for that relay with what it
    received, never only adds to it. So when the hub drops a notice the cloud denied, every till
    drops it too and ingests the device's batches again. The hub always sends its set, empty
    included; a page **without** a set means "no change", not "none".
  - **A till presents its global notices before it pulls** (M9). A till can hold a global notice the
    hub lacks (it learned it from the cloud while the hub PC was offline); the hub would keep serving
    that device's batches past the bound, and the till's fixed bound would refuse them at the same
    cursor every round. So at the start of every LAN pull the till `POST`s each global notice the
    hub's last served set lacks (all of them before its first page; each at most once a minute,
    within the hub's limit of 10 a minute). The hub applies it at once (drops what it holds past the
    bound), so the pull goes through. If the hub does not take it and serves past the bound, the
    till shows "The local network did not take a removal" as a LAN status, not a sync block, and
    keeps syncing through the cloud. (Licence bounds need no such step: every request carries the
    till's licence, and the hub's revision mark rises with it.) (The cloud's "a relay that stops serving one
    cannot lift its bound" protection does not apply on the LAN: LAN notices only bound the LAN, a
    hub can withhold anyway, and real removals arrive as global notices.)
  - A LAN notice becomes global only when the same notice is seen **directly** from the cloud, or the
    licence carries the bound. The hub's "final" label on a served notice never promotes it.
  - **Only global notices are read** by everything else that cares about removals: the self-lock,
    `othersStaying()` (never retire when last), `heldBeyondRemoval`, the Devices screen and the
    removal dialog. A forged LAN notice cannot make a till think it is the last device, or show a
    removal on the Devices screen.
- **A till never locks itself on the LAN's word** (M6). The hub PC is usually the pharmacy's oldest
  device, so it can sign a valid notice for any phone at any `lastSeq`. A `device_removed` that comes
  from a LAN relay, or **through the proxy** (§5), means only "refused on this LAN" or "not
  delivered": the till keeps selling, shows at most "This device may have been removed. Connect to
  the internet to check.", and checks directly with the cloud when it can. It locks only on a direct
  cloud answer or a licence that drops it.
- **On the hub, provisional.** The hub's sources are the `removed` bounds of the newest licence
  (final) and notices that tills present (`POST notices`, verified with `verifyRemovalNotice`
  against its newest licence, kept outside its file, at most one per device and key, the endpoint
  rate-limited to 10 a minute per device). A presented notice is provisional: when the hub PC reaches
  the cloud it asks `removal/status` for that device; if the cloud has the same notice it becomes
  final, if the cloud says the device is not removed the hub **drops** it (and serves the device
  again; batches it dropped are pushed again by their author), and the drop is kept so the same
  notice is not taken back. An answer of "asked" or "waiting" leaves it provisional. The hub PC's
  own global notices (seen by its own cloud engine) go to its `LanHub` as **final**.
- **What a hostile till can do with it** (threat model): sign a low-bound notice for a younger
  device and present it, so the hub refuses that device and LAN tills ignore its later ops **on the
  LAN** until the hub PC reaches the cloud. The cloud copy, every till's cloud sync and every
  ledger are untouched. This is a LAN-only denial of service, within ADR-026's powers of a hostile
  writable till.
  - **It can keep it up** (re-review note): a denied notice is never taken again, but a listed
    writable till can sign a fresh one (a new `at`, so a new signature) after each denial, at up to
    10 a minute, so its target stays refused on the LAN while the hostile till stays listed and
    the hub PC keeps meeting new notices. The hub holds at most the four lowest provisional bounds
    per device, and the hub PC asks the cloud `removal/status` on every online round while any
    is provisional, so each one lasts until the next online round. Offline, it lasts until the
    hub PC is online again. The remedy is the usual one for a hostile device: remove it
    (ADR-026), after which its notices no longer verify.
  - **Accepted LAN-only denials for someone holding the code** (it carries the hub's ICE
    password): signed checks sent from a spoofed till address start sessions that never finish
    DTLS. At a cap, the oldest such session older than 2 s makes room, so a real till gets in, but
    a till whose DTLS takes longer than that under such an attack (a lost flight on a weak hotspot)
    can be displaced, and spoofed checks can use up the hub's 8 new sessions a second. Cloud sync
    and every ledger are untouched. The code is kept to the shop's own devices (it is shown on the
    PC, never posted), and tills sit on the same Wi-Fi as the PC.

With a notice or bound in force, the hub:

- it refuses that key's requests (`device_removed`, with the notice) and any push past the bound;
- **it drops every batch it holds of that key that reaches past the bound** (a batch straddling the
  bound goes whole, as tills refuse it whole) and rewrites that device's head, so no till's LAN
  pull ever stops at a batch it would refuse (`beyond_removal`);
- it serves every notice it holds with every pull page (marked provisional or final), so a
  LAN-only till learns the removal and enforces it on the LAN.
- **A removed device's LAN-only ops past its cloud bound are lost**, exactly as the owner already
  accepted for the cloud: "sales it never sent are lost". Removing a device does not need the LAN
  first. The remover's ledger may hold LAN-only ops of that device past the cloud's head, which
  ADR-026's check (refuse a cloud head below what this ledger holds) would refuse: the dialog then
  says so ("Its last N changes reached this PC over the local network but never the cloud. They
  will not be kept.") and, once the owner confirms, the notice is signed at the cloud's head. Tills
  that had already ingested those ops keep them (the ledger is append-only) and show ADR-026's
  "changes made after it was removed" warning (`heldBeyondRemoval`), as for ops a relay let past a
  bound.

**Erasure (M2).** A patient erasure must not stay readable in the hub's file, and a lagging till
must not bring the original back:

- When the hub PC's ledger ingests a `patient.erased` op it has not seen before, **the hub starts a
  new epoch, always and at once** (the full-hub loop guard does not apply, M8; several erasures in
  an hour each purge; erasures are rare owner actions, each a signed op, and each rollover costs
  one copy of a file under the cap plus one fresh pull per till, so their rate needs no guard): a new file **seeded with the old file's batches that cover no recorded erased seq**,
  copied byte for byte in log order. A device's chain is copied from genesis up to (not including)
  its first batch that covers an erased seq; the rest of that chain is dropped, and its author pushes
  it again, scrubbed. The original ciphertext is gone from the file at once, and the erase op
  itself, if it was pushed to the hub, stays, so a LAN-only device that has not ingested the
  erasure can still pull it, scrub its copy and push again (instead of being stuck behind
  `erased_op` until it reaches the cloud). This is the hub copying its own file, not bridging. If
  the erase op never reached the hub (the eraser is not on the LAN; the hub PC learned it from the
  cloud), a LAN-only device that holds the original stays refused with `erased_op` on the LAN and
  says "Waiting for the internet to finish a patient erasure" until it reaches the cloud; nothing is
  lost. Tills see `cursor_ahead` and pull from the start; ingest skips what they hold.
- The hub keeps a **record of erased ops** (device and seq ranges, never content) **outside its
  file**, merged as the Worker keeps it, never dropped, and refuses a batch that covers a recorded
  seq without marking it scrubbed (`sc`) with `409 erased_op`, as the Worker does. The record is
  built from the hub PC's own ledger (the ops its erasures list).
- Like the cloud's `sc`, the mark is the sending till's word: a hostile till holding the original can
  still mark and upload it. The case that matters for the record of processing, an honest till that
  has not ingested the erasure yet, is refused.
- Cloud base segments (after a compaction) never reach the hub: the hub only ever receives a device's
  own pushes.

**What "connected" means (equivocation).** A hub is a writable till of the pharmacy: it can serve
tills A and B different histories of its own device, or withhold a device's batches from one till.
The LAN cannot detect that on its own; the conflict surfaces as a `fork` when both histories meet
(at the cloud, or at another till), as for any device. So the LAN status never says "synced": it says
"**Local network: connected**", meaning "in step with the hub". After each round a till compares
each relay's `heads` (the hub's, and the cloud's, which it reads **directly** only, never through the
proxy) **with its own ledger**: for every device whose head seq the ledger holds, the head hash must
equal the ledger's op at that seq; a mismatch is reported as a fork, like a beacon `fork` (ADR-026).
That catches a relay whose heads disagree with what this till holds. It does **not** catch a hub
that serves different tills different histories consistently (each till's view agrees with itself);
that surfaces only when the histories meet.

### 5. The hub proxies a till's own cloud pushes (LAN5)

When only the hub PC has internet, a phone's changes reach the cloud through the hub, without
bridging: **each device still pushes only its own chain, signed by itself**, and the hub proxies the
phone's own cloud requests. The phone runs its normal cloud engine (same `baseUrl`, same `relayId`)
with a `fetch` that, when the cloud is unreachable directly and the hub is connected, sends the
request over the channel; the hub makes the HTTPS call. Rules:

- **P1. Push only, never pull.** A proxying hub could answer a pull with a page that leaves batches
  out under a genuine cursor (it knows the real epoch and head), which the phone would commit for the
  cloud. So only the device's own `push`, `held`, and the empty push used for its acknowledgement
  are proxied; pulls stay on the LAN relay, which the hub may lie about anyway.
- **P2. Proxied acks are provisional.** The cloud's push answers are not signed, so a hub could say
  "accepted up to N" without sending anything. The engine keeps a **confirmed** pushed position per
  relay apart from the provisional one; on the next **direct** contact with the cloud it asks with an
  empty push and pushes again from the cloud's real head. "Waiting" counts use the confirmed one.
- **Proxied refusals are provisional too.** The hub can fabricate any answer to a proxied `push` or
  `held`: `409 fork` (or an old own batch from `held`, so the hash check says fork), `wrong_key`,
  `erased_op`, `removal_bound`, `device_paused`, a gap. Any conflict or block that comes back through
  the proxy means only "not delivered": the till shows nothing, and retries **directly** when it
  can; a block is shown only once a direct round confirms it. A 423 `device_removed` through the
  proxy never locks the till nor becomes a global notice (M6, §4).
- **P3. Holding back.** A proxied request carries the phone's single-use, two-minute cloud proof:
  the hub can send it once, late, or not at all. Availability only; P2 covers "not at all".
- **P4. No open proxy, no tenant mixing.** The hub sends only to its own configured cloud origin
  (never a URL the phone supplies); only the paths `push` and `held` (and nothing licence-less:
  never `pull`, `ws`, `licence`, `revision`, `pairing*`, `removal*`, `wipe`, `compact*`, `blob*`);
  only when the request's licence id and key id are the hub's own pharmacy's; only on a channel
  that passed the challenge; and it **adds no credentials of its own**. The cloud then decides the
  tenant from the phone's own licence and proof, which the hub cannot change (the proof binds the
  body). Every proxied request comes from the hub's IP: the Worker's per-IP limit applies only to
  licence-less calls, none of which are proxied.
- **P5. What the hub sees.** TLS to the cloud ends at the hub: it sees the phone's licence file,
  proofs and sealed envelopes, exactly what it sees as a LAN relay. It cannot read the ops.
- Cross-relay forks: if a device's chain differs between the hub and the cloud (a restore that knew
  only one of them), the relay that holds the other history refuses the push as `fork` and the
  block is raised (§2a, restore).

Forwarding other devices' batches (`POST forward`) was rejected: the relay cannot check the author's
signature inside the ciphertext, so a junk forward would stop every till's cloud pull (review M3),
and it needed cut-point coordination between relays and causal ordering. It can be a later ADR if
field data shows phones that never get online near an online PC.

- **A cloud rekey restarts the local network under the new key** (#128 review N14). A key change
  (ADR-026, key handoff) is taken only from the cloud; saving the new key restarts sync, the LAN
  service with it (SyncProvider). The hub file records the key id its batches are sealed under: a
  hub started under another key starts a new, empty epoch before serving (under the hub's lock),
  and each till sends its own chain again. The hub gets a new identity under the new key (§2a,
  #130 N4), so each device scans the PC's new code: a code under a key id it handed off from is
  refused with "scan the code on the PC again"; a device that did not follow the handoff is refused
  ("another sync key") and pairs again.
- **Proxied pushes are counted, not hidden.** A till's status says how many of its waiting changes
  went through the hub PC ("sent through the PC"); they stay counted as waiting until a direct
  round. A hub refusing a push while it rolls over answers `busy` (retried).

### 6. Status the owner sees

Minimal and non-technical: one line under Devices & sync, and a QR code on the hub.

- On the hub PC: **Local network: connected (2 devices)**, or **Local network: off**, with a
  switch, the QR code ("Scan this with each phone") and the PC's address.
- On another device: **Local network: connected**, or **Local network: not connected** (and
  "Scan the code on the PC" when none is stored).

"Connected" means in step with the hub, never "synced" (§4). Nothing about WebRTC, ports or
certificates is shown. A refusal (a code of another pharmacy, a batch that does not verify) is said
in a short line under the status. The header's sync dot stays the cloud's for now ("Offline, n
changes waiting" is true of the cloud while only the LAN is reachable); folding the LAN into it waits
for the owner-removal work that is changing that code.

## Tests

- **Hub rules** (`@dawa/sync`, Vitest): chain by seq and hash, duplicates, gaps, overlaps, forks,
  own ops, epochs and `cursor_ahead`; licence revision (kept outside the file, `revision_conflict`),
  v2 proofs (a proof from another channel, another hub or v1 refused), removed keys.
- **M1**: a bound learned after the hub holds batches past it (dropped; no till's pull stops); a
  notice presented by a till; the newest licence served.
- **M5**: a forged low-bound notice presented by a till, and the same signed by the hub: no till's
  cloud pull stops (the notice is never global), and the hub drops it when the cloud denies it.
- **M6**: a `device_removed` signed by the hub PC's key, on the LAN and through the proxy: the phone
  does not lock and saves no global notice.
- **M7**: a forged notice served, then denied by the cloud and dropped by the hub: every till's LAN
  pull continues and the device's batches are ingested.
- **M8**: two erasures within the hour: each purges.
- **M9**: a till holding a global notice the hub lacks: its LAN pull does not stop, and the hub has
  dropped the batches past the bound after the `POST`; a hub that does not take it gives the LAN
  status, and the cloud sync is untouched.
- **M2**: an erasure on the LAN, then a reset (the original is gone from the file; batches that
  cover no erased op are kept, the erase op among them; an unmarked re-push refused with
  `erased_op`; the record survives a new file).
- **Full hub**: a device past its share refused; a new, empty epoch, and the tills push again; the
  loop guard (two full-hub rollovers within the hour; erasures not counted).
- **Heads**: a relay head that disagrees with the till's ledger reported as a fork.
- **Two tills through the local relay with the cloud offline** (Node, real ledgers, engines and
  transport over channels to a real `LanHub`), and through the real Rust hub in a browser
  (Playwright: the app on two pages, the Rust hub on standard input and output in front of
  `LanHub`).
- **Adversarial**: a lying hub (tampered, relabelled, forged, withheld, replayed batches; a forged
  notice), a replayed request, a removed device (refused by the hub; a rogue hub's later ops refused
  by the tills: `beyond_removal`), a cross-relay fork raised.
- **Proxy (LAN5)**: a pull is refused, another origin or path is refused, another pharmacy's
  request is refused, a lying ack is corrected on the next direct contact, a fabricated `fork`,
  `wrong_key` or `erased_op` shows no block until a direct round confirms it.
- **The hub's STUN parsing** is fuzzed (`cargo test`), and unauthenticated packets get no answer.
- **Real WebRTC** (Playwright, Chromium) against the Rust probe, and the real-device probe (§ "The
  probe").
- `cargo test` of the `lan-hub` crate on Linux and Windows CI.

## Deviations from PLAN.md

- PLAN §3.4 `lan-hub` describes an HTTP/WebSocket hub, and PLAN's delivery table has phones use the
  PWA "served from the pharmacy's own desktop hub over the LAN". Neither works from a secure https
  PWA (above). The hub speaks WebRTC; the PWA stays served from `app.dawatill.app` and cached by its
  service worker.
- PLAN's "pairing key" in the hub QR is not needed: devices are paired with the pharmacy already;
  the LAN QR says where the hub is, pins its certificate, and is signed by the hub PC.
- mDNS discovery is not done (a PWA cannot use it).

## Alternatives considered

- Chrome's Local Network Access exemption over plain HTTP: Chrome only, needs a permission and an
  `http:` CSP; not in Safari.
- WebRTC with a two-way QR exchange (the PC reads the phone's answer with a webcam): most pharmacy
  PCs have no webcam; the one-way ICE-lite method needs no answer.
- A Node sidecar for the hub: a second runtime to ship and update.
- Bridging sealed batches between relays (`POST forward`): rejected (§5).
- A bounded nonce store with no clock window (the first draft): a store that evicts makes old
  proofs replayable; the per-channel challenge needs no memory.

## Consequences

- With the PC on, the tills stay in step with no internet. When it returns, each device's own
  changes reach the cloud from the device, or through the hub when only the hub has internet (LAN5).
- A device on the LAN keeps a second cursor and pushed position; the engine runs one round per relay.
- The desktop app opens one UDP port on the local network; the installer allows it.
- LAN5 changes the cloud's request binding (v2, accepted next to v1 for a while) and the cloud
  transport; it is done after the owner-removal work and rebased on it.
- The `[VALIDATE]` results decide whether we tell iPhone owners the LAN works. If iPhone Safari does
  not connect, iPhones keep cloud sync only, and the status says "Local network is not available on
  this phone".
