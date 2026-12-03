# Implementation Plan: Phase 0 + Phase 1 (Pilot Build)

> **Status:** Kick-off document (Milestone M00)  
> **Target pilot:** Titanium Family Medicare Limited (`NDA/PRE/WHP/0020`, Masanafu, Sentema Road, Kampala)  
> **Source of truth:** [`docs/PLAN.md`](PLAN.md) · **Brief:** [`docs/HANDOFF.md`](HANDOFF.md) · **Pilot config:** [`docs/pilot/titanium-family-medicare.md`](pilot/titanium-family-medicare.md)

---

## 1. Understanding of the System & Pilot Scope

We are building **Dawa** (working name), an **offline-first pharmacy POS and inventory system for Uganda** that is **retail-first with wholesale built in**, delivered from one React/TypeScript codebase as both an installable **PWA** and a **Tauri 2 Windows desktop app**.

### 1.1 Pilot Profile: Titanium Family Medicare Limited

Phase 1 delivers a working, branded, offline-signed pilot build configured for Titanium Family Medicare Limited on first run:

- **Identity (immutable inside the signed licence):**
  - Legal name: `TITANIUM FAMILY MEDICARE LIMITED`
  - Trading name: `Titanium Family Medicare`
  - Premises licence No.: `NDA/PRE/WHP/0020`
  - Address: `Masanafu, Sentema Road, Kampala`
  - TIN: `null` (client chose not to provide; **never required or prompted anywhere**)
- **Operating mode:** `licenceProfile = wholesale_and_retail`, `stock.separateWholesalePool = false` (one premises, one shared stock pool), `ui.homeScreen = retail_pos` with the wholesale desk one key away.
- **Compliance & wholesale defaults (owner opt-in, all `off`):** `wholesale.buyerLicenceCheck = { classA: off, classB: off, classC2: off, pom: off, otc: off }`, `wholesale.signedOrder = off`, `compliance.preset = off`, `compliance.logOverrides = false`. A "Compliance mode" preset is available in settings to switch a sensible set on.
- **Branding:** Typographic text logo using `tradingName` until the owner supplies a logo file.
- **Data capture kit:** Consented export of real supplier invoices and pack photos paired with verified GRN JSON into git-ignored `data/fixtures-private/`, enabling Phase 2 OCR/template tuning.

### 1.2 Non-Negotiable Invariants & Where They Are Enforced

| #   | Non-negotiable (HANDOFF §4)                        | Enforcement mechanism                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Offline-first**                                  | Every Phase 1 flow reads/writes local SQLite only; E2E suite runs with network offline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2   | **Append-only ledger**                             | All state mutations enter `@dawa/core` typed commands → emit hash-chained `Op` rows → update projections in the same SQLite transaction. Stock quantities are derived strictly from `stock_movements`. Rebuild-projections tool + hash-chain integrity verifier + op-merge determinism test in CI.                                                                                                                                                                                                                                                                                                                                                      |
| 3   | **Integer money & base units**                     | Branded integer types (`Ugx`, `BaseQty`) in `@dawa/core`; no floating-point arithmetic in pricing, totals, discounts, rounding, or unit conversions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 4   | **FEFO & hard safety blocks**                      | Automatic earliest-expiring sellable batch selection in `@dawa/core`. Expired, recalled, and quarantined batches are the **only** built-in hard blocks in the command layer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 5   | **No required tax/gov IDs**                        | `tin` is nullable everywhere (tenant, supplier, customer) and omitted from documents when `null`. Zero outbound government traffic; EFRIS is not built in Phase 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 6   | **Compliance is opt-in (all rules default `off`)** | Every regulatory rule (class restrictions, Rx required, pharmacist on duty, Prescription Book, Classified Drugs Book, controlled register, wholesale buyer-licence checks, signed orders, separate premises) lives in `@dawa/rules` packs with statutory citations and is an owner setting defaulting to **`off`**. With a rule `off`, there is no prompt and **nothing is recorded**. Override logging runs only when `compliance.logOverrides` is `true` (default `false`). A "Compliance mode" preset turns a sensible set on. Business records (sales, voids, refunds, discounts, price changes) stay in the op ledger and are not compliance logs. |
| 7   | **No runtime third-party services**                | Core features use pinned, bundled open-source libraries only. Non-trivial dependencies are logged in `docs/adr/` with licence checks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 8   | **No invented clinical content**                   | Zero doses, contraindications, or interactions in Phase 1; labels use manual/shorthand dosing only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 9   | **Performance budgets (§4.1)**                     | Keystroke → search results < 50 ms (p95), scan → line added < 100 ms, 3-item cash sale < 10 s / ≤ 12 keystrokes on a seeded 20k-product DB; measured in CI under 4× Chromium CDP CPU throttling and verified on the pilot PC per `RUNBOOK.md`.                                                                                                                                                                                                                                                                                                                                                                                                          |
| 10  | **Crash safety**                                   | SQLite runs with `PRAGMA journal_mode = WAL` and **`PRAGMA synchronous = FULL`** (never `NORMAL`, which can lose the last committed transactions on sudden power loss); sale completes only post-commit; parked/in-progress carts persist across restarts; kill-the-process crash test in CI.                                                                                                                                                                                                                                                                                                                                                           |
| 11  | **Privacy & data hygiene**                         | Patient/customer fields optional; backups encrypted (Argon2id + AES-256-GCM + recovery key); `data/fixtures-private/` git-ignored; zero real data/keys committed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### 1.3 Phase 1 Scope vs Future-Phase Seams

Out of scope for Phase 1 (do **not** build yet), with clean interfaces defined now so Phase 2–4 plug in without refactors:

- **Sync (`@dawa/sync`):** `SyncTransport` interface implemented for `local`, `file` (`.dawabak`), and `gdrive` (`drive.file` scope). `lan-hub` and `cloud` plug into the same interface in Phases 2–3.
- **Document ingestion (`@dawa/ingest`):** `Extractor` interface implemented for T0 (CSV/XLSX/digital PDF) and T1 (on-device PaddleOCR ONNX). T2 (llama.cpp VLM) and T3 (opt-in hosted VLM) plug in later.
- **Notifications (`@dawa/notify`):** In-app + desktop SMTP implemented; `SmsGateway` plugin interface defined for Phase 2.
- **Compliance & Clinical (`@dawa/rules`):** Rule-pack loader & Cap. 206 baseline rules implemented (all owner opt-in, default `off`); `UG-ndhpa2026-v1` pack and Phase 2 `@dawa/cds` / `@dawa/forecast` modules attach cleanly to `sale_lines`, `product_ingredients`, and `ops`.
- **Tax & Payments:** Nullable `efris_fdn`, `vat_code`, `efris_commodity_code` columns and `payments.method` (`momo_mtn`, `momo_airtel`) + reference field exist in schema; live EFRIS and MoMo APIs are Phase 3.

---

## 2. Architecture & Monorepo Layout

Following PLAN §3.5, we will scaffold a **pnpm + Turborepo** monorepo with strict TypeScript:

```text
/apps
  /web            React 19 + Vite + TanStack Router/Query + Tailwind + Radix PWA (also Tauri frontend)
  /desktop        Tauri 2 (Rust): native SQLite, ESC/POS printing, direct SMTP, Ed25519 licence & bundle check
/packages
  /core           Pure TS domain logic: ULID, HLC, Op/hash-chain, command bus, projections, FEFO, UGX, UoM, wholesale
  /db             SQLite schema, migrations, Kysely query layer + dual dialects (WASM OPFS worker & Tauri IPC)
  /sync           Op log, SyncTransport interface, local/file/gdrive transports, Argon2id + AES-256-GCM backup/restore
  /ingest         Extractor interface, T0 (CSV/XLSX/pdf.js), T1 (PaddleOCR ONNX), normalisers, product matcher, data capture kit
  /search         Web Worker in-memory trigram + prefix + synonym + recency/frequency ranked search index
  /rules          Declarative regulatory rule packs (UG-cap206-v1 baseline + UG-wholesale-cap206-v1) with citations
  /notify         Alert rules engine (expiry & stock), deduplication, quiet hours, outbox, SMTP transport, SmsGateway interface
  /licensing      Ed25519 licence verification, brand pack schema & CSS token resolver, offline licence issuer CLI
  /ui             Shared keyboard-first components, shortcut system, virtualised lists, i18n scaffolding
  /print          ESC/POS command builder + HTML/PDF templates for 80 mm receipts, 50×30 / 60×40 mm labels, wholesale docs
/data
  /seed           Open-licence INN list, dosage forms, units, EMHSLU/NDA importer scripts, 2k-product/2yr demo generator
  /fixtures       Synthetic & redistributable public sample invoices + ground truth (golden-file regression tests)
  /fixtures-private  GIT-IGNORED: real pilot invoices & pack photos exported by the Data Capture Kit
/docs
  /adr            Architecture Decision Records (000-template.md + numbered ADRs)
  /pilot          Pilot configuration (titanium-family-medicare.md) and RUNBOOK.md (M14)
  /references     Source guidelines/documents supplied by the product owner
```

### Core Write Path

```text
UI / Keyboard / HID Scanner
   │
   ▼
Command Bus (@dawa/core)
   ├── Licence guard (verified Ed25519 licence: tampered/invalid blocks sales; subscription blocks
   │     sales only after 30-day grace; perpetual never blocks sales on maintenance expiry; export always works)
   ├── RBAC & PIN/Approver check (acting user + optional approver)
   ├── Safety & Rule Pack check (built-in expired/recalled/quarantined stock blocks + opt-in @dawa/rules, default off)
   └── Single SQLite WAL + synchronous=FULL Transaction (@dawa/db)
         ├── Insert hash-chained Op (ULID, HLC, prevHash, sha256 hash)
         └── Apply deterministic Projection reducer(s)
               │
               ├──► Incremental update to Search Worker (@dawa/search)
               ├──► Alert evaluation & Notification Outbox (@dawa/notify)
               └──► Non-blocking Print Queue (@dawa/print → Tauri ESC/POS or browser print)
```

---

## 3. Milestone Breakdown & Estimates (M00–M14)

Estimates are indicative engineering effort (1 day ≈ one focused implementation + test session). Total Phase 0 + Phase 1 estimate is **~54 engineering days (~11 weeks)**, consistent with PLAN §15's 10–12 week estimate including wholesale essentials.

| #       | Milestone                        | Branch                       |  Est. | PLAN Refs        | Primary Verification / CI Gate                                                                                                                                                                                                                                                         |
| ------- | -------------------------------- | ---------------------------- | ----: | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M00** | **Kick-off doc**                 | `dev/m00-kickoff`            | 0.5 d | All              | `IMPLEMENTATION.md`, `QUESTIONS.md`, `docs/adr/000-template.md`                                                                                                                                                                                                                        |
| **M01** | **Scaffold & CI**                | `dev/m01-scaffold-ci`        |   2 d | §3.3, §3.5       | Lint, typecheck, Vitest, Playwright smoke, `windows-latest` Tauri installer artifact                                                                                                                                                                                                   |
| **M02** | **Phase 0 Spikes**               | `dev/m02-spikes`             |   4 d | §3.3, §4.1, §5.4 | 3 ADRs with measured numbers: dual SQLite/Kysely (`WAL` + `synchronous=FULL`), 20k search (<50 ms p95 under 4× Chromium CDP CPU throttle), offline PaddleOCR ONNX                                                                                                                      |
| **M03** | **Core ledger**                  | `dev/m03-core-ledger`        |   4 d | §3.4, §3.6, §16  | Unit tests: ULID, HLC, hash chain, rebuild-projections parity, op-merge determinism (2 devices, varied order), UGX, UoM, FEFO, built-in safety blocks                                                                                                                                  |
| **M04** | **Catalogue & seed**             | `dev/m04-catalogue`          |   3 d | §3.6, §6         | INN/form seeds, EMHSLU/NDA importer stubs, quick-add UI, deterministic 2k-SKU/2yr demo generator                                                                                                                                                                                       |
| **M05** | **Retail POS**                   | `dev/m05-retail-pos`         |   6 d | §4               | Keyboard-only 3-item cash sale E2E (<10 s, ≤12 keys), HID + GS1 DataMatrix (`zxing-wasm`, incl. AI(17) day `"00"` = last day of month), parked carts, `1x3x5` shorthand, shifts/Z-report, §4.1 perf benchmark                                                                          |
| **M06** | **Receiving & Data Capture Kit** | `dev/m06-receiving`          |   6 d | §5               | GRN smart grid, CSV/XLSX wizard, T0 pdf.js, T1 PaddleOCR assistant, learned aliases, arithmetic/dup/expiry/price checks, negative-stock FEFO reconciliation on GRN, golden-file tests, consented export to `data/fixtures-private/`                                                    |
| **M07** | **Wholesale desk essentials**    | `dev/m07-wholesale`          |   5 d | §10              | Licence profiles (`wholesale_and_retail` single pool), B2B accounts (all IDs/TIN optional), qty-break price lists, batch/expiry on every line, credit/receivables, returns→quarantine, owner opt-in `buyerLicenceCheck` & `signedOrder` (all default `off`) + "Compliance mode" preset |
| **M08** | **Alerts & notifications**       | `dev/m08-alerts`             | 3.5 d | §8.1, §8.2       | Expiry & fixed-qty stock rules (global/category/product), deduplication, quiet hours, offline outbox, in-app centre, Tauri SMTP delivery (mock SMTP test)                                                                                                                              |
| **M09** | **Labels & receipts**            | `dev/m09-labels-receipts`    |   3 d | §4.5, §9.6       | 80 mm receipt (with tear-off dose option) + 50×30 / 60×40 mm dispensing labels; pharmacy name/address always, TIN only if set; ESC/POS + HTML/PDF golden snapshots                                                                                                                     |
| **M10** | **Users, roles & audit**         | `dev/m10-users-audit`        |   3 d | §2.1, §13        | Roles, 4–6 digit PIN switching, pharmacist-on-duty sign-in, command-layer RBAC tests, op-derived audit viewer                                                                                                                                                                          |
| **M11** | **Licensing & branding**         | `dev/m11-licensing-branding` |   4 d | §14              | Ed25519 licence verification in core + Rust layer, offline issuer CLI, CSS-token brand packs, perpetual vs subscription (30-day grace) vs tamper rules (export always open), CI branded Windows installer job                                                                          |
| **M12** | **Backup & restore**             | `dev/m12-backup-restore`     | 3.5 d | §3.4             | Encrypted `.dawabak` (Argon2id + AES-256-GCM + 24-word/QR recovery key), Google Drive (`drive.file`) transport, E2E backup → wipe → restore with DB hash equality                                                                                                                      |
| **M13** | **Reports**                      | `dev/m13-reports`            |   3 d | §11.4            | Z-report, batch-cost gross profit, stock valuation (cost/retail), expiry value-at-risk, receivables ageing, unresolved negative-stock variance report; Excel & PDF export                                                                                                              |
| **M14** | **Pilot hardening**              | `dev/m14-pilot-hardening`    | 3.5 d | §16              | 20k-DB perf CI gate (with 4× Chromium CDP CPU throttle), kill-the-process crash test (`WAL` + `synchronous=FULL`), Windows signing hook, `docs/pilot/RUNBOOK.md` (incl. manual "measure on pilot PC" step), pilot demo script, Titanium first-run profile E2E                          |

### Milestone Notes & Key Interfaces

- **M01 (Scaffold & CI):** Pin Node 22, pnpm, Rust toolchain, and strict ESLint/Prettier/TS configs. Ensure `data/fixtures-private/` and key/secret patterns (`*.key`, `*.pem`, `*.dawabak`) are in `.gitignore` from commit one. Set up GitHub Actions workflows: `ci.yml` (lint, typecheck, unit tests, Playwright E2E, web build) and `desktop-windows.yml` (`windows-latest` Tauri 2 build producing `.msi`/`.exe` artifact).
- **M02 (Phase 0 Spikes):** De-risk the three hardest technical areas before building domain features:
  1. _Dual SQLite + Kysely:_ `@sqlite.org/sqlite-wasm` using OPFS SAH-pool VFS in a dedicated Web Worker vs Tauri 2 native SQLite plugin behind one `DbAdapter` / Kysely dialect, running identical migrations and `PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;` transactions.
  2. _Search benchmark:_ 20,000 synthetic pharmacy products (brand, INN, synonyms, strength, form, barcodes) indexed in a worker; measure cold build time, memory footprint (must fit comfortably in 4 GB RAM), and p50/p95 query latency (< 50 ms target) under **4× Chromium CDP CPU throttling** as a proxy for the 4 GB Windows 10 PC.
  3. _Offline PaddleOCR ONNX:_ Run PP-OCR detection + recognition via `onnxruntime-web` (WASM) in-browser on synthetic and redistributable public sample invoices; measure model download size, cold load, and seconds/page on CPU (including throttled runs). Record each spike as an ADR (`ADR-001`, `ADR-002`, `ADR-003`).
- **M03 (Core Ledger):** Pure TypeScript `@dawa/core` with zero DOM/Node-only assumptions. Implement canonical JSON serialisation for deterministic SHA-256 hash chaining, HLC monotonicity & merge rules, per-field LWW for entity attributes, movement-only stock levels, integer UGX arithmetic (with explicit rounding helpers), base-unit UoM conversion (enforcing `splittable`), FEFO batch selector that skips expired/recalled/quarantined batches, and an **op-merge determinism test** verifying that ops from two simulated devices applied in different orders produce identical projections and stock (PLAN §3.4).
- **M05 (Retail POS):** Keyboard focus manager (search always focused unless modal/tender open), inter-keystroke HID scanner detector (< 35 ms inter-char burst + Enter), GS1 AI parser (`01` GTIN, `17` expiry `YYMMDD` — **handling day `"00"` as the last day of that month** with unit tests including leap years, `10` batch, `21` serial) via `zxing-wasm` for camera/image scans and HID string parsing, dosage shorthand parser (`1x3x5` → human-readable string + auto-suggested qty), parked carts persisted in SQLite, non-blocking print queue, and shift cash reconciliation.
- **M06 (Receiving):** Unified draft GRN grid backed by `Extractor` pipeline (CSV/XLSX mapping wizard saved per supplier, T0 `pdf.js` coordinate-based table reconstruction, T1 PaddleOCR ONNX photo assistant with confidence highlighting). Normalisers for Ugandan expiry, pack (`10x10`, `100's`, `BOX/100`), strength, UGX money, and batch formats with golden-file tests. Posting a GRN reconciles any unresolved unallocated negative-stock movements for that product to the newly received batch (FEFO). Data Capture Kit exports consented, redacted image + verified JSON bundles to `data/fixtures-private/`.
- **M08 (Alerts & notifications):** see `docs/adr/007-alerts-notifications-design.md`. Alert state, rules, per-user preferences and the e-mail outbox are ledger ops; alerts are derived from stock, deduplicated per batch/product, escalate by tier and resolve when they stop applying. E-mail goes through the client's own SMTP in the Tauri shell (`lettre`); the PWA queues with a visible status.
- **M09 (Labels & receipts):** see `docs/adr/008-labels-and-receipts.md`. `@dawa/print` resolves one layout and renders it as text, ESC/POS and HTML (golden-tested): 80 mm receipt with an optional tear-off dose section, and 50×30 / 60×40 mm dispensing labels. Identity (name and address always, TIN only if set) comes from the single tenant source; the dose text is regenerated from the 1x3x5 shorthand; standard warnings and dispenser initials print; text is never dropped or clipped. Printing is queued, time-limited and can never block or fail a sale. Also folds in the M08 carry-overs (outbox coverage by alert id via a `notification_outbox_alerts` projection; PWA cancel step covers all due rows).
- **M07 (Wholesale Desk):** Shares the exact catalogue, batch ledger, and FEFO engine with retail POS. Implements `sales_documents` (`invoice`, `delivery`, `credit_note`), B2B `customers` (TIN & licence optional), `price_lists` with quantity breaks and minimum-margin guard, `customer_ledger` receivables, credit-limit modes (`block`/`warn`/`pin`), customer returns validated against previously sold batches and routed to `quarantined` status, and owner opt-in `wholesale.buyerLicenceCheck` & `wholesale.signedOrder` settings (all default `off`, no prompts or compliance logs unless enabled; "Compliance mode" preset available).
- **M11 (Licensing & Branding):** Ed25519 signature verification over canonical JSON licence payload (`@noble/ed25519` in TS core + `ed25519-dalek` in Rust Tauri layer). Identity fields on all receipts, labels, invoices, and reports are read exclusively from the verified licence. Licence enforcement rules (PLAN §14.1, §14.3):
  - **Perpetual ("Own it"):** never blocks sales when `maintenanceUntil` expires; expiry only blocks downloading updates and content packs.
  - **Subscription:** refreshes monthly and goes read-only (sales blocked, export allowed) **only after a 30-day offline grace period**.
  - **Tampered or invalid licence:** blocks sales immediately.
  - **In all cases, data export always works.**
    Includes an offline CLI (`dawa-licence`) to generate keys, issue/sign licences, and verify them, plus a parameterised GitHub Actions workflow to build a branded Windows installer from a brand pack.

---

## 4. Technical & Delivery Risks and Mitigations

| Risk                                                                                                                                                                                                 | Likelihood | Impact   | Mitigation                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OPFS SAH-pool & multi-tab locking in PWA** (OPFS SAH-pool requires single-tab exclusive access or BroadcastChannel coordination, and SharedArrayBuffer/COOP+COEP headers if using synchronous VFS) | High       | High     | Prove in **M02 Spike (a)** using OPFS SAH-pool VFS (which does _not_ require COOP/COEP headers) + `navigator.locks` single-active-tab leader or clear "already open in another tab" guard.                                                                 |
| **PaddleOCR ONNX latency & RAM on 4 GB Windows 10 PC**                                                                                                                                               | Medium     | High     | Benchmark in **M02 Spike (c)** with quantized PP-OCR mobile models (~10–20 MB), downscaled image preprocessing, and lazy-loading the ONNX worker only during invoice photo capture so POS RAM stays minimal.                                               |
| **20k-product search latency (> 50 ms p95) or slow cold start**                                                                                                                                      | Medium     | High     | Benchmark in **M02 Spike (b)** under 4× Chromium CDP CPU throttling; persist compact serialized index or build incrementally in a Web Worker; enforce < 50 ms p95 in CI (**M14**) and verify on the pilot PC per `docs/pilot/RUNBOOK.md`.                  |
| **Windows Tauri 2 build failures without a local Windows machine**                                                                                                                                   | Medium     | Medium   | Establish the `windows-latest` GitHub Actions Tauri build job in **M01** so every subsequent PR verifies Windows compilation early rather than discovering Rust/WebView2 issues in M14.                                                                    |
| **Hardware variance (ESC/POS printers, label sizes, HID scanners)**                                                                                                                                  | High       | Medium   | Abstract printer transport behind `@dawa/print` (`TauriEscPosTransport`, `BrowserPrintTransport`, `MockPrinterTransport`); include tear-off receipt dose fallback (§9.6) and document physical hardware verification checklist in `docs/pilot/RUNBOOK.md`. |
| **Real Ugandan invoice layouts differ from synthetic samples**                                                                                                                                       | High       | Medium   | Keep T0 (digital PDF/CSV/XLSX) exact and T1 OCR explicitly _assistive_ inside an editable smart grid with learned per-supplier aliases. Ship the Data Capture Kit in **M06** so real pilot invoices feed Phase 2 tuning.                                   |
| **Direct SMTP blocked in browser PWA**                                                                                                                                                               | Certain    | Low      | Run direct SMTP via Rust (`lettre`) in the Tauri desktop app (primary till PC). Queue in `notification_outbox` in PWA mode with clear UI status and manual digest export (logged in Q10).                                                                  |
| **Accidental commit of private pilot data or signing keys**                                                                                                                                          | Low        | Critical | Enforce `.gitignore` rules for `data/fixtures-private/`, `*.key`, `*.pem`, `*.dawabak` from M01; generate ephemeral Ed25519 keys in tests; pass production/pilot signing inputs via GitHub Actions secrets only.                                           |
| **SQLite crash consistency during power cuts**                                                                                                                                                       | Medium     | High     | Enforce `PRAGMA journal_mode = WAL` and **`PRAGMA synchronous = FULL`** with explicit transaction boundaries; persist draft/parked carts on every mutation; verify with an automated kill-the-process crash test in **M14**.                               |

---

## 5. Defaults Chosen & Open Questions

All open questions from `docs/PLAN.md` §17 and engineering ambiguities discovered during review are tracked in [`docs/QUESTIONS.md`](QUESTIONS.md). Key defaults and confirmed decisions:

- **Workspace & working name (Q01):** `@dawa/*` packages, `.dawabak` backups; all user-facing branding driven by brand pack.
- **Pilot logo & hardware (Q02–Q03):** Text wordmark until logo supplied; target 4 GB Windows 10 PC, 80 mm ESC/POS receipt + 50×30 / 60×40 mm label printers (with browser-print and tear-off receipt fallbacks), USB HID scanners.
- **Compliance & regulatory rules (Q05 — answered by PO):** Every regulatory rule is an owner opt-in setting, **`off` by default** (no prompt, nothing recorded). Override logging is off by default (`compliance.logOverrides = false`). Only expired/recalled/quarantined stock blocks are built in. Business records remain in the op ledger.
- **POS & wholesale defaults (Q04, Q06–Q08):** Cash rounding default `0` (50/100/500 selectable); `pos.allowNegativeStock = 'pin_override'` with next-GRN FEFO reconciliation and variance-report visibility for unresolved negatives; `wholesale.minShelfLifeMonths = 6` (warn), `wholesale.minMarginPercent = 5` (warn), `wholesale.creditLimitMode = 'pin'`; document series `<TYPE>-<DEVICE>-<SEQ_6>`.
- **SMTP, Google Drive & signing (Q09–Q12):** Direct SMTP via Tauri Rust backend; Google Drive OAuth PKCE (`drive.file`) with configurable client ID + mock adapter in E2E; ephemeral test Ed25519 keys in CI, secrets-based pilot branding/signing hooks.
- **Seed data & deferred Phase 2+ items (Q13–Q16):** Open-licence INN/dosage-form seeds + EMHSLU/NDA importer stubs + 2k-SKU/2yr demo generator in M04; zero invented clinical content; nullable EFRIS columns and `SmsGateway` interface reserved for Phases 2–3.

---

## 6. Workflow, Branching & Definition of Done

1. **Branching:**
   - Plan branch: `claude/nice-rubin-dz8yqk` (untouched).
   - Phase 1 integration branch: `dev/phase-1` (branched from `claude/nice-rubin-dz8yqk`).
   - Milestone branches: `dev/mNN-<slug>` branched from `dev/phase-1`, with **one PR per milestone** targeting `dev/phase-1`.
   - **Never self-merge PRs.** Leave each PR open for the reviewer agent; address review feedback via follow-up commits on the same PR branch.
2. **ADRs:** Any non-trivial dependency, spike result, or deviation from `docs/PLAN.md` gets a numbered ADR in [`docs/adr/`](adr/README.md) using [`docs/adr/000-template.md`](adr/000-template.md).
3. **Definition of Done (HANDOFF §5):** Every PR includes code, unit + E2E tests (where applicable), updated docs, green CI, and a PR description covering: _What and why_, _PLAN refs_, _Screenshots/GIF_ (for UI), _How to test_, _Measured numbers_ (where §4.1 applies), _Deviations/ADRs_, _Open questions/defaults_, and a short milestone status (_what works, what doesn't, what's next, risks_).
