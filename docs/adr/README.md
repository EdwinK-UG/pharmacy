# Architecture Decision Records (ADRs)

Significant technical decisions, non-trivial third-party dependencies (with pinned versions and
licence checks), spike outcomes, and any deviations from [`docs/PLAN.md`](../PLAN.md) are recorded
here.

Use [`000-template.md`](000-template.md) for new ADRs, numbered sequentially (`001-...`, `002-...`).

## Index

| ADR | Title | Status | Milestone |
|---|---|---|---|
| [000](000-template.md) | ADR Template | Reference | M00 |
| [001](001-tauri-csp-and-pwa-scaffold.md) | Tauri 2 Content Security Policy & Offline PWA Precaching | Accepted | M01 |
| [002](002-dual-sqlite-kysely.md) | Dual SQLite Backends (OPFS SAH-Pool WASM + Tauri Native) Behind One Kysely Interface | Accepted | M02 |
| [003](003-search-index-20k.md) | In-Memory Pharmacy Search Index in Web Worker (20,000 Products) | Accepted | M02 |
| [004](004-offline-paddleocr-onnx.md) | Offline Browser OCR via PaddleOCR ONNX (`PP-OCRv6_tiny`) | Accepted | M02 |
| [005](005-receiving-document-parsers.md) | Receiving Document Parsers (`xlsx` and `pdfjs-dist`) | Accepted | M06 |
| [006](006-wholesale-desk-ledger-design.md) | Wholesale Desk Ledger Design (settings as ops, invoice rows, quarantined returns) | Accepted | M07 |
| [007](007-alerts-notifications-design.md) | Alerts & Notifications Design (ops, dedupe, outbox, client-owned SMTP) | Accepted | M08 |
| [008](008-labels-and-receipts.md) | Labels & Receipts (one layout, three outputs; tear-off slips; print never blocks) | Accepted | M09 |
| [009](009-users-roles-credentials.md) | Users, roles, credentials and the audit trail | Accepted | M10 |
| [010](010-licensing-and-branding.md) | Licensing, activation and white-label branding | Accepted | M11 |
| [011](011-backup-and-restore.md) | Backup & restore (encrypted file, Google Drive, credentials across a restore) | Accepted | M12 |
| [012](012-reports-and-exports.md) | Business reports and Excel/PDF export (projection queries, `costs.view`, offline writers, watermark) | Accepted | M13 |
| [013](013-pilot-hardening.md) | Pilot hardening (versioned schema migrations, crash tests, performance CI, signing hook) | Accepted | M14 |
| [014](014-final-review-a-counter-money.md) | Final review fixes A (open-shift sales, cross-shift refunds, no-stock voids, pro-rated packs) | Accepted | Final review |
| [015](015-final-review-b-desktop-shell.md) | Final review fixes B (desktop shell) | Accepted | Final review |
| [016](016-cloudflare-hosting-and-test-licence.md) | Cloudflare hosting, three environments and the test licence | Accepted | H1 |
| [018](018-product-lifecycle.md) | Removing, discontinuing and reactivating products (append-only ledger) | Accepted | P1c |
| [019](019-phone-count.md) | Counting with staff phones (file-based, no sync, no licence on the phone) | Accepted | P1d |
| [020](020-printer-presets-and-setup-template.md) | Printer model presets and the setup template | Accepted | PRINT1 |
| [021](021-in-app-updates.md) | In-app updates (signed, per-brand feeds, backup first) | Accepted | UPD1 |
| [022](022-cloud-reading-and-batch-merge.md) | Cloud reading (Worker, entitlement, privacy, fallback) and receiving into an existing batch | Accepted | CR1 |
| [023](023-phone-link.md) | Phone link: the phone as the PC's camera and barcode scanner (end-to-end encrypted relay, Durable Object) | Accepted | PL1 |
| [024](024-patients-consent-and-prescription-reading.md) | Patients (retail clients), consent, access log, erasure on request, WhatsApp/SMS from the staff phone; reading a prescription photo with the cloud reader | Accepted | PT1 |
| [025](025-cloud-sync.md) | Cloud sync: canonical order, op footprints, sync engine and relay; cloud relay, adding a device (planned) | Accepted (SY1) | SY1–SY4 |
| [026](026-cloud-sync-transport.md) | Cloud sync transport: end-to-end encrypted batches, one Durable Object per pharmacy, threat model | Proposed | SY2 |
| [027](027-lan-sync.md) | Sync with no internet: the Windows app as a local relay (WebRTC from the PWA, signed QR, v2 request proofs, the hub proxies a till's own cloud pushes) | Proposed | LAN1–LAN5 |
| [031](031-concurrent-wholesale-returns.md) | The same wholesale goods taken back on two desks: goods kept, the later return's money skipped, a conflict for the owner | Accepted | T48 |
| [032](032-default-sale-unit.md) | The unit a pick adds at the till: strip by default, per-product strip size, scans add the pack | Accepted | Phase 2 |
| [033](033-recheck-access-changes.md) | Each device checks again who may change users, roles and settings | Accepted | Phase 3 |
| [034](034-receipt-reprints.md) | Reprinting a receipt: no drawer, and a record of each reprint | Accepted | Phase 3 |
| [035](035-signed-access-changes.md) | People sign their own changes to users, roles and settings | Accepted | Phase 3 |
| [036](036-invoice-reader-for-other-systems.md) | Invoice reader for pharmacies that keep their existing system (`packages/reader-kit`, `apps/invoice-reader`, export profiles) | Proposed | IR0 |
| [039](039-cloud-reading-gemini-deepseek.md) | DawaTill's cloud reading uses Gemini or DeepSeek (shared with the free Invoice Reader) | Proposed | IR |
| [040](040-cloud-reading-max.md) | Cloud reading Max: read, check, then match lines to the pharmacy's products | Proposed | IR |
| [041](041-android-app.md) | Android TEST shell and checkout verification | Proposed | Android 0 |
| [042](042-android-printing.md) | Printing from the Android app: Bluetooth and network printers, each job sent once, A4 through Android's print screen | Proposed | Android 4 |
| [043](043-android-voice-sale.md) | Voice sale inside the Android app: the same engine in its own process, off until the owner turns it on | Proposed | Android 8 |
| [044](044-count-labels-and-wifi.md) | Offline label capture and one-time opening count transfer over the Windows hub | Proposed | Stock |
