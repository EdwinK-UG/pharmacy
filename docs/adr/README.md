# Architecture Decision Records (ADRs)

Significant technical decisions, non-trivial third-party dependencies (with pinned versions and
licence checks), spike outcomes, and any deviations from [`docs/PLAN.md`](../PLAN.md) are recorded
here.

Use [`000-template.md`](000-template.md) for new ADRs, numbered sequentially (`001-...`, `002-...`).

## Index

| ADR                                               | Title                                                                                                | Status    | Milestone    |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------- | ------------ |
| [000](000-template.md)                            | ADR Template                                                                                         | Reference | M00          |
| [001](001-tauri-csp-and-pwa-scaffold.md)          | Tauri 2 Content Security Policy & Offline PWA Precaching                                             | Accepted  | M01          |
| [002](002-dual-sqlite-kysely.md)                  | Dual SQLite Backends (OPFS SAH-Pool WASM + Tauri Native) Behind One Kysely Interface                 | Accepted  | M02          |
| [003](003-search-index-20k.md)                    | In-Memory Pharmacy Search Index in Web Worker (20,000 Products)                                      | Accepted  | M02          |
| [004](004-offline-paddleocr-onnx.md)              | Offline Browser OCR via PaddleOCR ONNX (`PP-OCRv6_tiny`)                                             | Accepted  | M02          |
| [005](005-receiving-document-parsers.md)          | Receiving Document Parsers (`xlsx` and `pdfjs-dist`)                                                 | Accepted  | M06          |
| [006](006-wholesale-desk-ledger-design.md)        | Wholesale Desk Ledger Design (settings as ops, invoice rows, quarantined returns)                    | Accepted  | M07          |
| [007](007-alerts-notifications-design.md)         | Alerts & Notifications Design (ops, dedupe, outbox, client-owned SMTP)                               | Accepted  | M08          |
| [008](008-labels-and-receipts.md)                 | Labels & Receipts (one layout, three outputs; tear-off slips; print never blocks)                    | Accepted  | M09          |
| [009](009-users-roles-credentials.md)             | Users, roles, credentials and the audit trail                                                        | Accepted  | M10          |
| [010](010-licensing-and-branding.md)              | Licensing, activation and white-label branding                                                       | Accepted  | M11          |
| [011](011-backup-and-restore.md)                  | Backup & restore (encrypted file, Google Drive, credentials across a restore)                        | Accepted  | M12          |
| [012](012-reports-and-exports.md)                 | Business reports and Excel/PDF export (projection queries, `costs.view`, offline writers, watermark) | Accepted  | M13          |
| [013](013-pilot-hardening.md)                     | Pilot hardening (versioned schema migrations, crash tests, performance CI, signing hook)             | Accepted  | M14          |
| [014](014-final-review-a-counter-money.md)        | Final review fixes A (open-shift sales, cross-shift refunds, no-stock voids, pro-rated packs)        | Accepted  | Final review |
| [015](015-final-review-b-desktop-shell.md)        | Final review fixes B (desktop shell)                                                                 | Accepted  | Final review |
| [016](016-cloudflare-hosting-and-test-licence.md) | Cloudflare hosting, three environments and the test licence                                          | Accepted  | H1           |
| [018](018-product-lifecycle.md)                   | Removing, discontinuing and reactivating products (append-only ledger)                               | Accepted  | P1c          |
| [019](019-phone-count.md)                         | Counting with staff phones (file-based, no sync, no licence on the phone)                            | Accepted  | P1d          |
| [020](020-printer-presets-and-setup-template.md)  | Printer model presets and the setup template                                                         | Accepted  | PRINT1       |
| [021](021-in-app-updates.md)                      | In-app updates (signed, per-brand feeds, backup first)                                               | Accepted  | UPD1         |
