# ADR-023: Phone link (the phone as the PC's camera and barcode scanner)

- **Status:** Accepted
- **Date:** 2026-12-04
- **Milestone:** PL1
- **PLAN references:** §4.1 (performance and size budgets), §5 (invoice ingestion), §6 (pack
  photos), §14 (licensing); ADR-016 (Cloudflare hosting and the test licence), ADR-019 (phone count),
  ADR-022 (cloud reading: the Worker, the device proof, the staging Worker)

## Context

A pharmacy PC rarely has a good camera or a barcode scanner, but the owner always has a phone. The
owner wants to photograph invoices and pack labels, and scan barcodes, **with the phone, with the
results appearing on the PC** in the screen they are using. The phone must not need its own licence or
seat, must not hold the pharmacy's database, and must stop working the moment it is unpaired.

ADR-019 already lets a phone count stock, but that is a one-shot, file-based flow. This is live.

## Decision

### Pairing

On the PC, **Connect phone** in Sell opens the barcode scan link. Its dropdown also offers
**This camera**. On a phone, **Scan with camera** opens that phone's camera directly from Sell.
On Products, Receive and Opening count, use **Other phone** beside **This camera**.
**Send invoice photo from phone** and **Send pack photo from phone** open the same scan link from
their photo controls. The panel shows a QR code for

```
https://app.dawatill.app/?link=<sessionId>#<key>
```

- `sessionId`: 128 random bits, chosen by the PC.
- `key`: 256 random bits (AES-256-GCM), chosen by the PC. It is in the **URL fragment**, which a
  browser never sends to a server. It is never sent to the Worker, never logged and never stored by it.
- A "Cannot scan? Show the link" fold shows the same address (it contains the key; the screen is the
  trust boundary, as the QR is). From the desktop shell the address is the real app address; a desktop
  TEST build uses the staging app address (`https://staging.dawatill.app`, which must be the staging
  deployment for its phones to join the staging relay).

The PC opens the session with `POST /v1/link/create`, signed like a cloud read (ADR-022): the body
carries the licence file; the `x-dawa-device` header is a device proof (Ed25519, the device key that
never leaves the PC) over the **exact body**, with a purpose (`phone-link`) that a read proof cannot
be reused for, once (a nonce), within two minutes. The Worker runs the same checks as for a read
(`authenticate()`: signature, not lapsed, not an older revision, device listed on the licence; the
public test key only on a staging Worker and only as the one fixed test licence). No cloud-reading
entitlement is needed and nothing is counted against the free reading allowance. A licence may open
12 sessions an hour.

The PC also chooses a secret **PC token**; only its SHA-256 is sent. A session lives **12 hours** or
until **End phone scan link**. The computer stops receiving scans at once and asks the relay to close
the link. If it cannot confirm closure, the panel lets the user retry until the link expires. The
panel displays the last reported pairing count, which can include an offline phone. Setting up
another device for pharmacy records uses **Devices & sync**.
The phone keeps the relay's expiry for its current QR link and closes the scan controls at that
deadline, including after a reload or when returning from the background.

**Joining proves the phone has the key.** The session id is not a secret (it is in the address's query
string, so it reaches the app's host logs, browser history and relay URLs). So a phone joins with a
**join secret** derived from the key, `HKDF-SHA256(key, salt "dawa-link-v1", info "join|<sessionId>")`.
The PC sends the relay only the SHA-256 of that value when it creates the session; the phone sends the
value itself in `x-dawa-link-join`; the Durable Object compares the hashes in constant time. The relay
never sees the key. Without the secret a join is refused and the phone cannot send. A joined phone
then has its own secret **phone token** (kept on that phone, so a refresh is the same phone); one or two
phones may join, a third is refused.

After it loads, the phone page **replaces the visible address** (`replaceState`) with `/?link=start`,
keeping the session id and key for that tab only (`sessionStorage`), so neither stays in the browser
history or address bar.

### Relay

The relay is part of the existing Worker (same origin, `reader.dawatill.app`; the desktop CSP `connect-src` lists both
`https://reader.dawatill.app` and `wss://reader.dawatill.app`, checked by a test). Each session is one **SQLite-backed Durable Object** (`LinkSession`,
binding `LINKS`), declared with its migration in `apps/cloud-reader/wrangler.toml` for production
**and** `[env.staging]`. SQLite-backed Durable Objects are available on the free plan; the deploy
creates the class from the migration, so there is **no dashboard step**.

| Request | Who | Does |
|---|---|---|
| `POST /v1/link/create` | PC, licence + device proof | creates the session |
| `POST /v1/link/<id>/join` | phone token + join secret | joins (max 2) |
| `POST /v1/link/<id>/items` | phone token | sends one encrypted item (≤ 8 MB) |
| `GET /v1/link/<id>/status` | phone token | its own acknowledgements and the PC's greeting, nothing else |
| `GET /v1/link/<id>/ws` | PC token (first message) | WebSocket (hibernating): items pushed at once |
| `GET /v1/link/<id>/items?after=n` | PC token | polling fallback |
| `POST /v1/link/<id>/ack` | PC token | the PC took these: they are deleted |
| `POST /v1/link/<id>/disconnect` | PC token | ends the link, deletes everything waiting |

- **Latency.** The PC listens on a WebSocket; the Durable Object hibernates while it is idle, so an
  idle linked PC costs nothing and an item arrives in well under a second. If a socket cannot open (a
  network that blocks it, an older WebView), the PC polls every three seconds and retries the socket
  every minute. (A long-poll was rejected: a Durable Object with an open request is billed for its
  whole duration, and one 12-hour link would use about half of a free day.)
- **Request budget.** Every request counts against the free plan, which all pharmacies share. A phone
  checks its status every 30 s while the page is visible (4 s while an item awaits acknowledgement) and
  not at all while hidden; the PC's polling fallback is 3 s while active and 10 s when idle. See
  `docs/hosting/CLOUDFLARE.md` C5a for the numbers, and C6 for the rate-limit rule.
- **Storage and retention.** An item is stored as opaque bytes in rows of at most 1 MiB (the storage
  row limit is 2 MB). It is **deleted when the PC acknowledges it**, and expires after **15 minutes**
  regardless; a Durable Object alarm removes expired items (the alarm is never moved later than the
  oldest waiting item's deadline), and at 12 hours deletes everything.
  Disconnecting deletes everything at once and leaves only a small tombstone, so the phone is told
  "disconnected" and not "no such link".
- **Request bodies.** A body is read only when its length is declared and within the limit for the
  operation (8 MB for an item, 4 KB for join, ack and disconnect, 64 KB for create); the token is
  checked before a body is read or parsed. An unauthenticated WebSocket is closed after 10 s and never
  pushes out the PC's own socket.
- **Limits.** 8 MB per item (phones resize first with `reading/resize.ts`: about 300–600 KB for an
  invoice page); at most 40 items and 32 MB waiting; 120 items a minute; 12 sessions an hour per
  licence; a 64 KB limit on the create request.
- **Logging.** Counts and timings only (operation, status, milliseconds). Never an item, a barcode,
  a token, a session id, a licence or a pharmacy. A test asserts this.

### End-to-end encryption

Everything a phone sends, and the PC's greeting, is an **envelope**: `version(1) ‖ nonce(12) ‖
AES-256-GCM(ciphertext ‖ tag)`, WebCrypto on both ends, a fresh random nonce each time. The
additional authenticated data is `dawa-link-v1|<sessionId>|<direction>` (`p` phone to PC, `c` PC to
phone), so an envelope cannot be moved to another session or replayed in the other direction. An item
is a small header (`id`, kind, time, barcode text, invoice set and page) and, for a photo, the JPEG
bytes. The PC checks everything after decrypting: the envelope opens, the header is well formed, the
sealed item id equals the id the relay showed (a swap is caught), a photo really starts with the JPEG
signature, and an id already used is ignored. **A damaged or forged item is dropped and still
acknowledged** (so the relay deletes it), and is never used.

The relay can check only size and shape (`looksLikeEnvelope`). It cannot tell good ciphertext from
garbage; the PC does.

### The phone page

`/?link=…` is decided by the address before anything else starts (`main.tsx`), exactly like the
counting mode (ADR-019): it never touches the licence screen, the ledger or the till, and a test
(`isolation.test.ts`) walks every module it can reach and fails on anything outside a short list. It
swaps in its own manifest (`/link.webmanifest`, `start_url /?link=start`, with no session in it) so
"Add to Home screen" installs a small camera app. It shows **Connected to <trading name>** (decrypted
from the PC's greeting), and a clear **Disconnected or expired: scan the QR code on the computer
again** state. Big buttons: _Photograph invoice page_ (several pages; retake; send), _Photograph pack
label_, _Scan barcodes_ (continuous camera scanning with the existing zxing-wasm reader, a beep and a
buzz, each scan sent at once, the same code is not repeated while it stays in view). When the camera
is refused the barcode number can be typed. Works on Android Chrome and iPhone Safari: capture uses an
`<input type=file capture>` and `getUserMedia` over HTTPS only.

### On the PC

A hub (`phone-link/hub.ts`) routes items to **whatever screen is showing**: a screen registers
handlers while mounted, and the latest one for a kind wins.

- **Invoice pages** go through the existing _Read invoice photo_ flow, with the shop's and this
  device's cloud or offline choice. Page 1 starts the invoice; pages 2 and up are the existing
  _Next page_ and are processed one after another.
- **Pack photos** go to the line whose **Send pack photo from phone** was opened (Receive), or to
  the pack photo of Opening count. With no taker they wait (at most six) and are offered again
  when a screen asks.
- **Barcodes** go to the focused scan target exactly as if a USB scanner had typed them: Receive
  scan-to-tick, Sell cart, Products and Opening count search. A barcode is **never kept for later**:
  a stale scan landing in a till is dangerous. With no screen to take it the PC says so.
- The relay keeps pending items until the PC acknowledges them or they expire. On retry, it offers
  the remaining queue. The PC acknowledges previously seen IDs without handing them to the till
  again.
- A toast says **Photo from phone received**.

## Threat model

| Threat | Answer |
|---|---|
| The relay (Cloudflare, or someone who breaks into the Worker) reads invoices or barcodes | It only ever holds ciphertext; the key is in the QR fragment and never reaches it. |
| The relay alters or replays an item, or moves one to another session | AES-GCM with the session and direction authenticated; the sealed item id must match; used ids are ignored. |
| Someone invents a session without a licence | Creation needs a valid licence and a device proof of a listed device, for this exact body, once. Tests cover each refusal, and that the public test key works only on staging. |
| Someone who has only the session id (not the key) | Cannot join (no join secret), so cannot take a phone slot or send; cannot read anything (the phone side reads only its own acknowledgements and the PC's greeting). They can send unauthenticated requests that are refused cheaply (token checked before any body is read), and open sockets that are closed after 10 s and never displace the PC's. The session id is also taken out of the phone's visible address. |
| The scan QR code or link is shared | Keep the QR code private and use **End phone scan link** when finished. The link lasts up to 12 hours and the PC shows how many phones paired. |
| A lost or stolen phone | Disconnect on the PC (the phone is refused at once); otherwise the link ends in 12 hours. The phone holds no pharmacy data. |
| Denial of service on the relay | Size, rate and queue limits; per-licence creation limit; unauthenticated requests never write. |
| Photos of invoices kept by Cloudflare | Deleted on acknowledgement or after 15 minutes; Durable Object storage only. |
| The PC page is fooled by a hostile phone page | Items are validated; a photo must be a JPEG; barcode text is capped; a barcode goes only where a typed scan would. |
| A paired phone reaches a locked till | While no one is signed in the hub handles nothing: a barcode is refused ("Unlock the PC first"), a photo waits (six at most) until someone signs in. |
| A relay replays an old item after the PC page reloads | Used item ids are kept with the session in `sessionStorage` (the most recent 200) and ignored. |

**Not protected:** a phone or PC already compromised; someone watching the PC screen while the QR
code or the link is shown; a phone that is paired and then lent to someone else before the PC
disconnects it.

## Deviations from PLAN.md

Implements PLAN as written; adds a Durable Object to the cloud reader Worker (ADR-022 used KV only).
No change to the licence model: the phone has no licence and no seat.

## Alternatives Considered

- **KV with short TTL and polling.** Rejected: KV has no atomic operations (so no real limits or
  one-time deletion), is eventually consistent (items could take a minute to appear) and a polling PC
  would use the free plan's request budget in hours.
- **Long-poll through a Durable Object.** Rejected for cost, above.
- **WebRTC peer to peer.** Rejected: needs a signalling server and TURN for phones behind carrier NAT,
  and fails on many Ugandan mobile networks.
- **Server-chosen session ids and tokens.** Rejected: the PC choosing them means the Worker never
  holds a secret, only a hash.

## Consequences

- The Worker bundle grows by the link code only; the web app gains a small lazy-loaded phone page
  (it is not in the main bundle), the PC panel and the QR code (already used by ADR-019).
- A Durable Object needs the Workers Paid plan only above the free allowances (100,000 requests and
  13,000 GB-seconds a day); a 12-hour idle link costs almost nothing because it hibernates.
- Adding a new relay operation means adding it to `LinkOp`, the routes, the session class and tests.
- If the key ever needs to rotate, end the link and make a new QR code.
