# Pharmacy POS & Management System: Product and Technical Plan

> **Status:** Planning document, v1 (27 Nov 2026).
> **Audience:** The implementing engineer/agent, and the reviewer.
> **Working name:** "Dawa" (placeholder; rename freely).

This document defines **what** to build, **why**, and **in what order**. It also sets the
architecture decisions the implementer must follow. Where a requirement comes from law or a
standard, the source is cited. Where something is a target or assumption that must be
validated, it is marked **[VALIDATE]**.

---

## 0. TL;DR

1. **The product.** An offline-first POS and inventory system for Ugandan community pharmacies and
   drug shops. It is built around three promises:
   - **Fastest counter in town.** A sale takes seconds, even at peak hour.
   - **No more typing stock.** Invoices and drug packs are read by the camera or from a PDF and
     posted to stock after a quick "digital tick" check.
   - **Never lose money to expiry, theft or bad records.** Expiry alerts, FEFO, audit trails, and
     NDA books that fill themselves in.
2. **Local-first architecture.** Every device has its own full SQLite database and works with
   no internet at all. Sync is optional and pluggable. The options are local-only, LAN hub
   (multi-till, no internet), our cloud (Cloudflare), the client's own Google Drive
   (encrypted), or a USB/file backup. The client owns their data and can "carry the whole
   pharmacy in their pocket".
3. **One codebase, two shells.** A React/TypeScript app runs as an installable offline **PWA** in
   Chrome/Edge. The *same* UI is wrapped in **Tauri 2** as a native Windows/macOS/Linux desktop
   app. Windows builds come from GitHub Actions, so no Windows machine is needed to develop.
4. **Document AI runs on the device first.** The fallback order is:
   1. Digital PDF, Excel or CSV, parsed exactly with no AI.
   2. Learned per-supplier templates.
   3. On-device OCR (PaddleOCR via ONNX, in the browser).
   4. An optional local small vision-language model (VLM) through a llama.cpp sidecar on desktop.
   5. Opt-in, *our own* hosted open-weight model.

   There are no third-party AI APIs and we train no model from scratch. Every human correction
   is stored so that we can fine-tune later.
5. **Compliance is data-driven.** Uganda's new *National Drug and Health Products Authority Act,
   2026* replaces the NDA framework, and its regulations are still emerging. Regulatory classes,
   books and rules are therefore configuration ("rule packs"), not hard-coded logic.

---

## 1. Context & research findings

### 1.1 Market

- Uganda had **~600 licensed private pharmacies and ~6,100 licensed (Class C) drug shops** at last
  published count (2013 figures, cited in Trap et al. 2016). Drug shops are a market roughly 10×
  larger than pharmacies. The product must support both licence types from day one. They differ
  mainly in which drug classes may be sold and who must supervise.
- The NDA actively closes non-compliant outlets. One enforcement operation closed 350 drug shops
  and pharmacies. For an owner, compliance protects revenue, so it is not "just regulation".
- Community practice in Kampala is dominated by dispensing and supply, with little documented
  pharmaceutical care. Speed and stock control are what owners pay for. Clinical features are a
  differentiator, not the core.
- Competitors and the local landscape include generic POS vendors (UgaPOS, Starlet), Pesapal's
  POS terminals with MoMo, and Odoo with EFRIS modules. None clearly combine pharmacy-grade batch
  and expiry control, offline-first operation, and document-AI stock intake. **That gap is our
  product.**

### 1.2 What the owner actually cares about (business interests)

These are ranked roughly by how often owners raise them. The plan maps each to features.

| # | Owner pain | Feature response |
|---|---|---|
| 1 | Staff theft and cash leakage | Per-shift cash reconciliation, void/refund/discount controls with PIN, immutable audit log, stock variance by staff/shift, remote owner dashboard |
| 2 | Money lost to expired stock | FEFO auto-selection, configurable expiry alerts, near-expiry value-at-risk report, "return to supplier before X months" reminders, promote/transfer workflows |
| 3 | Slow counter at peak hour means lost customers | Keyboard/scanner-first POS, sub-50 ms search, parked carts, line-busting on phones, one-key tender (§4) |
| 4 | Hours spent typing deliveries and counting stock | Invoice ingestion with digital tick (§5), pack-photo onboarding (§6), continuous cycle counting (§7) |
| 5 | Too much cash tied up in stock, or stock-outs | Reorder suggestions from sales velocity and lead time, dead-stock report, ABC analysis |
| 6 | Supplier overcharging and errors | Price-change detection vs last purchase on every invoice, short/over-delivery claims |
| 7 | Not knowing today's real profit | Live gross margin using batch-level cost, daily summary pushed to the owner's phone |
| 8 | Credit customers who don't pay | Customer accounts with credit limits, ageing, reminders |
| 9 | Fear of NDA/URA trouble | Auto-generated Prescription Book and Classified Drugs Book, licence-renewal reminders, inspection-ready report pack, EFRIS e-receipts |
| 10 | Privacy and dependence on a vendor | Runs fully offline on own PC; encrypted backup to own Google Drive; offline-verifiable licence; data export any time |

### 1.3 Regulatory requirements (Uganda)

> **Important caveat for the implementer:** The *National Drug and Health Products Authority
> (NDHPA) Act, 2026* was assented to around April 2026 and replaces the NDA framework under the
> National Drug Policy and Authority (NDP/A) Act, Cap. 206. Its regulations are not yet fully
> available to us. The rules below come from **Cap. 206 and its 2014 regulations**, which remain
> the best available baseline. **Encode all of them as configurable rule packs (§9.1).** The
> product owner, a pharmacist, must sign off on each rule before release. **[VALIDATE]**

**From the NDP/A Act, Cap. 206 (text verified from the Laws.Africa consolidation):**

| Provision | Requirement | System behaviour |
|---|---|---|
| s.12 | Drugs are classified as **Class A, B (Group I/II), C (Group I/II)** per the First to Third Schedules. A mixture takes the strictest class of its ingredients. | Each product carries a regulatory class. Compounded items inherit the strictest class. |
| s.13(1) | Only a registered pharmacist (or medical practitioner, dentist or vet) may supply or dispense *restricted* drugs. A licensed seller may supply drugs *other than Class A/B*. | Licence-type profile (pharmacy vs drug shop) restricts sellable classes. POM sales need a *pharmacist on duty* and pharmacist approval. |
| s.13(4)(a) | A dispensed restricted drug must be **labelled with the name and address of the supplier**. | Dispensing labels always print the pharmacy name and address. |
| s.13(4)(b) | Within **24 hours** of supply, enter in the **Prescription Book**: date; ingredients and quantity; patient name and address; prescriber name and address. | Auto-generated from sales. During peak hours, staff may finish the details later, but the system nags until the entry is complete and escalates at 24 h (§4.6). |
| s.13(5), s.21 | Records are open to inspectors. Fully dispensed prescriptions are **retained 2 years** on the premises. | Store the Rx image plus structured data. Retention is 2 years or more (default 5, §9.3). Inspector view. |
| s.18 | Loss of Class A/B drugs **or their records** must be reported. | "Report loss" workflow produces a pre-filled report. |
| s.20 | Class A and Class B Group I drugs only against a **valid prescription**. Validity requires: indelible, dated, signed; prescriber name, qualification and address; patient name and address; total amount and dose; not already fully dispensed. Repeats only if the number of repeats and intervals are stated. | Rx capture form with these fields as a checklist. Repeat/refill tracking. Blocks re-dispensing a fully dispensed Rx. |
| s.21(a) | The supplier endorses the Rx with the supply date and supplier name and address. | Print an endorsement stamp or label option. |
| s.24 | **Classified Drugs Book** for Class A, B and C Group II: *before* supply, record drug name and qty; requester name and address; purpose; **recipient's signature**; date. Signed orders are kept 2 years. | Inline mandatory mini-form at the POS. Signature captured on a touchscreen or tablet, or typed name plus ID number. It cannot be deferred, because the law says "before". |
| s.25 | Prescribed container and label. | Label templates (§4.5). |
| s.11 | Imported drugs are labelled, known and prescribed by their **International Nonproprietary Name (INN)**. | Every product links to an INN/generic. Search works by generic and by brand. |

**From the NDP/A (Licences) Regulations, 2014:** The wholesale part requires records of receipts
with supplier, quantity, **batch numbers and expiry dates**, and keeping records of **rejected
and expired drugs for at least 5 years**. We could not read the retail-pharmacy part (regulations
on dispensing, equipment, reference books and records). **[VALIDATE]** We apply the wholesale
batch, expiry and 5-year rules to retail as a conservative default.

**NDA Good Pharmacy Practice (GPP) inspections.** The NDA uses an indicator-based inspection tool
built on WHO/FIP GPP. In the public-sector version it has 67 scored indicators: 10 critical, 20
major and 37 minor, across four domains. The domains are **premises, dispensing quality, stores
management and operating requirements**. Certification requires passing every critical indicator
and failing at most 7 major ones. Two findings matter for software: **labelling** is a critical
indicator most facilities fail, and **storage and recording of expired medicines** was the top
major gap. Our "Inspection Readiness" dashboard (§9.2) mirrors these four domains.

**Controlled substances.** The *Narcotic Drugs and Psychotropic Substances (Control) Act* was
enacted in 2016 and re-enacted in 2023/2024 after a court challenge. Implement a standard
**controlled-drug register** with a running balance per drug and per batch, plus mandatory
reasons for every movement. **[VALIDATE]** Confirm the exact current register format.

**Pharmaceutical Society of Uganda (PSU).** The Code of Conduct requires professional
supervision. The system supports "pharmacist on duty" sign-in, pharmacist-only approvals, and
reminders for each pharmacist's annual practising-licence renewal.

**Data Protection and Privacy Act, 2019.** Health data is **"special personal data"** (s.9).
Entities processing it must register with the Personal Data Protection Office (PDPO) and appoint a
data protection officer. Registration is the client's obligation. The system enables compliance
by design:
- minimal patient fields (name and phone are optional for OTC sales)
- consent capture
- role-based access to patient data
- encryption of backups and sync
- export and erase on request
- access logging

**URA EFRIS.** E-receipts and e-invoices are issued under s.73A of the Tax Procedures Code Act.
VAT-registered and designated taxpayers must issue fiscal receipts. URA offers a
**system-to-system API** that supports online and offline modes. It requires onboarding, keys and
device registration, and returns a Fiscal Document Number (FDN), verification code and QR code to
print. Many medicines are VAT-exempt, but registered clients still need EFRIS. Build EFRIS as an
optional module (Phase 3). **[VALIDATE]** Use URA's current System-to-System guide.

### 1.4 International standards (WHO / FIP)

- **FIP/WHO Joint Guidelines on Good Pharmacy Practice** (WHO TRS 961, Annex 8, 2011). Its four
  roles are: (1) prepare, obtain, store, secure, distribute, administer, dispense and dispose of
  medical products; (2) provide effective medication therapy management; (3) maintain and improve
  professional performance; and (4) contribute to improving the health system and public health.
  These map to procurement and storage, dispensing with labels and counselling, staff licence
  tracking, and pharmacovigilance and recall.
- **WHO Good Storage and Distribution Practices** (TRS 1025, Annex 7, 2020). This covers FEFO
  issuing, segregating and quarantining expired, damaged or recalled stock, temperature monitoring
  and records, recall procedures, and traceability by batch.
- **GS1 standards.** Around 70 countries use GS1 DataMatrix for medicine traceability. It encodes
  the GTIN (01), expiry (17), batch (10) and serial number (21). Rwanda, Nigeria and Ethiopia
  mandate GS1 identifiers. Uganda's Ministry of Health is considering GS1 for traceability, but no
  mandate has been confirmed yet. **Design for GS1 now.** Many imported packs already carry
  DataMatrix codes, and one scan can fill in product, batch and expiry. This is our biggest lever
  for fast receiving and stock counts.

---

## 2. Product scope

### 2.1 Users and roles

| Role | Typical person | Key permissions |
|---|---|---|
| Owner | Business owner (may not be a pharmacist) | Everything; remote dashboard; approves write-offs; sees costs and profit |
| Pharmacist-in-charge | Registered pharmacist | Approves POM/Class A–B sales, controlled register, Rx validation, regulatory reports |
| Dispenser/Technician | Pharmacy technician or nurse (drug shops) | Sales within licence class limits, labels, receiving |
| Cashier | Counter staff | Sales and tender only; no cost visibility; voids need a PIN |
| Stock clerk | Store staff | Receiving and counting only |

- Roles are configurable.
- Fast user switching uses a **4–6 digit PIN** (shared counter PCs are the norm).
- Every action records the acting user, and the approving user where one applies.

### 2.2 Module list

| Module | MVP (Phase 1) | Later |
|---|---|---|
| Product catalogue (generic/brand/strength/form/pack/units/class/GTIN) | ✅ | Seeded national catalogue |
| Batches and stock ledger (FEFO) | ✅ | Serial-level tracking |
| POS / sales / tender / receipts | ✅ | Line-busting, MoMo API |
| Receiving (GRN): manual smart grid, CSV/Excel, digital PDF | ✅ | Photo/OCR, templates, VLM |
| Expiry, low-stock and licence alerts | ✅ | SMS/WhatsApp delivery |
| Users, roles, PIN, audit log | ✅ | |
| Basic reports (sales, profit, stock value, expiry) | ✅ | Forecasting, ABC/VED |
| Backup: local file and Google Drive (encrypted) | ✅ | |
| Stock taking (cycle counts, multi-device) | Phase 2 | Pill counting R&D |
| Pack-photo product onboarding | Phase 2 | |
| Prescription Book, Classified Drugs Book, labels | Phase 2 | Multi-language labels |
| LAN multi-till sync | Phase 2 | |
| Customers, credit accounts | Phase 2 | Insurance claims |
| Cloud sync, owner mobile dashboard, multi-branch | Phase 3 | |
| EFRIS, mobile money integration | Phase 3 | |
| Clinical checks (interactions, allergies) | Phase 4 | |

### 2.3 Non-goals (for now)

- Wholesale/distribution ERP, manufacturing, full accounting (export to accounting tools
  instead), and hospital in-patient pharmacy.
- Training our own foundation model. We use open-weight models and may fine-tune them.

---

## 3. Architecture

### 3.1 Principles

1. **Local-first.** The local database is the source of truth for that device. The UI never waits
   on the network. Everything works with the cable unplugged.
2. **No runtime service dependencies.** No feature may *require* a third-party SaaS: no Firebase,
   no Supabase-only features, no OpenAI, no Auth0. Open-source *libraries* (pinned and bundled)
   are fine. Optional integrations such as SMS gateways, EFRIS and MoMo are plugins.
3. **Append-only ledger.** Every change is an immutable event. Current state (stock on hand,
   prices) is a projection. This gives us an audit trail regulators like, conflict-free sync for
   quantities, and tamper evidence.
4. **Thin, swappable server.** The cloud is a relay and backup for encrypted or plain events plus
   attachments. All business logic lives in the shared TypeScript core.
5. **Built for real conditions.** It must run on a **4 GB RAM Windows 10 PC** and a **cheap Android
   phone**. It must survive power cuts mid-sale without corrupting or losing data, and it must
   tolerate intermittent internet.

### 3.2 Delivery shells: answering "web app or desktop app first?"

Build **both from day one from one codebase**. The cost of the second shell is small.

| Shell | Tech | Why | Limitations |
|---|---|---|---|
| **PWA** (Chrome/Edge, Windows/Android/macOS/ChromeOS) | React + Vite + service worker; SQLite-WASM on OPFS in a Web Worker | Zero-install trial, works fully offline once installed, phone camera for scanning/counting, Web Share Target lets users share an invoice photo straight from WhatsApp into the app | Browser storage can be evicted or cleared. Mitigate with `navigator.storage.persist()` and mandatory auto-backup. Printing and drawer control are limited. |
| **Desktop** (Windows first; macOS/Linux too) | Tauri 2 (Rust) wrapping the same UI; native SQLite file | Durable data file, direct ESC/POS printing and cash drawer, LAN hub server, local VLM sidecar, auto-update, small installer (~10–20 MB) | Windows code-signing certificate needed to avoid SmartScreen warnings (budget for it) |

- **Windows without owning Windows.** GitHub Actions `windows-latest` builds `.msi`/`.exe`
  installers. Test on a cheap Windows laptop or VM before releases.
- **Recommended client setup.** A desktop app on the main till PC acts as the hub. Phones and
  tablets run the PWA for scanning, stock counts and line-busting.

### 3.3 Tech stack (decisions)

| Concern | Choice | Notes |
|---|---|---|
| Language | TypeScript everywhere (Rust only inside the Tauri shell) | |
| Monorepo | pnpm workspaces + Turborepo | |
| UI | React 19, Vite, TanStack Router + Query, Tailwind CSS, Radix-based components | Keyboard-first; virtualised lists |
| Local DB | SQLite everywhere: `@sqlite.org/sqlite-wasm` (OPFS SAH-pool VFS) in a worker for PWA; native SQLite via Tauri for desktop | One schema, one migration set |
| Query layer | Kysely with two dialect adapters (wasm worker, Tauri IPC) | Type-safe SQL, no heavy ORM |
| Search | In-memory index in a worker (MiniSearch or custom trigram + prefix index) | See §4.2 |
| Barcodes | `zxing-wasm` (EAN-13, Code128, DataMatrix, QR) + HID scanner input | Native `BarcodeDetector` is missing on Windows Chrome |
| PDF | `pdf.js` (text + coordinates) | |
| OCR | PaddleOCR PP-OCR detection + recognition models via `onnxruntime-web` (WASM; WebGPU when available) | Official `@paddleocr/paddleocr-js` or ONNX models directly |
| Local VLM (desktop) | llama.cpp `llama-server` sidecar, GGUF models, JSON-schema/grammar-constrained output | Candidate models in §5.4 |
| Cloud | Cloudflare Workers + **Durable Objects (SQLite storage), one object per pharmacy tenant** + R2 (attachments) + D1 (global accounts/licences) | Tenant isolation by design, near-zero idle cost, WebSockets |
| Self-host server | Same sync protocol on Bun/Node + SQLite (Docker image) | For clients/partners who refuse any cloud |
| Testing | Vitest (core), Playwright (E2E), golden-file tests for document parsing | |
| i18n | English first; i18n framework from day one (labels in Luganda, Runyankole, Swahili later) | |

**Why not PowerSync, ElectricSQL or Zero?** They are good, but they add a server component and a
vendor roadmap we don't control. Triplit, for example, stalled after an acquisition. Our data is
naturally a ledger, so a small custom op-log sync is simpler and fully ours. If custom sync
becomes a time sink, PowerSync's self-hosted edition is the fallback.

### 3.4 Data & sync design

**Event (operation) record**, stored locally in `ops` and replicated:

```ts
type Op = {
  id: string;            // ULID (time-sortable, globally unique)
  tenantId: string;      // pharmacy
  branchId: string;
  deviceId: string;
  hlc: string;           // hybrid logical clock "<wallms>-<counter>-<deviceId>"
  actorUserId: string;
  approverUserId?: string;
  type: string;          // e.g. "sale.completed", "batch.received", "product.updated"
  payload: unknown;      // versioned, zod-validated
  schemaVersion: number;
  prevHash: string;      // hash chain per device → tamper evidence
  hash: string;          // sha256(prevHash + canonical(op without hash))
};
```

**Projections** are ordinary SQLite tables updated inside the same transaction as the op insert.
Examples: `products`, `batches`, `stock_levels`, `sales`, `prescription_book`. You can rebuild
any of them from `ops`, and a "rebuild projections" admin tool must exist.

**Merge semantics:**

| Data | Rule |
|---|---|
| Stock quantities | Never stored as mutable "qty". Qty is the sum of movements per batch. Movements commute, so there are no conflicts. |
| Entity attributes (name, price, reorder level) | Last-writer-wins **per field** by HLC |
| Sales, receipts, counts | Immutable once completed. Corrections are new compensating ops (refund, adjustment) and are never edits. |
| Negative stock | Possible after concurrent offline sales on two devices. Allowed, flagged, and shown in the variance report. Physical stock is the truth. |
| Document numbers | Per-device prefix plus sequence (e.g. `T1-000123`) to avoid collisions offline |

**Sync transports** implement one interface:

```ts
interface SyncTransport {
  push(ops: Op[]): Promise<{ acceptedUpTo: string }>;
  pull(cursor: string | null): AsyncIterable<{ ops: Op[]; cursor: string }>;
  putBlob?(key: string, data: Blob): Promise<void>;   // invoice images, Rx photos
  getBlob?(key: string): Promise<Blob>;
}
```

| Transport | Use case | Notes |
|---|---|---|
| `local` | Single device | No-op |
| `lan-hub` | Multiple tills in one pharmacy, no internet | Desktop app runs a tiny HTTP/WebSocket hub (Rust/axum inside Tauri). Other devices pair by scanning a QR code with hub address and pairing key. mDNS discovery is a nice-to-have. |
| `cloud` | Owner remote view, multi-branch, off-site backup | Cloudflare DO per tenant. Real-time over WebSocket. Optional **zero-knowledge mode**: payloads are encrypted client-side and the server sees only metadata. |
| `gdrive` | "Own your data": backup, restore, and slow multi-device sync without our cloud | Google OAuth with the **`drive.file` scope only** (app-created files; avoids restricted-scope verification). Writes encrypted op segments every few minutes plus a daily encrypted snapshot. |
| `file` | USB/offline backup and migration | Single encrypted `.dawabak` file (SQLite `VACUUM INTO`, compressed, then encrypted) |

**Encryption.**
- Backup and zero-knowledge keys are derived from a passphrase with Argon2id, plus a printable
  **recovery key** (24 words or a QR code).
- AES-256-GCM. Losing both the passphrase and the recovery key means losing the backup, so the UI
  says this plainly.

**Restore flow.** On a new PC: install the app, choose "Restore from Google Drive" or "Restore
from file", enter the recovery key, and the full system is back. **[Acceptance test]**

**Licensing.** Licences are Ed25519-signed licence files, verifiable offline, carrying tenant,
expiry, branch count and feature flags. The app keeps working read-only (sales still allowed) for
a grace period after expiry. There is no phone-home requirement.

### 3.5 Repository layout

```
/apps
  /web            React PWA (also the Tauri frontend)
  /desktop        Tauri 2 shell: Rust (SQLite, printing, lan-hub, llama sidecar, updater)
  /cloud          Cloudflare Worker + Durable Objects + R2
  /selfhost       Bun/Node sync server (Docker)
/packages
  /core           Pure TS domain logic: ops, reducers/projections, FEFO, pricing, units, rules
  /db             Schema, migrations, Kysely dialects (wasm worker, tauri)
  /sync           HLC, op log, transports, encryption, backup/restore
  /ingest         Invoice & pack pipelines: pdf, ocr, layout, parsers, templates, matcher
  /search         Product search index
  /rules          Regulatory rule packs (Uganda Cap 206 baseline) + engine
  /ui             Shared components, keyboard shortcut system
  /print          Receipt/label templates (ESC/POS + HTML/PDF)
/data
  /seed           Catalogue seeds (INN list, dosage forms, units, Uganda EML/NDA register import scripts)
  /fixtures       Test invoices, pack photos + ground truth (see §5.6)
/docs             This plan, ADRs, rule-pack sign-off records
```

### 3.6 Core data model (projections; abbreviated)

```
products(id, generic_id, brand_name, strength_value, strength_unit, dosage_form, route,
         manufacturer, nda_reg_no, reg_class, is_controlled, cold_chain, storage_note,
         therapeutic_class, lasa_flag, vat_code, efris_commodity_code, active, ...)
generics(id, inn_name, synonyms[])                      -- e.g. paracetamol ← "pcm", "acetaminophen"
product_units(product_id, level, name, base_qty, sell_price, barcode, splittable)
                                                        -- box(100) → strip(10) → tablet(1); base = tablet
product_barcodes(product_id, code, symbology, unit_level)   -- multiple GTINs/EANs per product
suppliers(id, name, tin, phone, return_policy_months, ...)
supplier_item_aliases(supplier_id, supplier_code, supplier_desc_norm, product_id, unit_level)
batches(id, product_id, batch_no, expiry_date, gtin, supplier_id, cost_per_base_unit,
        received_at, status[available|quarantined|recalled|expired|damaged], location_id)
stock_movements(id, op_id, batch_id, qty_base, type[receive|sale|refund|adjust|transfer_in|
        transfer_out|return_supplier|expire_writeoff|damage|dispose], ref_type, ref_id, reason)
stock_levels(batch_id, qty_base)                        -- projection of movements
locations(id, branch_id, code, name)                    -- shelves/bins (printable QR)
sales(id, number, branch_id, device_id, cashier_id, customer_id?, status, subtotal, discount,
      tax, total, rounding, created_at, shift_id, efris_fdn?)
sale_lines(sale_id, product_id, batch_id, unit_level, qty, qty_base, unit_price, discount,
           cost_base, rx_id?, label_instructions?)
payments(sale_id, method[cash|momo_mtn|momo_airtel|card|credit|insurance], amount, ref)
shifts(id, user_id, device_id, opened_at, closed_at, opening_float, counted_cash, expected_cash)
customers(id, name?, phone?, allergies?, credit_limit, consent_at?)
prescriptions(id, patient_*, prescriber_name, prescriber_qualification, prescriber_address,
              date, image_blob_key, repeats_allowed, repeat_interval_days, times_dispensed, status)
prescription_book(id, sale_line_id, date, ingredients, qty, patient_name, patient_address,
                  prescriber_name, prescriber_address, completed_at?, due_at)
classified_drugs_book(id, sale_line_id, drug, qty, requester_name, requester_address,
                      purpose, signature_blob_key | signed_order_ref, date)
controlled_register(id, product_id, batch_id, movement_id, balance_after, reason, witness_id?)
grn(id, supplier_id, invoice_no, invoice_date, document_blob_keys[], status, totals, verified_by)
grn_lines(grn_id, product_id, batch_no, expiry, qty, unit_level, unit_cost, free_qty,
          ocr_confidence, verified, discrepancy_qty, discrepancy_reason)
count_sessions(id, type[cycle|full|zone], scope, blind, started_at, snapshot_hlc, status)
count_entries(session_id, device_id, user_id, location_id, batch_id|product_id, qty_base, at)
alerts(id, type, entity_ref, due_at, severity, status, snoozed_until)
alert_rules(id, type, scope[global|category|product], threshold_days/qty, channels)
licences(id, kind[premises|pharmacist_practising|staff_cert|efris_cert], holder, expires_on)
temperature_logs(id, location_id, reading_c, at, user_id)
audit_view → derived from ops
```

Money is an **integer UGX** (no decimals). Quantities are **integer base units**. Dates use the
**Africa/Kampala** timezone. Display dates as dd/mm/yyyy and expiries as MM/YYYY.

---

## 4. POS: speed at peak hour

### 4.1 Targets (acceptance criteria)

These are measured on a 4 GB RAM Windows 10 PC with 20,000 products and 2 years of sales:

| Metric | Target |
|---|---|
| Keystroke to search results rendered | **< 50 ms** (p95) |
| Scan to line added | **< 100 ms** |
| 3-item cash sale, from first keystroke to receipt printing (non-blocking) | **< 10 s**, **≤ 12 keystrokes/scans**, zero mouse use |
| Cold start to ready-to-sell | < 3 s (desktop), < 4 s (PWA) |
| Power cut mid-sale | Completed sales are never lost. An in-progress cart is restored on restart. |

### 4.2 Search that understands a pharmacy counter

- The **in-memory index** lives in a worker and is rebuilt incrementally from ops.
- It matches on **brand, generic/INN, synonyms, local and trade names** ("pcm" → paracetamol,
  "flagyl" → metronidazole, "coartem" → artemether/lumefantrine), **strength** ("amox 500"),
  **form** ("syr", "susp", "inj"), and **barcode**.
- Typo tolerance comes from trigram similarity and edit distance. Prefixes match instantly.
- Results are **ranked** by text score, then by this branch's sales frequency (with recency and
  time-of-day weighting), then by in-stock status.
- Out-of-stock items show greyed out with "last sold / on order" and a **"suggest alternative"**
  link: the same generic, strength and form.
- Expired-only stock is not sellable (a hard block, §4.4).
- The synonym table is editable by the pharmacy, and the app learns new synonyms from search
  terms that lead to a sale.

### 4.3 Counter interaction design

- **Keyboard-first.**
  - Search is always focused. Enter adds the top hit, and arrow keys move through results.
  - Typing `3*amox` adds 3. `+`/`-` change qty. `Tab` cycles the unit (box → strip → tablet).
  - `F2` opens the customer, `F4` parks the cart, `F8` opens tender, `F9` gives exact cash,
    `F10` opens MoMo, and `Esc` cancels.
  - The shortcut map is shown on screen and can be configured.
- **Scanner input.**
  - USB and Bluetooth HID scanners are detected by inter-key timing, so no focus is required.
  - A GS1 DataMatrix scan selects the *exact batch* and checks its expiry. An EAN scan picks the
    product, and FEFO picks the batch.
- **Automatic FEFO batch choice.** The cashier never chooses a batch unless they scan one or
  override it, and an override is logged.
- **Unit-of-measure selling.**
  - Loose tablets, strips and boxes are priced per level.
  - When a strip or box is opened to sell loose, the system breaks it automatically. Stock is
    held in base units, so no "break pack" step is needed.
  - Bottles and other non-splittable units cannot be split.
- **Dosage shorthand.**
  - Typing `1x3x5` on a line produces "Take 1 tablet 3 times a day for 5 days", which prints on
    the label.
  - Qty auto-suggest is 15 tablets.
  - Common regimens are saved as presets, such as an adult AL course.
- **Parked carts.** Several customers can be served at once in tabs. Parked carts survive a
  restart.
- **Line-busting.**
  - An assistant with the PWA on a phone builds a cart while walking the queue. It appears on the
    till by a short number or QR, and the cashier only takes payment.
  - This works on the LAN hub without internet.
- **Favourites grid.** A touch grid of the top 30 sellers, auto-generated per branch and editable.
- **Bundles.** Kits such as "malaria pack" or "cold & flu".
- **Tender.**
  - One-key exact cash, plus quick note buttons (1k, 2k, 5k, 10k, 20k, 50k UGX) with change
    shown large.
  - Split payments. MoMo with the transaction reference captured. Customer credit.
  - Configurable rounding to the nearest 50/100/500 UGX.
- **Customer optional.** The default is an anonymous quick sale. A phone-number lookup brings up
  the history and a "repeat last purchase" button for chronic patients.
- **Receipts.**
  - Thermal ESC/POS 58/80 mm, printed in the background so the counter never waits.
  - Other options: no print, or a WhatsApp/SMS receipt through the phone's share sheet (no paid
    API needed).
- **Voids, refunds, discounts and price overrides** need permission or a manager PIN. All are
  logged with a reason.

### 4.4 Hard safety blocks at the POS

These blocks keep the pharmacy within the law:
- Expired batches cannot be sold, and recalled or quarantined batches cannot be sold.
- Classes beyond the licence type are blocked. A drug shop cannot sell Class A/B.
- Class A and Class B Group I need an Rx attached, or a "pharmacist emergency supply" override
  that is logged and reported.
- Class A, B and C Group II need a Classified Drugs Book entry before completion.
- Controlled drugs update the running-balance register.
- A POM sale needs a pharmacist on duty. If none is signed in, the sale is blocked, or an override
  is logged, depending on the rule pack.

### 4.5 Labels

- The label prints:
  - patient name (if known)
  - drug (generic, brand and strength)
  - dose instructions from the shorthand
  - qty
  - date
  - pharmacy name and address (s.13(4)(a))
  - dispenser initials
  - standard warnings ("Keep out of reach of children", "Shake well", "Complete the course")
- It prints on a thermal label printer or plain sticker sheets.
- Instruction language is switchable. English comes first; Luganda and other languages are added
  in Phase 4 with pharmacist-reviewed translations.
- Pictogram option for low-literacy patients, as a later phase.

### 4.6 Compliance without slowing the queue

- **Prescription Book.** The law allows 24 hours (s.13(4)(b)). The entry is created from the sale
  automatically with whatever was captured. Missing patient or prescriber fields go to a
  **"Complete records" task list**, and a badge counts down to 24 h. The pharmacist-in-charge gets
  an alert at 20 h, and the entry is flagged as overdue at 24 h.
- **Classified Drugs Book.** The law says "before supply", so this cannot be deferred. To keep it
  fast:
  - a 4-field mini-form
  - name/address autocomplete from previous customers
  - signature on the touchscreen, or "signed order" reference mode

---

## 5. Invoice ingestion: "the digital tick"

### 5.1 The workflow (mirrors how hospital stores already work)

1. **Capture.** Any of:
   - photo(s) taken in-app, guided by a document frame
   - PDF upload
   - Excel/CSV
   - **share from WhatsApp** (PWA Web Share Target / desktop drag-and-drop)
   - *cloud mode:* email forwarding to a per-pharmacy address (Phase 3)
2. **Extract.** The pipeline (§5.2) produces a structured draft GRN: supplier, invoice no, date,
   and lines with description, pack, qty, free qty, unit cost, amount, batch and expiry.
3. **Match.** Each line is matched to a catalogue product and unit level (§5.3).
4. **Verify: the digital tick.**
   - A side-by-side screen shows the invoice image with highlighted regions next to an editable
     grid.
   - The staff member physically counts the goods and ticks each line ✔.
   - If the count differs, they enter the received qty. The discrepancy is recorded with a reason
     (short, damaged, wrong item), and a supplier claim/credit note is drafted.
   - Low-confidence cells are amber and must be confirmed. The rest is pre-ticked-ready.
   - **Optional scan-to-tick:** scanning a box's GS1 DataMatrix auto-ticks the matching line and
     fills or validates its batch and expiry.
5. **Check.** These run automatically before posting:
   - Arithmetic: qty × price = amount, and the sum equals the invoice total, including
     discounts and VAT lines.
   - Duplicate invoice (same supplier and invoice no).
   - Expiry plausibility: in the future, and beyond the pharmacy's minimum acceptable shelf life,
     for example "reject < 6 months". **Short-dated stock is flagged before acceptance.**
   - Price change vs the last purchase above a configurable threshold (default ±10%). **This
     catches supplier overcharging.**
6. **Post.** Posting creates batches and stock movements, updates the cost, proposes new selling
   prices from markup rules (the owner accepts all or edits), records the supplier payable, and
   archives the original document.
7. **Learn.** Corrections update supplier templates and item aliases. With consent, the image
   plus the verified JSON are stored as training data (§5.5).

**Target [VALIDATE in Phase 0]:** A 20-line invoice from a *known* supplier is verified and
posted in **under 2 minutes**, vs an estimated 15–20 minutes of manual typing.

### 5.2 Extraction pipeline (tiered: cheapest and most exact first)

```
input ──► [T0] Structured? (CSV/XLSX/digital PDF text layer) ──yes──► table reconstruction ─┐
   │                                                                                          │
   └─no─► preprocess (edge detect, perspective-correct, deskew, denoise, contrast)            │
            ──► [T1] on-device OCR: PaddleOCR det+rec (ONNX, browser/desktop)                  │
                   → words + boxes → layout/table reconstruction (rows by y-clustering,       │
                     columns by header keywords + x-ranges)                                    │
            ──► [T2] (optional, desktop) local VLM → JSON constrained by invoice schema        │
            ──► [T3] (optional, opt-in) our hosted open-weight VLM, same schema               │
                                                                                               ▼
                         supplier template (if known) → field mapping → normaliser → validator
```

- **T0 (no AI, exact).** Many Ugandan wholesalers print invoices from accounting systems, so the
  PDF has a text layer. pdf.js gives text with coordinates, and we rebuild the table
  algorithmically. Excel/CSV gets a column-mapping wizard, which is remembered per supplier.
- **Supplier templates (the key practical insight).** A pharmacy buys from a small set of
  recurring wholesalers, typically 3–10. After the first verified invoice from a supplier, we
  store a template with:
  - header anchors (supplier name and TIN)
  - column header keywords and x-ranges
  - row patterns
  - date and expiry formats
  - batch regex
  - pack notation

  Later invoices from that supplier use the template, which is deterministic, fast and very
  accurate. AI is mainly needed for *new* layouts and messy photos.
- **T1** runs everywhere, including phones and low-end PCs, and fully offline. Models are about
  10–20 MB and are downloaded once and cached.
- **T2** is used when the hardware allows it (detected at runtime) and the user enables it.
- **T3** is used only when the client opts in, for example "use cloud AI for hard documents". It
  runs *our* inference server with open weights, so there is no third-party AI provider. Images
  are deleted after processing unless training consent was given.

**Normaliser rules** (with unit tests for each):
- Expiry formats: `03/28`, `03/2028`, `MAR-28`, `2028-03`, `EXP 03.2028`. An expiry without a
  day means the end of that month.
- Pack notation: `10x10`, `100's`, `1x100`, `30ML`, `BOX/100`, `STRIP 10`.
- Strength: `500mg`, `500 MG`, `0.5g`, `250mg/5ml`, `80/480`.
- Money: commas, `UGX`, `/=`.
- Batch: alphanumeric. Strip labels such as `B.No`, `Batch`, `Lot`.

### 5.3 Product matching

Candidates are tried in this order, stopping at the first confident hit:
1. **Supplier item code or description alias** (learned and exact).
2. **GTIN**, if present on the invoice or scanned.
3. **Fuzzy match.** Parse each line into {generic or brand tokens, strength, form, pack}. Score
   against the catalogue with token similarity, an exact strength match required, and form
   compatibility.
4. **Ask once.** Show the top 5 candidates and a "create new product" option pre-filled from the
   line. **Remember the choice forever** as an alias.

### 5.4 Is offline AI feasible? Yes. Model shortlist to benchmark in Phase 0

| Candidate | Size | Runs where | Notes |
|---|---|---|---|
| PaddleOCR PP-OCR (det+rec), ONNX | ~10–20 MB | Browser (WASM/WebGPU), desktop | Baseline OCR. Official JS SDK exists. Deterministic. |
| RapidOCR / Tesseract | small | CPU | Fallback baselines |
| **GLM-OCR** | 0.9B, MIT licence | Desktop via llama.cpp GGUF (Q8) | Document parser. Reported to be a few seconds per page on CPU **[VALIDATE]**. Try schema-guided prompts. |
| **PaddleOCR-VL** | ~0.9B | Desktop; community WebGPU builds exist | Strong tables |
| Small Qwen-VL-class model (2–4B) | 2–4B | Desktop with 8 GB+ RAM or GPU | Better reasoning over messy layouts; slower |
| granite-docling / SmolDocling | ~0.25B | CPU/browser | Very small; good document-to-markdown structure |

The model landscape changes monthly. **Choose by benchmark (§5.6), not by hype**, and keep the
model behind an `Extractor` interface so it can be swapped:

```ts
interface Extractor {
  id: string;
  available(): Promise<boolean>;                    // hardware/feature detection
  extractInvoice(pages: ImageOrPdf[]): Promise<DraftInvoice & { confidences: CellConfidence[] }>;
}
```

### 5.5 Data flywheel (instead of training from scratch)

- Every verified GRN produces a gold-labelled example: an image paired with the verified JSON.
- With explicit client consent (opt-in, off by default, stated in the DPPA privacy notice), we
  collect these examples.
- Phase 4: run a LoRA fine-tune of the chosen small VLM on Ugandan pharmacy invoices and pack
  photos, then ship it as a model update. This costs little compared with training from scratch.

### 5.6 Phase-0 evaluation harness (must exist before choosing models)

- Collect **at least 40 real invoices from at least 6 Ugandan suppliers**. Mix digital PDFs,
  scans, and phone photos taken in bad light. Also collect **at least 60 pack photos**: front,
  batch/expiry side, and barcode.
- Write ground-truth JSON for each, stored in `/data/fixtures`. Redact any personal data.
- Measure:
  - line detection recall
  - field-level accuracy (batch, expiry, qty, unit cost)
  - product-match accuracy
  - seconds per page on the target low-end PC
  - **human verification time**, which is the metric that matters
- Run the harness in CI as a regression test. Any parser change that drops accuracy fails the
  build.

---

## 6. Pack-photo product onboarding (new brands)

1. **Capture.**
   - The user photographs the pack front, then the side with batch and expiry. Both shots are
     guided with an on-screen frame.
   - The app continuously scans for barcodes and DataMatrix codes while the camera is open.
2. **Decode.**
   - A GS1 DataMatrix gives the GTIN, batch, expiry and serial number exactly.
   - An EAN-13 gives the GTIN only.
3. **Read text.** OCR runs, plus the VLM tier if available. It looks for:
   - **brand name** (largest or most salient text)
   - **INN/generic**, matched against the INN dictionary
   - **strength**
   - **dosage form**
   - **pack size**
   - **manufacturer**
   - **NDA registration number** (pattern like `NDA/MAL/HDP/…`) **[VALIDATE pattern]**
   - **batch, expiry and manufacturing date** from labels such as `EXP`, `Exp. Date`, `B.No`,
     `Lot`, `MFG`
4. **Enrich.** Look up the GTIN or name in the local catalogue and the national seed catalogue to
   fill the regulatory class, therapeutic class and synonyms.
5. **Confirm.** Show a pre-filled product form, with uncertain fields highlighted. One tap saves
   it, and the user can then go straight to "receive this batch".

**Known hard case.** Expiry and batch printed with dot-matrix inkjet or embossed on foil are hard
to OCR. Mitigations:
- prefer the DataMatrix
- use a tight crop guide ("place the expiry inside the box")
- smart manual entry: typing `0328` becomes 03/2028
- learn which side of the pack each manufacturer prints on

**Seed catalogue.** Build an importer for Uganda's *Essential Medicines and Health Supplies List
(EMHSLU)* and the NDA/NDHPA published register of human medicines (registration numbers,
INN, strength, form, manufacturer). Most products will then be "found" rather than typed.
**[VALIDATE]** Confirm the register's availability, format and reuse terms.

---

## 7. Stock taking, reinvented

Stock taking is hectic because it is done **rarely, all at once, by hand, while the shop is
closed**. We turn it into something **continuous, distributed, scanner-driven and
movement-aware**.

1. **Continuous cycle counting (default mode).**
   - Each day the system proposes about 10–20 items to count. They are prioritised by:
     - ABC value (A items counted most often)
     - controlled or high-theft items
     - recent variances
     - near-expiry batches
     - items not counted in N days
   - Counting takes about 5 minutes a day. A full annual count becomes a formality or is no longer
     needed.
2. **Multi-device zone counting for full counts.**
   - The store is split into zones/shelves, each with a printable QR code.
   - Several staff count at once on their phones (PWA) and merge live through the LAN hub or
     cloud.
   - A progress board shows which zones are done.
3. **Blind counts.** Counters do not see the expected qty, which removes bias. Variance review
   comes after the count.
4. **Scan-driven batch capture.**
   - A DataMatrix scan records product, batch and expiry, and each further scan adds 1.
   - An EAN scan picks the product, then the user chooses a batch from a short list sorted by
     expiry, or snaps the expiry.
   - Counting keeps cleaning the batch and expiry data as it goes.
5. **Mixed-unit entry.** Entering "3 boxes + 4 strips + 7 tabs" gives the base total
   automatically.
6. **No need to close the shop.**
   - At count start the system snapshots the HLC for that item or zone.
   - Sales that happen *during* the count are reconciled automatically: expected = snapshot qty
     − movements since snapshot.
7. **Variance workflow.**
   - Variances above a threshold need a recount by a different user.
   - Approval needs a manager PIN and a reason code.
   - The adjustment is posted as stock movements.
   - The shrinkage report covers value, item, zone, shift and staff on duty.
8. **Expiry sweep built in.** Every count flags batches inside the alert window and offers
   actions: quarantine, return to supplier, or move to the promote shelf.
9. **R&D (Phase 4): camera pill counting.** Count loose tablets on a counting tray from one photo,
   using an object-detection model run on-device. This is experimental. Ship it only if accuracy
   is 99% or better on test sets.

**Target [VALIDATE]:** A full count of a typical 1,500-SKU pharmacy is done by 3 staff with phones
in **under 3 hours without closing**. The pharmacy does mostly cycle counts after that.

---

## 8. Alerts, expiry & stock intelligence

- **Configurable expiry alert rules.**
  - Rules can be global, per category or per product, for example "alert me at 6, 3 and 1 months
    before expiry".
  - Supplier return windows are tracked: "Supplier X accepts returns up to 3 months before
    expiry; 12 items qualify, value UGX 1.2M — return by 15 Dec".
- **Expiry dashboard.**
  - Value at risk by month.
  - Actions per batch: discount or promote, transfer to another branch, return to supplier,
    quarantine.
  - At expiry, a batch auto-moves to `expired`, which blocks sales and adds it to the
    disposal-pending list with a 5-year record.
- **Low stock and reorder.**
  - Reorder point = average daily sales × lead time + safety stock.
  - Suggested order quantities are grouped by supplier. A draft PO can be shared to the supplier
    by WhatsApp or PDF.
- **Dead and slow stock** (no sale in N days), and **ABC/VED** analysis.
- **Recall handling.** Enter a recalled product and batch. The system finds on-hand stock across
  branches and quarantines it. If customers were recorded, it lists **who bought that batch**,
  which is traceability in action.
- **Licence and renewal reminders.** Premises licence, pharmacist practising licence, staff
  certificates, EFRIS certificate.
- **Cold chain.**
  - Fridge and room temperature logs: manual twice-daily entries, with a reminder if one is
    missed. Out-of-range readings (2–8 °C, or below 25/30 °C) are alerted.
  - Bluetooth sensors may be added later.
- **Delivery channels.**
  - In-app notification centre and desktop/PWA push notifications.
  - A daily owner digest sent through the phone's share sheet to WhatsApp, with no paid API.
  - Optional SMS gateway plugin.
  - All alerts can be snoozed, and every acknowledgement is logged.

---

## 9. Compliance engine & reports

### 9.1 Rule packs

Rules are declarative data plus small typed predicates in `/packages/rules`. A rule pack is
versioned and has a sign-off record (`/docs/rulepacks/UG-cap206-v1.md`, signed by the pharmacist
product owner). Example:

```ts
rule("UG.cap206.s24.classified_book", {
  when: (line) => ["A", "B", "C2"].includes(line.product.regClass),
  at: "before_sale_complete",
  require: ["classifiedDrugsBook.entry"],
  severity: "block",
  cite: "NDP/A Act Cap 206 s.24",
});
```

- The licence profile (pharmacy vs drug shop) selects the allowed classes and supervision rules.
- When the NDHPA 2026 regulations are published, we add a `UG-ndhpa2026-v1` pack. No code changes
  should be needed for most updates.

### 9.2 Inspection readiness

- The dashboard follows the NDA GPP domains:
  - **Premises:** licence validity, temperature-log completeness.
  - **Dispensing:** label compliance rate, Rx records completeness, Prescription Book overdue
    count.
  - **Stores:** expired stock segregated and recorded, FEFO adherence, count recency.
  - **Operating requirements:** pharmacist on duty, staff licences, reference materials
    checklist.
- One-click **"Inspection pack" PDF:**
  - Prescription Book and Classified Drugs Book for a chosen period
  - controlled register
  - expired/disposed stock records
  - temperature logs
  - licence list
- Pharmacovigilance: an adverse drug reaction (ADR) quick-report form, which exports in the
  format the national pharmacovigilance centre requires. **[VALIDATE format]**

### 9.3 Retention

- The default retention for all regulatory records and documents is **5 years**. This is
  stricter than the 2-year rules in s.21/s.24 and matches the 5-year expired-drug rule.
- Retention is configurable upward only.

### 9.4 Business reports

- Shift and day close (Z-report): sales by payment method, expected vs counted cash, voids,
  discounts and refunds by user.
- Gross profit by day, product, category and staff member (batch-cost based).
- Stock valuation at cost and at retail.
- Fast/slow movers; supplier price history and performance.
- Expiry losses over time, which shows the ROI of the system.
- Customer credit ageing.
- All reports export to Excel/PDF.

---

## 10. Integrations (all optional plugins)

| Integration | Phase | Approach |
|---|---|---|
| Thermal receipt/label printers, cash drawer | 1 | ESC/POS through Tauri (USB/serial/network). Browser print fallback. |
| USB/Bluetooth barcode scanners | 1 | HID keyboard wedge |
| Google Drive backup | 1 | `drive.file` OAuth scope |
| URA EFRIS | 3 | System-to-system API. Online submit with an offline queue per URA spec. Print FDN, verification code and QR. Commodity code mapping per product. |
| Mobile money (MTN MoMo, Airtel Money) | 1 → 3 | Phase 1: record the reference and import statements for reconciliation. Phase 3: collections API (direct MTN MoMo Open API, or an aggregator as a plugin). |
| SMS (refill reminders, receipts) | 3 | Gateway plugin interface (e.g. Africa's Talking). Optional. |
| Insurance/corporate schemes | 4 | Member capture, co-pay split, claim export |
| Accounting export | 3 | CSV/Excel, QuickBooks-compatible |
| Supplier e-invoices | 4 | Publish an open JSON invoice schema so wholesalers can send structured invoices (or a QR on paper invoices). Once suppliers adopt it, no OCR is needed. **This is our long-term network effect.** |

---

## 11. Security & privacy

- **Authentication.**
  - Local users have a PIN for fast switching and a password for admin roles.
  - The owner's cloud account uses email + password + TOTP, or passkeys, implemented ourselves.
  - Devices pair by QR code.
- **Authorisation.** Role-based access control is enforced in the core command layer, not only in
  the UI.
- **Encryption.**
  - Backups and Drive sync are always encrypted, and cloud zero-knowledge mode is optional.
  - On desktop, an optional SQLCipher-encrypted database. The app recommends BitLocker.
  - Automatic lock after N minutes of inactivity.
- **Tamper evidence.** A hash chain runs over ops, and an "integrity check" report verifies it.
  Inspectors and owners can trust that records were not edited after the fact.
- **Privacy.**
  - Patient data fields are optional by default.
  - Consent is recorded with a timestamp.
  - Data subject export and erase are supported. Regulatory records are retained as the law
    requires, and patient identifiers are pseudonymised after the retention period.
- **Updates.**
  - Tauri updater with signed updates.
  - PWA service-worker updates take effect at the next idle moment, never mid-sale.

---

## 12. Roadmap

| Phase | Duration (indicative) | Deliverables | Exit criteria |
|---|---|---|---|
| **0: Discovery & spikes** | 2 weeks | Collect invoice/pack fixtures (§5.6); OCR/VLM benchmark report; SQLite-WASM/OPFS + Tauri SQLite spike behind the shared Kysely layer; hand-tune the search index on 20k synthetic products on a low-end PC; confirm regs (retail part of the 2014 regs, NDHPA 2026 status, current EFRIS guide); ADRs written | Benchmark report with a chosen T1/T2 stack; perf numbers meet §4.1 in the spike |
| **1: MVP: sell & receive offline** | 8–10 weeks | Monorepo; core ops/projections; catalogue + units + seed import; batches/FEFO; POS per §4 (without line-busting); shifts/Z-report; manual GRN smart grid + CSV/XLSX + digital-PDF T0; expiry/low-stock/licence alerts; users/roles/PIN/audit; basic reports; local and Google Drive encrypted backup/restore; PWA + Windows installer via CI | Pilot pharmacy runs real sales for 2 weeks; restore-on-new-PC test passes; §4.1 targets met |
| **2: No more typing** | 8 weeks | Photo invoice T1 + supplier templates + digital tick UI + scan-to-tick; pack-photo onboarding; stock taking (§7); Prescription Book, Classified Drugs Book, controlled register, labels; LAN hub multi-till + phone line-busting; customers & credit | §5.1 verification-time target met on the fixture set; 2+ pilot pharmacies; pharmacist sign-off on the rule pack |
| **3: Connected business** | 8 weeks | Cloud sync (Cloudflare) + owner mobile dashboard + multi-branch & transfers; EFRIS; MoMo collections; SMS plugin; T2 local VLM on desktop; T3 hosted inference (opt-in); self-host server | Owner sees live sales remotely; EFRIS sandbox certified **[VALIDATE]** |
| **4: Intelligence** | ongoing | Forecasting reorders, supplier price comparison, clinical checks (curated high-alert list first, then an interaction dataset with a clear licence), multi-language/pictogram labels, LoRA fine-tune, supplier e-invoice network, pill-counting R&D | |

---

## 13. Engineering rules for the implementer

1. **Tests are part of done.**
   - Core domain logic is pure TypeScript with high unit-test coverage. FEFO, units, pricing,
     rounding, rules and HLC merges are mandatory.
   - Golden-file tests cover every document parser and normaliser.
   - Playwright E2E covers: a sale, receiving, a count, backup/restore, and two devices syncing
     with conflicting offline sales.
2. **Commands, not ad-hoc writes.**
   - Every mutation goes through a typed command, which validates and emits ops.
   - Projections update in the same SQLite transaction as the op insert.
   - The UI never writes to tables directly.
3. **Crash safety.** SQLite runs in WAL mode. A sale is "complete" only after the commit returns.
   A kill-the-process test runs in CI.
4. **Performance budgets** from §4.1 are checked in CI with a seeded 20k-product database.
5. **Accessibility and ergonomics.** Large hit targets for touch, high-contrast mode, and
   everything reachable by keyboard.
6. **No hard-coded regulation.** Regulatory logic lives in rule packs that cite their source.
7. **Write ADRs** (`/docs/adr/NNN-title.md`) for every significant decision or deviation from this
   plan.
8. **Seed and demo data.** One command creates a realistic demo pharmacy: 2,000 products, 2 years
   of sales, and some expiring batches.
9. **Commit hygiene.** Make small PRs per module, each with a short description and screenshots
   for UI changes.

### 13.1 Reviewer checklist (what will be checked)

- [ ] Works fully offline (network disabled in DevTools / cable unplugged) for sale, receive and
      count.
- [ ] Stock is derived from movements, with no mutable qty columns written directly.
- [ ] Every mutation produces a hash-chained op, and projections can be rebuilt with identical
      results.
- [ ] FEFO picks the earliest-expiring non-expired batch. Expired, recalled and quarantined
      batches are blocked.
- [ ] Unit-of-measure maths is correct, and there is no floating-point money anywhere.
- [ ] §4.1 performance targets met on the reference DB and hardware profile.
- [ ] Rule-pack behaviour matches §1.3 and §4.4, with citations present.
- [ ] Backup → wipe → restore reproduces an identical DB (hash compare).
- [ ] Two devices with conflicting offline edits converge to the same state.
- [ ] Invoice pipeline meets the fixture accuracy and verification-time targets, with regression
      tests in CI.
- [ ] No third-party runtime service is required for any core feature.
- [ ] Personal data minimised, access-controlled and encrypted in backups.

---

## 14. Open questions for the product owner

1. **Pricing/licensing model.** Options are a one-time licence plus a yearly update fee, or a
   subscription with a cloud tier. This affects the licence-file and feature-flag design.
2. **First pilot sites.** Pharmacy, drug shop, or both? Single branch or multi-branch?
3. **Fixtures.** Can we get 40+ real supplier invoices and pack photos (§5.6) with permission?
   Which wholesalers are most common?
4. **Hardware.** What do target clients already own: PC specs, printer models, scanners?
5. **EFRIS urgency.** How many target clients are VAT-registered or designated for e-receipts?
6. **Regulatory sign-off.** Can we obtain the retail section of the 2014 Licensing Regulations,
   the current NDA/NDHPA GPP inspection checklist for private pharmacies, and any NDHPA 2026
   regulations? Who signs off the rule pack?
7. **Brand name.** The product name and domain, needed before cloud and licence work.

---

## 15. Sources

**Uganda law and regulation**
- [National Drug Policy and Authority Act, Cap. 206 (Laws.Africa consolidation via FAOLEX)](https://faolex.fao.org/docs/pdf/uga104984.pdf)
- [NDP/A (Issue of Licences) Regulations, 2014 (WHO CPCD)](https://extranet.who.int/cpcd/sites/default/files/public_file_repository/UGA_Uganda_The-National-Drug-Policy-and-Authority-Issue-of-Licenses-Regulations_2014.pdf)
- [NDP/A Registration Regulations, 2014 (FAOLEX)](https://faolex.fao.org/docs/pdf/uga171368.pdf)
- [Museveni signs National Drug and Health Products Authority law (Nile Post)](https://nilepost.co.ug/index.php/drug%20safety/338325/museveni-signs-landmark-law-establishing-national-drug-and-health-products-authority)
- [Parliament passes sweeping reforms on medicines (Parliament of Uganda)](https://fin.parliament.go.ug/news/4323/parliament-passes-sweeping-reforms-medicines)
- [Report on the NDHPA Bill, 2025 (Parliament)](https://bills.parliament.ug/attachments/HEA3-26-Report%20on%20the%20National%20Drug%20and%20Health%20Products%20Authority%20Bill,2025.pdf)
- [Narcotic Drugs and Psychotropic Substances (Control) Act 2016 (ULII)](https://ulii.org/en/akn/ug/act/2016/3/eng@2016-02-05) · [2024 Act (ULII)](https://ulii.org/en/akn/ug/act/2024/2/eng@2024-02-23)
- [Data Protection and Privacy Act, 2019 (ULII)](https://ulii.org/en/akn/ug/act/2019/9/eng@2019-05-03)
- [Ministry of Health moves to digitally track medicines (Nile Post)](https://nilepost.co.ug/health/253472/ministry-of-health-moves-to-digitally-track-medicines-and-curb-drug-theft)
- [NDA closes 350 drug shops, pharmacies (New Vision)](https://www.newvision.co.ug/news/1329971/nda-closes-350-drug-shops-pharmacies)
- [Drug shop licensing authority dispute, 2026 (Monitor)](https://www.monitor.co.ug/uganda/news/national/drug-shop-owners-caught-in-crossfire-as-nda-invalidates-ahpc-operating-licences-5673342)

**Pharmacy practice and GPP**
- [Trap et al. 2016: First regulatory GPP inspections in Uganda (PMC4857441)](https://pmc.ncbi.nlm.nih.gov/articles/PMC4857441)
- [Inter-rater reliability of GPP measures, Uganda (J Pharm Policy Pract 2018)](https://link.springer.com/10.1186/s40545-018-0161-y)
- [Bagonza et al. 2020: Drug shops in rural Uganda (PMC7488315)](https://pmc.ncbi.nlm.nih.gov/articles/PMC7488315)
- [PSU Code of Conduct for Pharmacy Practice (Scribd copy)](https://www.scribd.com/document/484967440/CODE-OF-CONDUCT-FOR-PHARMACY-PRACTICE-pdf)
- [Uganda Guidelines for Good Distribution Practices](https://www.tradebarriers.org/library/regulations/Uganda/Guidelines%20for%20Good%20Distribution%20Practices%20for%20Pharmaceutical%20Products%20in%20Uganda.pdf)
- FIP/WHO Joint Guidelines on Good Pharmacy Practice, WHO TRS 961 Annex 8 (2011); WHO Good Storage and Distribution Practices, TRS 1025 Annex 7 (2020)

**Traceability (GS1)**
- [GS1 discussion paper: global harmonisation of pharma identification](https://gs1.org/sites/gs1/files/2024-11/discussion-paper-on-global-harmonisation-of-the-identification-system-for-pharmaceutical-products-in-sri-lanka.pdf)
- [GHSC Model Regulation for Pharmaceutical Traceability 2024](https://www.ghsupplychain.org/sites/default/files/2024-04/2024%20Model%20Regulation%20for%20Pharmaceutical%20Traceability_V3.pdf)
- [NAFDAC Traceability Regulations 2024](https://nafdac.gov.ng/wp-content/uploads/Files/Resources/Regulations/REGULATIONS_2021/NAFDAC-Pharmaceutical-Products-Traceability-Regulations-2024.pdf)
- [Ethiopia traceability regulation (GS1)](https://www.gs1.org/sites/default/files/docs/healthcare/2019.Noordwijk/Presentations-Day3/01.Day3-The-new-traceability-regulation-Ethiopia-Heran-Gerba.pdf)

**Tax / payments**
- [URA: Pharmacy and drug shops](https://ura.go.ug/en/pharmacy-and-drug-shops/)
- [EFRIS SDK (System-to-System guide v1.1 reference)](https://packagist.org/packages/paybilldev/ura-efris-sdk)
- [Xero–EFRIS integration case study](https://satvasolutions.com/case-study/integration-of-xero-with-efris-for-uganda-revenue-authority-compliance)
- [Pesapal × MTN cashless payments](https://www.pesapal.com/blog/pesapal-mtn-ink-partnership-to-promote-cashless-payments-in-uganda)
- [UgaPOS buyer's guide 2025](https://ugapos.com/best-pos-software-in-uganda-2025-complete-buyers-guide-reviews)

**Document AI / OCR**
- [PaddleOCR browser deployment docs](https://www.paddleocr.ai/latest/en/version3.x/inference_deployment/cross_platform/browser.html)
- [PaddleOCR.js SDK](https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.3.2/README.md)
- [GLM-OCR paper (arXiv 2603.10910)](https://arxiv.org/html/2603.10910) · [GLM-OCR GGUF for llama.cpp](https://huggingface.co/ggml-org/GLM-OCR-GGUF/discussions)
- [PaddleOCR-VL WebGPU artifacts](https://huggingface.co/glebkudr/PaddleOCR-VL-1.6-WebGPU)
- [Best local OCR models 2026 (VDF)](https://vdf.ai/blog/best-local-ocr-models/)
- [Python OCR engines for invoices compared](https://invoicedataextraction.com/blog/python-ocr-library-comparison-invoices)

**Local-first sync**
- [Local-first sync engines 2026: ElectricSQL vs PowerSync vs Triplit](https://www.pistack.xyz/posts/2026-10-21-local-first-sync-engines-electricsql-powersync-triplit/)
- [ElectricSQL: alternatives](https://electric-sql.com/docs/reference/alternatives)
