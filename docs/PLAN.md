# Pharmacy POS & Management System: Product and Technical Plan

> **Status:** Planning document, v2 (27 Nov 2026). v2 adds the commercial model and anti-resale
> design, a pilot-first roadmap, assisted dispensing, notifications and forecasting.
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
   Chrome/Edge. The _same_ UI is wrapped in **Tauri 2** as a native Windows/macOS/Linux desktop
   app. Windows builds come from GitHub Actions, so no Windows machine is needed to develop.
4. **Document AI runs on the device first.** The fallback order is:
   1. Digital PDF, Excel or CSV, parsed exactly with no AI.
   2. Learned per-supplier templates.
   3. On-device OCR (PaddleOCR via ONNX, in the browser).
   4. An optional local small vision-language model (VLM) through a llama.cpp sidecar on desktop.
   5. Opt-in, _our own_ hosted open-weight model.

   There are no third-party AI APIs and we train no model from scratch. Every human correction
   is stored so that we can fine-tune later.

5. **Compliance is data-driven.** Uganda's new _National Drug and Health Products Authority Act,
   2026_ replaces the NDA framework, and its regulations are still emerging. Regulatory classes,
   books and rules are therefore configuration ("rule packs"), not hard-coded logic.
6. **Assisted dispensing with a deterministic rules engine.**
   - The system asks only the questions a drug needs (age, weight, pregnancy).
   - It suggests the guideline dose and checks contraindications, duplicate ingredients,
     allergies and interactions across the cart.
   - The accepted dose prints on the label and the receipt.
   - Guideline documents (e.g. the Uganda Clinical Guidelines) become pharmacist-reviewed
     "guideline packs". AI helps with drafting behind the scenes, never with live dosing at the
     counter (§9).
7. **Alerts and forecasting.**
   - User-set expiry and stock levels, delivered in-app, by email or by SMS.
   - Per-product demand forecasting that improves with use and drives expiry-aware reorder
     suggestions (§8).
8. **Two commercial offers.**
   - "Own it": a one-time white-label licence with optional maintenance.
   - "Pay monthly": a subscription.
   - Resale is blocked mainly by binding each signed licence to the pharmacy's legal identity
     (legal name and NDA premises licence number; TIN only if the client chooses), which is
     printed on every receipt and regulatory record (§14).
9. **Pilot-first.** Titanium Family Medicare Limited gets a working branded build on the first visit, and the AI
   is tuned on the invoices collected there (§15).
10. **Retail-first, with wholesale built in.**
    - The pilot is a wholesale pharmacy, so the wholesale desk is in Phase 1. It includes B2B
      accounts, price lists, batch and expiry on every invoice line, credit control, returns and
      recall lists.
    - Buyer-licence checks and signed orders are **owner-controlled settings** (`require` /
      `warn` / `off`, default `off`), so sales go ahead without the buyer's NDA licence unless
      the owner turns the check on (§10).
11. **Compliance is opt-in.** Every regulatory check, book and record is an **owner setting,
    off by default**, and nothing is logged for compliance unless the owner asks. The only
    built-in blocks are patient-safety ones: expired, recalled and quarantined stock (§3.1,
    principle 6; §4.4).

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

| #   | Owner pain                                       | Feature response                                                                                                                                              |
| --- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Staff theft and cash leakage                     | Per-shift cash reconciliation, void/refund/discount controls with PIN, immutable audit log, stock variance by staff/shift, remote owner dashboard             |
| 2   | Money lost to expired stock                      | FEFO auto-selection, configurable expiry alerts, near-expiry value-at-risk report, "return to supplier before X months" reminders, promote/transfer workflows |
| 3   | Slow counter at peak hour means lost customers   | Keyboard/scanner-first POS, sub-50 ms search, parked carts, line-busting on phones, one-key tender (§4)                                                       |
| 4   | Hours spent typing deliveries and counting stock | Invoice ingestion with digital tick (§5), pack-photo onboarding (§6), continuous cycle counting (§7)                                                          |
| 5   | Too much cash tied up in stock, or stock-outs    | Reorder suggestions from sales velocity and lead time, dead-stock report, ABC analysis                                                                        |
| 6   | Supplier overcharging and errors                 | Price-change detection vs last purchase on every invoice, short/over-delivery claims                                                                          |
| 7   | Not knowing today's real profit                  | Live gross margin using batch-level cost, daily summary pushed to the owner's phone                                                                           |
| 8   | Credit customers who don't pay                   | Customer accounts with credit limits, ageing, reminders                                                                                                       |
| 9   | Fear of NDA/URA trouble                          | Auto-generated Prescription Book and Classified Drugs Book, licence-renewal reminders, inspection-ready report pack, EFRIS e-receipts                         |
| 10  | Privacy and dependence on a vendor               | Runs fully offline on own PC; encrypted backup to own Google Drive; offline-verifiable licence; data export any time                                          |

### 1.3 Regulatory requirements (Uganda)

> **Important caveat for the implementer:** The _National Drug and Health Products Authority
> (NDHPA) Act, 2026_ was assented to around April 2026 and replaces the NDA framework under the
> National Drug Policy and Authority (NDP/A) Act, Cap. 206. Its regulations are not yet fully
> available to us. The rules below come from **Cap. 206 and its 2014 regulations**, which remain
> the best available baseline. **Encode all of them as configurable rule packs (§11.1).** The
> product owner, a pharmacist, must sign off on each rule before release. **[VALIDATE]**

**From the NDP/A Act, Cap. 206 (text verified from the Laws.Africa consolidation):**

| Provision     | Requirement                                                                                                                                                                                                                                                                                                     | System behaviour                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| s.12          | Drugs are classified as **Class A, B (Group I/II), C (Group I/II)** per the First to Third Schedules. A mixture takes the strictest class of its ingredients.                                                                                                                                                   | Each product carries a regulatory class. Compounded items inherit the strictest class.                                                                                    |
| s.13(1)       | Only a registered pharmacist (or medical practitioner, dentist or vet) may supply or dispense _restricted_ drugs. A licensed seller may supply drugs _other than Class A/B_.                                                                                                                                    | Licence-type profile (pharmacy vs drug shop) restricts sellable classes. POM sales need a _pharmacist on duty_ and pharmacist approval.                                   |
| s.13(4)(a)    | A dispensed restricted drug must be **labelled with the name and address of the supplier**.                                                                                                                                                                                                                     | Dispensing labels always print the pharmacy name and address.                                                                                                             |
| s.13(4)(b)    | Within **24 hours** of supply, enter in the **Prescription Book**: date; ingredients and quantity; patient name and address; prescriber name and address.                                                                                                                                                       | Auto-generated from sales. During peak hours, staff may finish the details later, but the system nags until the entry is complete and escalates at 24 h (§4.6).           |
| s.13(5), s.21 | Records are open to inspectors. Fully dispensed prescriptions are **retained 2 years** on the premises.                                                                                                                                                                                                         | Store the Rx image plus structured data. Retention is 2 years or more (default 5, §11.3). Inspector view.                                                                 |
| s.18          | Loss of Class A/B drugs **or their records** must be reported.                                                                                                                                                                                                                                                  | "Report loss" workflow produces a pre-filled report.                                                                                                                      |
| s.20          | Class A and Class B Group I drugs only against a **valid prescription**. Validity requires: indelible, dated, signed; prescriber name, qualification and address; patient name and address; total amount and dose; not already fully dispensed. Repeats only if the number of repeats and intervals are stated. | Rx capture form with these fields as a checklist. Repeat/refill tracking. Blocks re-dispensing a fully dispensed Rx.                                                      |
| s.21(a)       | The supplier endorses the Rx with the supply date and supplier name and address.                                                                                                                                                                                                                                | Print an endorsement stamp or label option.                                                                                                                               |
| s.24          | **Classified Drugs Book** for Class A, B and C Group II: _before_ supply, record drug name and qty; requester name and address; purpose; **recipient's signature**; date. Signed orders are kept 2 years.                                                                                                       | Inline mandatory mini-form at the POS. Signature captured on a touchscreen or tablet, or typed name plus ID number. It cannot be deferred, because the law says "before". |
| s.25          | Prescribed container and label.                                                                                                                                                                                                                                                                                 | Label templates (§4.5).                                                                                                                                                   |
| s.11          | Imported drugs are labelled, known and prescribed by their **International Nonproprietary Name (INN)**.                                                                                                                                                                                                         | Every product links to an INN/generic. Search works by generic and by brand.                                                                                              |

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
major gap. Our "Inspection Readiness" dashboard (§11.2) mirrors these four domains.

**Controlled substances.** The _Narcotic Drugs and Psychotropic Substances (Control) Act_ was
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

| Role                          | Typical person                            | Key permissions                                                                       |
| ----------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------- |
| Owner                         | Business owner (may not be a pharmacist)  | Everything; remote dashboard; approves write-offs; sees costs and profit              |
| Pharmacist-in-charge          | Registered pharmacist                     | Approves POM/Class A–B sales, controlled register, Rx validation, regulatory reports  |
| Dispenser/Technician          | Pharmacy technician or nurse (drug shops) | Sales within licence class limits, labels, receiving                                  |
| Cashier                       | Counter staff                             | Sales and tender only; no cost visibility; voids need a PIN                           |
| Stock clerk                   | Store staff                               | Receiving and counting only                                                           |
| Sales rep (wholesale)         | Field/desk sales staff                    | Wholesale quotes and orders for assigned customers; no cost visibility unless granted |
| Credit controller (wholesale) | Accounts staff                            | Customer statements, payments, credit-limit overrides (if granted)                    |

- Roles are configurable.
- Fast user switching uses a **4–6 digit PIN** (shared counter PCs are the norm).
- Every action records the acting user, and the approving user where one applies.

### 2.2 Module list

| Module                                                                                                                                                                | MVP (Phase 1)                | Later                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Product catalogue (generic/brand/strength/form/pack/units/class/GTIN)                                                                                                 | ✅                           | Seeded national catalogue                                                                                                        |
| Batches and stock ledger (FEFO)                                                                                                                                       | ✅                           | Serial-level tracking                                                                                                            |
| POS / sales / tender / receipts                                                                                                                                       | ✅                           | Line-busting, MoMo API                                                                                                           |
| Receiving (GRN): manual smart grid, CSV/Excel, digital PDF                                                                                                            | ✅                           | Photo/OCR, templates, VLM                                                                                                        |
| Expiry and stock alerts with user-set levels; in-app + email                                                                                                          | ✅                           | SMS plugin, server-side alerts (cloud)                                                                                           |
| Users, roles, PIN, audit log                                                                                                                                          | ✅                           |                                                                                                                                  |
| Basic reports (sales, profit, stock value, expiry)                                                                                                                    | ✅                           | ABC/VED                                                                                                                          |
| Demand forecasting & reorder suggestions (§8.3)                                                                                                                       | Phase 2                      | Global model (Phase 4)                                                                                                           |
| Dispensing labels + receipts with dose instructions                                                                                                                   | ✅ (manual/shorthand dose)   | Guideline-suggested dose (Phase 2)                                                                                               |
| Invoice photo capture with first-pass OCR (assistive)                                                                                                                 | ✅                           | Tuned OCR + supplier templates (Phase 2)                                                                                         |
| Licence file + branded build for pilot                                                                                                                                | ✅                           | Licensing service, partner portal (Phase 3)                                                                                      |
| Wholesale desk: B2B accounts, price lists, invoices with batch/expiry, delivery notes, credit and receivables, returns, buyer-licence and signed-order settings (§10) | ✅ (pilot is wholesale)      | Quotes/orders, WhatsApp order parsing, statements, recall lists (Phase 2); rep app, delivery tracking, customer portal (Phase 3) |
| Backup: local file and Google Drive (encrypted)                                                                                                                       | ✅                           |                                                                                                                                  |
| Stock taking (cycle counts, multi-device)                                                                                                                             | Phase 2                      | Pill counting R&D                                                                                                                |
| Pack-photo product onboarding                                                                                                                                         | Phase 2                      |                                                                                                                                  |
| Prescription Book, Classified Drugs Book, controlled register                                                                                                         | Phase 2                      | Multi-language labels                                                                                                            |
| LAN multi-till sync                                                                                                                                                   | Phase 2                      |                                                                                                                                  |
| Customers, credit accounts                                                                                                                                            | Phase 2                      | Insurance claims                                                                                                                 |
| Cloud sync, owner mobile dashboard, multi-branch                                                                                                                      | Phase 3                      |                                                                                                                                  |
| EFRIS, mobile money integration                                                                                                                                       | Phase 3                      |                                                                                                                                  |
| Assisted dispensing: guideline dosing, contraindications, duplicates, allergies, interactions (§9)                                                                    | Phase 2 (priority drug list) | More packs, generated cited answers (Phase 4)                                                                                    |

### 2.3 Non-goals (for now)

- Wholesale/distribution ERP, manufacturing, full accounting (export to accounting tools
  instead), and hospital in-patient pharmacy.
- Training our own foundation model. We use open-weight models and may fine-tune them.

---

## 3. Architecture

### 3.1 Principles

1. **Local-first.** The local database is the source of truth for that device. The UI never waits
   on the network. Everything works with the cable unplugged.
2. **No runtime service dependencies.** No feature may _require_ a third-party SaaS: no Firebase,
   no Supabase-only features, no OpenAI, no Auth0. Open-source _libraries_ (pinned and bundled)
   are fine. Optional integrations such as SMS gateways, EFRIS and MoMo are plugins.
3. **Append-only ledger.** Every change is an immutable event. Current state (stock on hand,
   prices) is a projection. This gives us an audit trail regulators like, conflict-free sync for
   quantities, and tamper evidence.
4. **Thin, swappable server.** The cloud is a relay and backup for encrypted or plain events plus
   attachments. All business logic lives in the shared TypeScript core.
5. **Built for real conditions.** It must run on a **4 GB RAM Windows 10 PC** and a **cheap Android
   phone**. It must survive power cuts mid-sale without corrupting or losing data, and it must
   tolerate intermittent internet.
6. **We are not the tax authority, and we don't enforce other agencies' rules.**
   - **No tax identifiers are required anywhere.** The TIN is optional for the pharmacy, its
     suppliers and its customers. It is printed only if the owner has entered it.
   - EFRIS is strictly opt-in. When it is off, nothing tax-related is prompted, stored or sent.
   - The system **never sends data to any government body** (URA, NDA/NDHPA or others) unless
     the owner explicitly enables that specific integration.
   - **We are not the NDA either.**
     - Every regulatory rule is an **owner setting that is off by default**: class
       restrictions, prescription requirements, pharmacist-on-duty, the Prescription Book,
       the Classified Drugs Book, the controlled-drug register, buyer-licence checks, signed
       orders and separate premises.
     - The owner turns on what they want, when they want, individually or with one
       **"Compliance mode" preset** (§4.4).
   - **No compliance logging unless the owner asks.**
     - With a rule off, nothing is prompted and nothing about it is recorded: no "override"
       records, no reasons, no "no licence on file" notes, no regulatory-exposure warnings.
     - Compliance records exist only for rules the owner has switched on. An optional
       `compliance.logOverrides` setting (off by default) adds override logging if the owner
       requests it.
   - **This is separate from business records.** The op ledger (§3.4) still records sales,
     stock movements, voids, refunds, discounts and price changes. These protect the _owner's
     money_ (§1.2) and are needed for stock, sync and reports. They are the owner's records,
     not compliance logs.
   - **The only built-in blocks are patient-safety ones:** expired, recalled and quarantined
     stock (§4.4).

### 3.2 Delivery shells: answering "web app or desktop app first?"

Build **both from day one from one codebase**. The cost of the second shell is small.

| Shell                                                 | Tech                                                               | Why                                                                                                                                                                                | Limitations                                                                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PWA** (Chrome/Edge, Windows/Android/macOS/ChromeOS) | React + Vite + service worker; SQLite-WASM on OPFS in a Web Worker | Zero-install trial, works fully offline once installed, phone camera for scanning/counting, Web Share Target lets users share an invoice photo straight from WhatsApp into the app | Browser storage can be evicted or cleared. Mitigate with `navigator.storage.persist()` and mandatory auto-backup. Printing and drawer control are limited. |
| **Desktop** (Windows first; macOS/Linux too)          | Tauri 2 (Rust) wrapping the same UI; native SQLite file            | Durable data file, direct ESC/POS printing and cash drawer, LAN hub server, local VLM sidecar, auto-update, small installer (~10–20 MB)                                            | Windows code-signing certificate needed to avoid SmartScreen warnings (budget for it)                                                                      |

- **Windows without owning Windows.** GitHub Actions `windows-latest` builds `.msi`/`.exe`
  installers. Test on a cheap Windows laptop or VM before releases.
- **Recommended client setup.** A desktop app on the main till PC acts as the hub. Phones and
  tablets run the PWA for scanning, stock counts and line-busting.

### 3.3 Tech stack (decisions)

| Concern             | Choice                                                                                                                                       | Notes                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Language            | TypeScript everywhere (Rust only inside the Tauri shell)                                                                                     |                                                             |
| Monorepo            | pnpm workspaces + Turborepo                                                                                                                  |                                                             |
| UI                  | React 19, Vite, TanStack Router + Query, Tailwind CSS, Radix-based components                                                                | Keyboard-first; virtualised lists                           |
| Local DB            | SQLite everywhere: `@sqlite.org/sqlite-wasm` (OPFS SAH-pool VFS) in a worker for PWA; native SQLite via Tauri for desktop                    | One schema, one migration set                               |
| Query layer         | Kysely with two dialect adapters (wasm worker, Tauri IPC)                                                                                    | Type-safe SQL, no heavy ORM                                 |
| Search              | In-memory index in a worker (MiniSearch or custom trigram + prefix index)                                                                    | See §4.2                                                    |
| Barcodes            | `zxing-wasm` (EAN-13, Code128, DataMatrix, QR) + HID scanner input                                                                           | Native `BarcodeDetector` is missing on Windows Chrome       |
| PDF                 | `pdf.js` (text + coordinates)                                                                                                                |                                                             |
| OCR                 | PaddleOCR PP-OCR detection + recognition models via `onnxruntime-web` (WASM; WebGPU when available)                                          | Official `@paddleocr/paddleocr-js` or ONNX models directly  |
| Local VLM (desktop) | llama.cpp `llama-server` sidecar, GGUF models, JSON-schema/grammar-constrained output                                                        | Candidate models in §5.4                                    |
| Cloud               | Cloudflare Workers + **Durable Objects (SQLite storage), one object per pharmacy tenant** + R2 (attachments) + D1 (global accounts/licences) | Tenant isolation by design, near-zero idle cost, WebSockets |
| Self-host server    | Same sync protocol on Bun/Node + SQLite (Docker image)                                                                                       | For clients/partners who refuse any cloud                   |
| Testing             | Vitest (core), Playwright (E2E), golden-file tests for document parsing                                                                      |                                                             |
| i18n                | English first; i18n framework from day one (labels in Luganda, Runyankole, Swahili later)                                                    |                                                             |

**Why not PowerSync, ElectricSQL or Zero?** They are good, but they add a server component and a
vendor roadmap we don't control. Triplit, for example, stalled after an acquisition. Our data is
naturally a ledger, so a small custom op-log sync is simpler and fully ours. If custom sync
becomes a time sink, PowerSync's self-hosted edition is the fallback.

### 3.4 Data & sync design

**Event (operation) record**, stored locally in `ops` and replicated:

```ts
type Op = {
  id: string; // ULID (time-sortable, globally unique)
  tenantId: string; // pharmacy
  branchId: string;
  deviceId: string;
  hlc: string; // hybrid logical clock "<wallms>-<counter>-<deviceId>"
  actorUserId: string;
  approverUserId?: string;
  type: string; // e.g. "sale.completed", "batch.received", "product.updated"
  payload: unknown; // versioned, zod-validated
  schemaVersion: number;
  prevHash: string; // hash chain per device → tamper evidence
  hash: string; // sha256(prevHash + canonical(op without hash))
};
```

**Projections** are ordinary SQLite tables updated inside the same transaction as the op insert.
Examples: `products`, `batches`, `stock_levels`, `sales`, `prescription_book`. You can rebuild
any of them from `ops`, and a "rebuild projections" admin tool must exist.

**Merge semantics:**

| Data                                           | Rule                                                                                                                                     |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Stock quantities                               | Never stored as mutable "qty". Qty is the sum of movements per batch. Movements commute, so there are no conflicts.                      |
| Entity attributes (name, price, reorder level) | Last-writer-wins **per field** by HLC                                                                                                    |
| Sales, receipts, counts                        | Immutable once completed. Corrections are new compensating ops (refund, adjustment) and are never edits.                                 |
| Negative stock                                 | Possible after concurrent offline sales on two devices. Allowed, flagged, and shown in the variance report. Physical stock is the truth. |
| Document numbers                               | Per-device prefix plus sequence (e.g. `T1-000123`) to avoid collisions offline                                                           |

**Sync transports** implement one interface:

```ts
interface SyncTransport {
  push(ops: Op[]): Promise<{ acceptedUpTo: string }>;
  pull(cursor: string | null): AsyncIterable<{ ops: Op[]; cursor: string }>;
  putBlob?(key: string, data: Blob): Promise<void>; // invoice images, Rx photos
  getBlob?(key: string): Promise<Blob>;
}
```

| Transport | Use case                                                                       | Notes                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local`   | Single device                                                                  | No-op                                                                                                                                                                                        |
| `lan-hub` | Multiple tills in one pharmacy, no internet                                    | Desktop app runs a tiny HTTP/WebSocket hub (Rust/axum inside Tauri). Other devices pair by scanning a QR code with hub address and pairing key. mDNS discovery is a nice-to-have.            |
| `cloud`   | Owner remote view, multi-branch, off-site backup                               | Cloudflare DO per tenant. Real-time over WebSocket. Optional **zero-knowledge mode**: payloads are encrypted client-side and the server sees only metadata.                                  |
| `gdrive`  | "Own your data": backup, restore, and slow multi-device sync without our cloud | Google OAuth with the **`drive.file` scope only** (app-created files; avoids restricted-scope verification). Writes encrypted op segments every few minutes plus a daily encrypted snapshot. |
| `file`    | USB/offline backup and migration                                               | Single encrypted `.dawabak` file (SQLite `VACUUM INTO`, compressed, then encrypted)                                                                                                          |

**Encryption.**

- Backup and zero-knowledge keys are derived from a passphrase with Argon2id, plus a printable
  **recovery key** (24 words or a QR code).
- AES-256-GCM. Losing both the passphrase and the recovery key means losing the backup, so the UI
  says this plainly.

**Restore flow.** On a new PC: install the app, choose "Restore from Google Drive" or "Restore
from file", enter the recovery key, and the full system is back. **[Acceptance test]**

**Licensing.** Licences are Ed25519-signed files, verifiable offline, and bound to the
pharmacy's legal identity and activated devices. See §14 for the commercial model and the
anti-resale design.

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
  /cds            Assisted-dispensing engine, guideline-pack schema, authoring/review tools, doc lookup
  /forecast       Demand forecasting, reorder suggestions (runs in a worker)
  /notify         Alert evaluation, preferences, outbox, email (SMTP) + SMS plugin interface
  /licensing      Licence verification, activation, brand packs (+ CLI to issue licences)
  /ui             Shared components, keyboard shortcut system
  /print          Receipt/label templates (ESC/POS + HTML/PDF)
/data
  /seed           Catalogue seeds (INN list, dosage forms, units, Uganda EML/NDA register import scripts)
  /fixtures       Test invoices, pack photos + ground truth (see §5.6)
/docs             This plan, ADRs, rule-pack sign-off records
/docs/references  Source documents supplied by the product owner (UCG, prescribing guidelines, checkout docs)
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

| Metric                                                                    | Target                                                                                                                        |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Keystroke to search results rendered                                      | **< 50 ms** (p95)                                                                                                             |
| Scan to line added                                                        | **< 100 ms**                                                                                                                  |
| 3-item cash sale, from first keystroke to receipt printing (non-blocking) | **< 10 s**, **≤ 12 keystrokes/scans**, zero mouse use                                                                         |
| Cold start to the sign-in screen showing the names                        | **< 1.8 s** in CI (main thread throttled 4x; CI runs gave 0.5 to 1.2 s)                                                       |
| Cold start to ready-to-sell (PIN and first search included)               | < 3 s (desktop), < 4 s (PWA); CI asserts 4 s at 20,000 products with the main thread throttled 4x (CI runs gave 2.7 to 3.9 s) |
| Power cut mid-sale                                                        | Completed sales are never lost. An in-progress cart is restored on restart.                                                   |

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
  - A GS1 DataMatrix scan selects the _exact batch_ and checks its expiry. An EAN scan picks the
    product, and FEFO picks the batch.
- **Automatic FEFO batch choice.** The cashier never chooses a batch unless they scan one or
  override it. The override is not recorded as a compliance event. The sale line simply records
  the batch actually sold.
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

### 4.4 Safety blocks and optional compliance rules at the POS

**Always on (patient safety):** expired, recalled and quarantined batches cannot be sold.

**Owner settings, all `off` by default.** Each rule can be set to `off` / `warn` / `block`. A
setting that is off means no prompt and no record.

| Setting                          | What it does when on                                                               | Source             |
| -------------------------------- | ---------------------------------------------------------------------------------- | ------------------ |
| `compliance.classRestrictions`   | Restricts classes by licence type (e.g. drug shop cannot sell Class A/B)           | Cap 206 s.13       |
| `compliance.rxRequired`          | Class A/B Group I needs an Rx attached (or a pharmacist emergency-supply override) | s.20               |
| `compliance.pharmacistOnDuty`    | POM sales need a signed-in pharmacist                                              | s.13; PSU          |
| `compliance.classifiedDrugsBook` | Class A/B/C-II captures the book entry before completion (§4.6)                    | s.24               |
| `compliance.prescriptionBook`    | Generates Prescription Book entries from sales (§4.6)                              | s.13(4)(b)         |
| `compliance.controlledRegister`  | Running-balance register for controlled drugs                                      | Narcotics Act      |
| `compliance.logOverrides`        | Records who overrode a `warn` rule, when, and why                                  | owner request only |

**"Compliance mode" preset.** One switch turns on a sensible set (books on, class
restrictions on, `rxRequired` warn, `pharmacistOnDuty` warn). This suits an owner preparing for
an inspection. They can switch it back off at any time, and individual settings can still be
adjusted.

**The settings help text** briefly notes the legal basis of each rule (one line plus the
citation). It never nags.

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
- It prints on a thermal label printer or plain sticker sheets. See §9.6 for the recommended
  printer setup.
- With assisted dispensing on (§9), the accepted guideline dose fills the instructions
  automatically.
- Instruction language is switchable. English comes first; Luganda and other languages are added
  in Phase 4 with pharmacist-reviewed translations.
- Pictogram option for low-literacy patients, as a later phase.

### 4.6 Compliance without slowing the queue

_This section applies only when the owner has switched these books on (§4.4)._

- **Prescription Book.** The law allows 24 hours (s.13(4)(b)). The entry is created from the sale
  automatically with whatever was captured. Missing patient or prescriber fields go to a
  **"Complete records" task list**, and a badge counts down to 24 h. The pharmacist-in-charge gets
  an alert at 20 h, and the entry is flagged as overdue at 24 h.
- **Classified Drugs Book.** The law says "before supply", so this cannot be deferred. To keep it
  fast:
  - a 4-field mini-form
  - name/address autocomplete from previous customers
  - signature on the touchscreen, or "signed order" reference mode
  - a "skip" option when the setting is `warn` (not recorded unless `compliance.logOverrides`
    is on)

---

## 5. Invoice ingestion: "the digital tick"

### 5.1 The workflow (mirrors how hospital stores already work)

1. **Capture.** Any of:
   - photo(s) taken in-app, guided by a document frame
   - PDF upload
   - Excel/CSV
   - **share from WhatsApp** (PWA Web Share Target / desktop drag-and-drop)
   - _cloud mode:_ email forwarding to a per-pharmacy address (Phase 3)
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

**Target [VALIDATE in Phase 0]:** A 20-line invoice from a _known_ supplier is verified and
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
  - header anchors (supplier name, plus the TIN if it is printed)
  - column header keywords and x-ranges
  - row patterns
  - date and expiry formats
  - batch regex
  - pack notation

  Later invoices from that supplier use the template, which is deterministic, fast and very
  accurate. AI is mainly needed for _new_ layouts and messy photos.

- **T1** runs everywhere, including phones and low-end PCs, and fully offline. Models are about
  10–20 MB and are downloaded once and cached.
- **T2** is used when the hardware allows it (detected at runtime) and the user enables it.
- **T3** is used only when the client opts in, for example "use cloud AI for hard documents". It
  runs _our_ inference server with open weights, so there is no third-party AI provider. Images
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

| Candidate                        | Size              | Runs where                             | Notes                                                                                                    |
| -------------------------------- | ----------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| PaddleOCR PP-OCR (det+rec), ONNX | ~10–20 MB         | Browser (WASM/WebGPU), desktop         | Baseline OCR. Official JS SDK exists. Deterministic.                                                     |
| RapidOCR / Tesseract             | small             | CPU                                    | Fallback baselines                                                                                       |
| **GLM-OCR**                      | 0.9B, MIT licence | Desktop via llama.cpp GGUF (Q8)        | Document parser. Reported to be a few seconds per page on CPU **[VALIDATE]**. Try schema-guided prompts. |
| **PaddleOCR-VL**                 | ~0.9B             | Desktop; community WebGPU builds exist | Strong tables                                                                                            |
| Small Qwen-VL-class model (2–4B) | 2–4B              | Desktop with 8 GB+ RAM or GPU          | Better reasoning over messy layouts; slower                                                              |
| granite-docling / SmolDocling    | ~0.25B            | CPU/browser                            | Very small; good document-to-markdown structure                                                          |

The model landscape changes monthly. **Choose by benchmark (§5.6), not by hype**, and keep the
model behind an `Extractor` interface so it can be swapped:

```ts
interface Extractor {
  id: string;
  available(): Promise<boolean>; // hardware/feature detection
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

- Collect **at least 40 real invoices from at least 6 Ugandan suppliers**, mostly from the pilot
  pharmacy using the Phase 1 "Data capture kit" (§15). Until then, develop against synthetic and
  public sample invoices. Mix digital PDFs,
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

**Seed catalogue.** Build an importer for Uganda's _Essential Medicines and Health Supplies List
(EMHSLU)_ and the NDA/NDHPA published register of human medicines (registration numbers,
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
   - Sales that happen _during_ the count are reconciled automatically: expected = snapshot qty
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

## 8. Alerts, notifications & demand forecasting

### 8.1 Alert rules

- **Expiry alerts the owner sets.**
  - Rules can be global, per category or per product, for example "alert me at 6, 3 and 1 months
    before expiry".
  - Supplier return windows are tracked: "Supplier X accepts returns up to 3 months before
    expiry; 12 items qualify, value UGX 1.2M — return by 15 Dec".
- **Stock-level alerts the owner sets.** There are three ways to define "low", and each product
  can use any of them:
  1. **Fixed quantity in any unit:** "alert me when Panadol 500mg is below 5 boxes". The system
     converts this to base units internally.
  2. **Days of cover:** "alert me when stock covers fewer than 7 days of expected sales". This
     comes from the forecast (§8.3) and adapts automatically to seasons. It is the recommended
     default once about 8 weeks of sales history exist.
  3. **Category defaults** that apply to every product in a category unless the product
     overrides them.

  If both a user minimum and a forecast reorder point exist, the higher one wins.

- **Expiry dashboard.**
  - Value at risk by month.
  - Actions per batch: discount or promote, transfer to another branch, return to supplier,
    quarantine.
  - At expiry, a batch auto-moves to `expired`, which blocks sales and adds it to the
    disposal-pending list with a 5-year record.
- **Dead and slow stock** (no sale in N days), and **ABC/VED** analysis.
- **Recall handling.** Enter a recalled product and batch. The system finds on-hand stock across
  branches and quarantines it. If customers were recorded, it lists **who bought that batch**.
- **Licence and renewal reminders.** Premises licence, pharmacist practising licence, staff
  certificates, EFRIS certificate, and our software licence or maintenance (§14).
- **Cold chain.**
  - Fridge and room temperature logs: manual twice-daily entries, with a reminder if one is
    missed. Out-of-range readings are alerted.
  - Bluetooth sensors may be added later.

### 8.2 Notification channels: the client chooses

| Channel                    | How it works                                                                                                                                                            | Dependency                                                                                                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In-app notification centre | Always on                                                                                                                                                               | None                                                                                                                                                                                                       |
| Desktop/PWA push           | OS notification                                                                                                                                                         | None (local)                                                                                                                                                                                               |
| **Email**                  | Detailed messages: tables of near-expiry batches (product, batch, expiry, qty, value) and low-stock items with suggested order quantities, plus an Excel/PDF attachment | **Option A:** the client's own SMTP account (e.g. their Gmail with an app password, or their domain mailbox), which needs **no service from us**. **Option B:** our cloud mail relay for subscribers.      |
| **SMS**                    | Short summaries ("7 items low, 3 batches expire in 30 days — check email/app"). The urgent ones are a controlled drug running out, a fridge out of range, or a recall.  | An SMS gateway is unavoidable, built as a plugin with the client's own account or credits we resell. Candidates: Africa's Talking and local aggregators. **[VALIDATE]** Check pricing and sender-ID rules. |
| WhatsApp digest            | The owner's daily summary is opened in WhatsApp through the share sheet, so the owner taps Send                                                                         | None                                                                                                                                                                                                       |

- **Preferences are per user and per alert type.** Each user picks:
  - a channel
  - immediate delivery or a digest (daily at a chosen time, or weekly)
  - quiet hours
  - a minimum severity

  Example: the owner gets a weekly email digest and an immediate SMS only for critical alerts.

- **No spam.**
  - An alert fires on a state change, for example when an item _becomes_ low. It does not fire
    every hour.
  - It re-alerts only when the alert escalates.
  - Identical alerts are grouped into one message.
- **Offline behaviour.**
  - Messages wait in a local `notification_outbox` and are sent when the device is online.
  - With a cloud subscription (not zero-knowledge mode), the **cloud evaluates alerts and sends
    them even when the shop PC is off**. This lets an owner who is travelling still get them.

### 8.3 Demand forecasting & stock recommendations ("the more you use it, the smarter it gets")

This does **not** need a large AI model. Proven forecasting methods work well on a single
pharmacy's data and run on the device in seconds, and they improve as history accumulates. The
design:

**Inputs**, all already in the ledger:

- daily sales per product per branch, in base units
- stock on hand per day, used to detect stock-out days
- receipts and lead times
- prices and discounts
- a calendar: Uganda public holidays, school terms, and rainy seasons, which bring malaria peaks.
  The calendar is editable.

**Correcting for stock-outs.** On a day with zero stock, sales of zero do _not_ mean demand was
zero. Those days are excluded or imputed. Otherwise the system "learns" to stock less of exactly
the items that keep running out.

**Method selection per product.** Candidates are fitted nightly, or when the PC is idle. Each is
backtested on that product's own history (rolling-origin, error measured as MASE), and the best
one is kept:

| Situation                                 | Method                                                                                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| New product (< 4 weeks history)           | Borrow from same generic/category, the owner's min level, or (opt-in) anonymised network averages for that generic                                                                   |
| Regular sellers                           | Exponential smoothing with day-of-week and annual seasonality (ETS / Holt-Winters)                                                                                                   |
| Intermittent sellers (most pharmacy SKUs) | Croston / SBA / TSB methods for intermittent demand                                                                                                                                  |
| Phase 4                                   | A global gradient-boosted model across all SKUs (and, opt-in, across pharmacies) with calendar and season features. Adopt it only for SKUs where backtests beat the per-SKU methods. |

**Outputs:**

- **Forecast** for the next N days with uncertainty (P50/P90).
- **Reorder point and safety stock.** These come from a service-level target. Vital (VEN "V") and
  A-class items get a higher target, for example 98%, and others get about 90%.
- **Suggested order quantity** = forecast over (lead time + review period) + safety stock − on
  hand − on order. The result is:
  - rounded to the supplier's pack size and minimum order quantity
  - **capped so we never suggest more than can be sold before expiry (minus the return window)**
  - grouped by supplier into a draft purchase order that can be shared by WhatsApp or PDF
- **Budget mode.** "I have UGX 3,000,000 this week." The system prioritises by VEN status,
  stock-out risk and margin.
- **Explanations, not black boxes.** For example: "Suggest 6 boxes: you sell ~1.8 boxes/week
  (higher in rainy season), supplier delivers in 3 days, 2 boxes on hand."

**How it "learns":**

- Models refit as data grows.
- Each supplier's lead time is learned from PO→GRN dates.
- When the owner consistently overrides a suggestion (e.g. always orders more), the bias is
  corrected.
- Forecast accuracy per product is tracked and shown, for example "Forecast confidence: good"
  after 12 weeks.
- Everything runs locally in a worker, written in TypeScript. No server is needed.

**Acceptance test.** On the 2-year demo dataset, recommendations reduce simulated stock-out days
**and** simulated expiry write-offs compared with a fixed min/max policy.

---

## 9. Assisted dispensing: guidelines, dosing & contraindications

### 9.1 What it does

The dispenser searches for a drug (e.g. Panadol). If that drug is flagged for assistance, the
system asks only the questions that matter for it, such as age, weight and pregnancy. It then
does three things:

1. **Suggests the dose** according to the attached guideline, for example the Uganda Clinical
   Guidelines.
2. **Warns about contraindications and problems** across _everything in the cart_.
3. Once the dispenser **accepts**, prints the dose **on the label and the receipt**.

It can be switched on or off (§9.7) and must not slow down the queue.

### 9.2 Decision: rules engine at the counter, AI only behind the scenes

**At the counter we use deterministic code (a rules engine), not a live AI model.** The reasons:

| Concern      | Rules engine                                    | Live LLM                                                           |
| ------------ | ----------------------------------------------- | ------------------------------------------------------------------ |
| Safety       | Same input → same output; arithmetic is exact   | Can hallucinate doses; small offline models are weak at arithmetic |
| Speed        | < 10 ms, offline, on a 4 GB PC                  | Seconds per answer; needs strong hardware or internet              |
| Auditability | Every suggestion cites guideline, edition, page | Hard to prove why it said something                                |
| Liability    | Transparent and reviewable by the pharmacist    | Opaque                                                             |

**Where AI _is_ used:**

1. **Authoring (behind the scenes).**
   - AI turns guideline documents, such as the UCG PDF, into _draft_ structured rules: dosing
     tables, age and weight bands, contraindications.
   - A pharmacist reviews every draft side by side with the source page before it is published.
   - Any tool may be used at our desk, including local open models, because this is content
     production, not runtime.
2. **Guideline lookup.** The dispenser can search the attached documents and see the **original
   passages with page numbers**. This uses offline full-text search plus a small local embedding
   model for meaning-based matches.
   - v1 shows the source text only and generates no answers.
   - Later, an optional generated summary may be added. It would be clearly labelled and always
     cited.

### 9.3 Guideline packs (how attached guidelines become usable)

A **guideline pack** is a versioned, signed bundle:

```jsonc
{
  "packId": "ug-ucg-2023",
  "source": {
    "title": "Uganda Clinical Guidelines",
    "edition": "2023",
    "publisher": "MoH Uganda",
    "licenceNote": "...",
    "fileHash": "...",
  },
  "status": "published", // draft → in_review → published
  "reviewedBy": ["<pharmacist id>"],
  "reviewedAt": "...",
  "monographs": [
    {
      "generic": "paracetamol",
      "indications": ["pain", "fever"],
      "askFor": ["ageMonths", "weightKg"], // questions this drug needs
      "regimens": [
        // ILLUSTRATIVE STRUCTURE ONLY: values come
        {
          // from the reviewed guideline, never from code
          "population": { "ageMonthsMin": 0, "ageMonthsMax": 143 },
          "dose": { "mgPerKg": "<from guideline>", "roundTo": "practical_measure" },
          "frequency": "<from guideline>",
          "maxDosesPer24h": "<from guideline>",
          "durationDays": null,
          "cite": { "section": "...", "page": 0 },
        },
      ],
      "contraindications": [
        { "if": { "pregnancyTrimester": [1] }, "level": "warn", "text": "...", "cite": {} },
      ],
      "counselling": ["..."],
    },
  ],
  "tests": "ug-ucg-2023.cases.json", // pharmacist-written test cases (§9.8)
}
```

- **Official packs are curated by us and shipped signed.** Examples: Uganda Clinical Guidelines,
  EMHSLU, and the prescribing guidelines the product owner supplies. Clients cannot silently edit
  an official pack.
- **Client-attached documents.**
  - Any pharmacy can attach its own guideline documents (PDF/DOCX). These are indexed for
    **lookup** immediately.
  - Before they _drive dose suggestions_, a user with the `clinical_content_editor` permission
    (a pharmacist) must convert them into rules with the same authoring and review tool.
  - Local rules are layered on top of official ones and are always labelled as local.
- **Dose conversion uses the product's formulation.** For example, a mg dose for a 120 mg/5 ml
  syrup becomes "5 ml". Doses are rounded to practical measures such as ½ tablet or 2.5 ml, and
  maximum single and daily doses are always enforced.
- **Source documents.** The product owner will supply the UCG, the prescribing guidelines, and
  documents describing the checkout and dispensing process. They will be stored in
  `/docs/references/`. **Do not invent clinical content.** Until a reviewed pack exists, ship only
  the engine and a clearly marked _test-only_ sample pack. **[VALIDATE]** Confirm the UCG's
  redistribution terms.

### 9.4 Counter UX: fast by design

- **No extra steps for unflagged drugs.** Most OTC items, such as plasters or vitamins, trigger
  nothing.
- **Inline patient panel, not a pop-up.**
  - When the first flagged drug enters the cart, a compact panel opens under the cart.
  - Type the age (`1y`, `8m`, `34`), or tap an age-band chip.
  - Tab to weight, which is optional unless the drug requires it.
  - Pregnancy (Yes / No / Unknown) and breastfeeding are asked _only_ if a drug in the cart has a
    rule that depends on them, and only for a plausible age and sex.
  - Answers are kept for the whole cart and are not asked again per item. For known customers
    they are prefilled from their profile.
- **Instant suggestion.** For example: "Paracetamol 120 mg/5 ml syrup — **5 ml every 6 hours,
  max 4 doses in 24 h** (UCG 2023, p. xx)".
  - **Enter** accepts. This fills the label instructions and suggests the quantity, for example
    1 bottle.
  - **E** edits. A deviation from the guideline is logged with an optional reason.
  - **Esc** skips. This is logged as "not assessed" and is allowed only outside strict mode.
- **Estimated weight.** If weight is unknown and the guideline doses by weight, the system may
  offer an age-based weight estimate clearly marked "estimated", using the formula the guideline
  pack specifies. If the guideline gives age-band doses, it uses those directly.
- **Time budget (acceptance criterion).** A flagged drug adds **≤ 3 keystrokes and ≤ 5 seconds**.
  An unflagged drug adds zero.

### 9.5 Checks performed on the whole cart

| Check                                                                                  | Data source                                                                                                                 | Default level                                     |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Dose outside guideline range (incl. edited instructions)                               | Guideline pack                                                                                                              | Warn                                              |
| Age/weight contraindication or unsuitable formulation (e.g. tablets for an infant)     | Guideline pack + product form                                                                                               | Warn                                              |
| Pregnancy / breastfeeding contraindication (trimester-aware)                           | Guideline pack                                                                                                              | Warn, or Stop where the pack says so              |
| **Duplicate ingredient** (e.g. Panadol + a cold remedy that also contains paracetamol) | Product composition (INN list per product)                                                                                  | Warn. This is cheap and catches common real harm. |
| Allergy (incl. drug-class cross-sensitivity, e.g. penicillin → amoxicillin)            | Customer profile + drug-class table                                                                                         | Stop                                              |
| Drug–drug interactions in cart (and with the known customer's recent purchases)        | **Curated interaction table**, pharmacist-maintained, starting with the interactions most relevant to the Ugandan formulary | Warn/Stop                                         |

- **Interaction data licensing.** Many free interaction databases are licensed for
  _non-commercial_ use only. Do not import any dataset without a licence check recorded in an
  ADR. Start with a curated table and grow it.
- **Alert tiers.**
  - **Stop:** pharmacist PIN plus a reason is required.
  - **Warn:** one key to acknowledge.
  - **Info:** a non-interrupting badge.
- **Alert fatigue.**
  - Override rates are tracked per rule.
  - Rules that are almost always overridden are reviewed. Too many warnings train staff to ignore
    all of them.

### 9.6 Printing the dose: labels vs receipts

**What leading pharmacies elsewhere do:**

- In the UK and US, the pharmacy system prints a **self-adhesive dispensing label** for each item
  and sticks it on the pack. The label carries the patient, drug, directions, warnings and
  pharmacy details. A patient information leaflet goes with it.
- Newer practice adds standard **pictograms** for low-literacy patients (USP/FIP pictogram sets)
  and **QR codes** linking to instructions in the patient's language.
- In many East African pharmacies, instructions are still handwritten on envelopes. **Labelling
  is a critical NDA GPP indicator that most facilities fail (§1.3).**

**Recommendation:**

| Setup           | Hardware                                                                                                                          | Use                                                                                                                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Recommended** | Receipt printer (80 mm) **plus a small direct-thermal label printer** (labels about 50×30 mm or 60×40 mm) at the dispensing point | The label is stuck on the pack or dispensing envelope, so instructions travel with the medicine. It looks professional, carries the pharmacy's brand and logo, and passes the labelling indicator. |
| Budget          | Receipt printer only                                                                                                              | Each dispensed item's instructions print in a tear-off section of the receipt. It is not sticky but needs no extra hardware.                                                                       |
| Optional        | Dual-mode 80 mm printers that can also print on label stock                                                                       | One device. **[VALIDATE]** Check local models and prices in Kampala.                                                                                                                               |

- The dose and instructions print on **both** the label and the receipt (receipt as backup).
- Direct-thermal print fades with heat and sunlight. That is fine for acute courses. For chronic
  medicines, advise thermal-transfer labels or reprinting at refill.
- The label template includes:
  - pharmacy logo and name
  - patient name
  - drug and strength
  - dose instructions
  - quantity
  - date
  - dispenser initials
  - warnings
  - optional pictograms
  - optional QR code to instructions in other languages (Phase 4)

### 9.7 Settings

| Mode                               | Behaviour                                                                        |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| Off                                | No questions, no suggestions (hard safety blocks in §4.4 still apply)            |
| Passive                            | Suggestions and warnings shown when data is available; never asks questions      |
| **Assisted** (recommended default) | Asks questions only for flagged drugs; warnings need acknowledgement             |
| Strict                             | Assisted, and Stop-level alerts and skipped assessments need pharmacist approval |

- Settings apply per pharmacy and **per user**. For example, the mode can always be on for
  cashiers and technicians and optional for the pharmacist.
- Settings also apply **per drug or class**. For example, "always assist for antimalarials,
  antibiotics and paediatric syrups".

### 9.8 Safety, validation & liability

- **Every published pack ships with a test-case suite.**
  - A pharmacist writes scenarios with expected outputs, for example "child 14 months, 10 kg,
    paracetamol syrup → 5 ml …".
  - Before release, 100% of cases must pass in CI.
  - Every pack change is reviewed as a diff.
- **The suggestion is decision support.**
  - The dispensing professional stays responsible.
  - The UI says so once, in settings and the user agreement, not as a nag on every sale.
- **Every suggestion, acceptance, edit and override is logged.** This covers clinical audit and
  defence in a dispute.
- **Keep it "transparent" decision support.** Always show the basis and source, so a
  professional can independently check it. **[VALIDATE]** Check whether NDHPA 2026 treats dose
  calculators as regulated health products or software.

### 9.9 Data model additions

```
patient_context(sale_id, age_months?, weight_kg?, weight_estimated, sex?, pregnant?, trimester?,
                breastfeeding?, allergies_snapshot?)
product_ingredients(product_id, generic_id, amount, unit, per_amount, per_unit)   -- for dose maths & duplicates
drug_classes(id, name) ; generic_classes(generic_id, class_id)                    -- allergy cross-checks
guideline_packs(id, source, version, status, signed_by, hash, installed_at)
guideline_rules(id, pack_id, generic_id, kind[regimen|contra|interaction|question], body_json, cite)
cds_events(id, sale_line_id, rule_id, pack_version, suggestion_json,
           action[accepted|edited|skipped|overridden|stopped], reason?, user_id, approver_id?)
documents(id, title, kind[guideline|reference], blob_key, text_index_ref, uploaded_by)
forecasts(product_id, branch_id, as_of, horizon_days, p50, p90, method, mase)
reorder_suggestions(id, product_id, supplier_id, qty_base, reason_json, status)
notification_prefs(user_id, alert_type, channel, mode[immediate|digest], digest_time, min_severity)
notification_outbox(id, channel, to, subject, body, status, attempts, sent_at)
```

---

## 10. Wholesale mode (retail-first, wholesale built in)

The product is designed **primarily for retail**. Wholesale is a first-class mode of the same
system, switched on by the licence profile. The pilot, Titanium Family Medicare Limited, is a
**wholesale pharmacy**, so the wholesale essentials are in Phase 1 (§15).

### 10.1 Licence profiles

| Profile                | Counters available            | Notes                                                                                                                                                          |
| ---------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retail_pharmacy`      | Retail POS                    | Default                                                                                                                                                        |
| `drug_shop`            | Retail POS (class-restricted) | Class A/B blocked per rule pack                                                                                                                                |
| `wholesale_pharmacy`   | Wholesale desk                | Sales to businesses; retail POS hidden unless enabled                                                                                                          |
| `wholesale_and_retail` | Both                          | One catalogue, ledger and login. Separate price lists and document series. Stock is either **a single shared pool** (the default) or separate pools (setting). |

**What the law says vs what happens on the ground.**

- Cap. 206 s.37(2)(b) expects wholesale on **separate premises**. In practice, many licensed
  wholesalers, including the pilot, trade mostly retail from **one premises with one stock**.
- The system supports both:
  - **`stock.separateWholesalePool = false` (default).** One premises, one stock pool. The retail
    POS and the wholesale desk sell from the same batches. Each sale is tagged as retail or
    wholesale for reporting and pricing.
  - **`stock.separateWholesalePool = true`.** Separate branches or locations with their own stock.
    Retail is replenished from wholesale through recorded internal transfers that preserve batch
    and expiry.
- The rule pack can mention the separate-premises rule once in the settings help text. It **never
  blocks or nags** about it.
- **Home screen:** the owner chooses retail POS or wholesale desk. For a mostly-retail business,
  choose the retail POS and make the wholesale desk one key away.

### 10.2 Legal baseline for wholesale (Cap. 206 + 2014 regulations)

| Source                                             | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | System behaviour                                                                                                                     |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| s.37(1)–(3)                                        | Wholesale supply of restricted drugs needs a wholesale licence, separate premises, and the **immediate supervision of a pharmacist**. A licence may carry conditions limiting what may be supplied.                                                                                                                                                                                                                                                                               | Licence profile + "pharmacist on duty" sign-in for the wholesale desk. Licence conditions can be configured as class/product blocks. |
| s.22                                               | Class A or B drugs only to a person "reasonably believed" to be a proper recipient                                                                                                                                                                                                                                                                                                                                                                                                | Buyer-verification setting (§10.3)                                                                                                   |
| s.24(3)                                            | Classified drugs (A, B, C Group II) sold to a business, an agent or by post need a **signed written order** before completion. The order shows the purchaser's name, address and occupation, the drug and quantity, and the purpose. The seller must be satisfied the signature and occupation are genuine. In an emergency, the written order may follow within **24 h**. The Classified Drugs Book records "signed order" plus a reference. Signed orders are kept **2 years**. | Signed-order setting (§10.3); LPO capture; 24 h follow-up tracker; book entry generated automatically                                |
| s.27(1)                                            | Only licensed persons, licensed sellers on registered premises, licensed wholesalers, or persons lawfully supplied may possess classified drugs                                                                                                                                                                                                                                                                                                                                   | Informs the buyer-type warnings                                                                                                      |
| 2014 Licences Regs (wholesale part)                | Records of receipts with supplier, quantity, **batch numbers and expiry dates**. Rejected and expired drug records kept **at least 5 years**.                                                                                                                                                                                                                                                                                                                                     | Already covered by the batch ledger and GRN (§5). Every wholesale invoice line also carries batch and expiry.                        |
| Uganda Good Distribution Practice (GDP) guidelines | Traceability, recall readiness, storage, returns handling                                                                                                                                                                                                                                                                                                                                                                                                                         | Recall lists per customer (§10.4); returns quarantine                                                                                |

**[VALIDATE]** The full wholesale part of the 2014 Licences Regulations and any NDHPA 2026
regulations. As before, everything above goes into a `UG-wholesale-cap206-v1` rule pack.

### 10.3 Buyer licence verification: owner-controlled

Many buyers hold a licence but don't want the bother of showing it, so this is a **setting the
owner controls, not a hard block**. It is configured **per regulatory class**:

| Mode      | Behaviour at the wholesale desk                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `require` | Sale blocked unless the customer account has a valid (unexpired) licence number on file                 |
| `warn`    | Sale allowed after one-key acknowledgement. Nothing is recorded unless `compliance.logOverrides` is on. |
| `off`     | No check, no prompt                                                                                     |

**Defaults: `off` for every class.** The owner switches checks on per class whenever they
want, or all at once with the "Compliance mode" preset (§4.4). The help text gives the legal
basis (s.22, s.24(3), s.27) in one line. There are no warnings, acknowledgements or logging when
a check is turned off.

- **Keeping the bother low when a check is on:**
  - The licence number, its expiry and an optional photo of the licence are captured **once per
    customer account**, never per sale.
  - The licence-expiry reminder for that customer is informational only.
  - Licence capture is always optional when creating a customer.

**Signed orders (s.24(3)) are a separate setting:**

| Mode        | Behaviour                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| `require`   | Signed order (LPO photo, signature on screen at delivery, or reference number) needed before completing a sale of A/B/C-II |
| `follow_up` | Sale completes. An "order to follow within 24 h" task is created and tracked.                                              |
| `off`       | Not captured                                                                                                               |

The default is `off`. This setting is owner-controlled in the same way.

**Buyer type** is recorded on the account: pharmacy, drug shop, clinic, hospital, NGO, individual
or other. This is optional. If the owner turns on buyer checks, it enables **info-level** hints
such as "drug shops are not licensed to stock Class B". These hints follow the same per-class
mode.

**Business records kept whatever the settings:**

- buyer name on the invoice ("Walk-in" allowed for cash sales)
- **batch and expiry on every line**

These are not compliance logs. They are normal invoice content. They cost nothing at the desk
and are what make recalls, returns and supplier disputes manageable.

### 10.4 Wholesale workflow & features

**Customer (B2B) accounts:**

- business name and type
- contacts, delivery address, area/route
- TIN (optional; never required)
- licence number and expiry (optional)
- price list
- credit limit and terms (cash / 7 / 14 / 30 days)
- assigned sales rep

**Documents.** Each step is optional, so a simple counter sale can go straight to an invoice:

```
Quotation / Proforma → Sales order → Picking list (FEFO, by shelf) → Delivery note
      → Tax invoice (EFRIS when enabled; batch + expiry per line) → Payment receipt → Statement
Credit note / Customer return ← (only for batches we actually sold to that customer)
```

**Fast order entry.** The same speed goals as the retail POS apply:

- A keyboard grid: type, Enter, qty.
- Quantities are in **cartons or boxes** by default.
- Price list and quantity breaks apply automatically.
- "Repeat last order" and "this customer's usual items".
- **Paste a WhatsApp order.** Most wholesale orders arrive as WhatsApp messages such as
  "Amoxyl 500 x 5 boxes, PCM 2 cartons…". The text is parsed into order lines by the same
  matcher used for invoices (§5.3), and staff confirm with one key. A photo of a handwritten LPO
  goes through the OCR pipeline (§5.2).

**Pricing:**

- Multiple price lists (retail, wholesale, special/contract), with quantity-break pricing.
- **Minimum-margin guard:** warn when a price or discount falls below cost + X%.
- Price-list changes are logged.

**Stock rules:**

- FEFO picking.
- An optional **minimum remaining shelf life per customer or overall**, for example "don't send
  stock with less than 6 months to expiry to customers". Customers often reject short-dated
  goods.
- Wholesale minimum sell unit per product, for example "box only, no strips".

**Credit control:**

- Credit-limit check, with the mode set by the owner: block, warn, or manager-PIN override.
- Receivables ageing and overdue alerts through the §8.2 channels.
- Statements sent by email or WhatsApp.

**Returns:**

- A return is checked against the batches and quantities sold to that customer.
- Returned goods go to **quarantine** until inspected.
- A return reason is required.

**Recall:**

- For a recalled batch, the system lists **every customer who received it**, with quantities,
  dates and invoice numbers.
- It produces customer recall letters or messages.
- This is the strongest traceability feature for a wholesaler.

**Reports:**

- sales by customer, rep, area and product
- receivables ageing
- margin by price list
- top and lapsing customers ("stopped ordering in 30 days")
- stock by location
- short-dated stock suitable for clearance

**Later (Phase 3):**

- Sales-rep app: the PWA takes orders offline at customers' premises and syncs later.
- Delivery tracking with proof-of-delivery photo or signature.
- A customer self-ordering portal.

### 10.5 Data model additions

```
customers  + type[pharmacy|drug_shop|clinic|hospital|ngo|individual|other], business_name, tin,
             licence_no?, licence_expiry?, licence_doc_blob?, price_list_id, credit_limit,
             terms_days, rep_user_id?, route?
price_lists(id, name, kind[retail|wholesale|contract]) ;
price_list_items(price_list_id, product_id, unit_level, price, min_qty)
sales_documents(id, kind[quote|order|delivery|invoice|credit_note], number, customer_id,
                branch_id, status, ref_document_id?, due_date?, efris_fdn?)
sales_document_lines(doc_id, product_id, batch_id, unit_level, qty, qty_base, price, discount)
signed_orders(id, sales_document_id, mode[lpo_photo|signature|reference], blob_key?, ref?,
              purchaser_name, purchaser_address, occupation, purpose, due_by?, received_at?)
customer_ledger(id, customer_id, doc_id, debit, credit, at)          -- receivables
settings: wholesale.buyerLicenceCheck{classA,classB,classC2,pom,otc} ∈ require|warn|off  (default all off)
          wholesale.signedOrder ∈ require|follow_up|off                                (default off)
          compliance.* (see §4.4)                                                       (default all off)
          wholesale.minShelfLifeMonths, wholesale.creditLimitMode ∈ block|warn|pin
```

---

## 11. Compliance engine & reports

### 11.1 Rule packs

Rules are declarative data plus small typed predicates in `/packages/rules`. A rule pack is
versioned and has a sign-off record (`/docs/rulepacks/UG-cap206-v1.md`, signed by the pharmacist
product owner). Example:

```ts
rule('UG.cap206.s24.classified_book', {
  when: (line) => ['A', 'B', 'C2'].includes(line.product.regClass),
  at: 'before_sale_complete',
  require: ['classifiedDrugsBook.entry'],
  setting: 'compliance.classifiedDrugsBook', // owner-controlled: off (default) | warn | block
  cite: 'NDP/A Act Cap 206 s.24',
});
```

- Rule packs define _what_ each rule checks. **The owner's settings decide whether a rule runs
  and how strongly** (`off` / `warn` / `block`). Rules default to `off`, except the patient-safety
  stock blocks.

- The licence profile (pharmacy vs drug shop) supplies the class and supervision rules that
  apply _if_ the owner switches `compliance.classRestrictions` / `pharmacistOnDuty` on.
- When the NDHPA 2026 regulations are published, we add a `UG-ndhpa2026-v1` pack. No code changes
  should be needed for most updates.

### 11.2 Inspection readiness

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

### 11.3 Retention

- The default retention for all regulatory records and documents is **5 years**. This is
  stricter than the 2-year rules in s.21/s.24 and matches the 5-year expired-drug rule.
- Retention is configurable upward only.

### 11.4 Business reports

- Shift and day close (Z-report): sales by payment method, expected vs counted cash, voids,
  discounts and refunds by user.
- Gross profit by day, product, category and staff member (batch-cost based).
- Stock valuation at cost and at retail.
- Fast/slow movers; supplier price history and performance.
- Expiry losses over time, which shows the ROI of the system.
- Customer credit ageing.
- All reports export to Excel/PDF.

---

## 12. Integrations (all optional plugins)

| Integration                                                | Phase | Approach                                                                                                                                                                                          |
| ---------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Thermal receipt and dispensing-label printers, cash drawer | 1     | ESC/POS through Tauri (USB/serial/network). Browser print fallback.                                                                                                                               |
| USB/Bluetooth barcode scanners                             | 1     | HID keyboard wedge                                                                                                                                                                                |
| Google Drive backup                                        | 1     | `drive.file` OAuth scope                                                                                                                                                                          |
| URA EFRIS                                                  | 3     | System-to-system API. Online submit with an offline queue per URA spec. Print FDN, verification code and QR. Commodity code mapping per product.                                                  |
| Mobile money (MTN MoMo, Airtel Money)                      | 1 → 3 | Phase 1: record the reference and import statements for reconciliation. Phase 3: collections API (direct MTN MoMo Open API, or an aggregator as a plugin).                                        |
| Email alerts and digests                                   | 1     | Client's own SMTP (no dependency), or our cloud relay for subscribers (§8.2)                                                                                                                      |
| SMS (alerts, refill reminders, receipts)                   | 2     | Gateway plugin interface (e.g. Africa's Talking or a local aggregator). Client's account or resold credits.                                                                                       |
| Insurance/corporate schemes                                | 4     | Member capture, co-pay split, claim export                                                                                                                                                        |
| Accounting export                                          | 3     | CSV/Excel, QuickBooks-compatible                                                                                                                                                                  |
| Supplier e-invoices                                        | 4     | Publish an open JSON invoice schema so wholesalers can send structured invoices (or a QR on paper invoices). Once suppliers adopt it, no OCR is needed. **This is our long-term network effect.** |

---

## 13. Security & privacy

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

## 14. Commercial model, white-label branding & anti-resale protection

### 14.1 Two offers, one codebase

|                  | **Own it** (one-time purchase)                                                                                                                                                                                                                                       | **Pay monthly** (subscription)                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Delivery         | Desktop app installed on the pharmacy's PCs (N seats). Phones and tablets use the PWA, served from the pharmacy's own desktop hub over the LAN.                                                                                                                      | Web app + desktop app + phones                                                                                            |
| Branding         | Full white-label: pharmacy name, logo, colours, app name and icon, receipts and labels (§14.2)                                                                                                                                                                       | Pharmacy logo and name on receipts, labels and app (full custom app name/icon may be a higher tier)                       |
| Data             | On their PCs and their own Google Drive. Our cloud is an optional add-on.                                                                                                                                                                                            | Our cloud included (sync, backup, remote owner dashboard, server-side alerts)                                             |
| Updates          | Included for 12 months. After that, an optional **annual maintenance plan** covers app updates, new rule packs (NDHPA changes), guideline pack updates, EFRIS changes, catalogue and AI model updates. Without it, the last installed version keeps working forever. | Always included                                                                                                           |
| If payment stops | N/A (perpetual right to use the installed version)                                                                                                                                                                                                                   | Grace period (e.g. 30 days), then **read-only with full data export**. Sales are blocked, but data is never held hostage. |

Both offers are the same software, distinguished only by the signed licence (§14.4).

**Contract wording (important).** In both cases the client buys a **licence to use** the
software. They do not buy ownership of the software itself.

- "Completely owned by the pharmacy" means they own their **data**, their **branding** and a
  **permanent, non-transferable right to use** their installation.
- It does not mean they own the code. This is standard for all commercial software, and it is
  the legal basis for stopping resale.

### 14.2 White-label branding

- **Brand pack.** It contains:
  - logo
  - colours
  - app display name and icon
  - receipt, label and report headers and footers
  - splash screen
  - contact details

  The pharmacy's **identity fields** are also part of it: legal name, trading name, NDA/NDHPA
  premises licence number and address. The TIN is **optional**: it is included and printed only
  if the client provides it (§3.1, principle 6).

- **What the client can change themselves:** colours, logo artwork, receipt footer text, layout
  preferences.
- **What only we can change:** the **identity fields**, because they are inside the signed
  licence (§14.3). Legitimate changes, such as a rename with documents, are re-issued quickly.
- **Branded builds** (for "Own it"):
  - A CI pipeline takes a brand pack and produces a signed installer with the pharmacy's app
    name and icon.
  - That client's licence ID is embedded in the build.
- **Runtime theming** uses CSS design tokens, so any build can apply a brand pack without
  rebuilding.

### 14.3 Stopping resale: a layered defence

Any software running on a customer's machine can eventually be cracked by a determined expert, so
we cannot make resale _impossible_. What we can do is make a resold copy **illegal, useless to
the buyer, detectable and not worth the effort**. Each layer below covers gaps in the others.

1. **Bind the licence to the pharmacy's legal identity. This is our strongest lever.**
   - The licence is cryptographically signed by us (Ed25519) and contains the pharmacy's legal
     name, NDA/NDHPA premises licence number and address. The TIN is included only if the client
     chose to provide it.
   - These fields are printed on **every receipt, dispensing label, EFRIS invoice, Prescription
     Book, Classified Drugs Book and inspection report**, and they cannot be edited locally.
   - A copy resold to another pharmacy would put the _original_ pharmacy's identity on the
     buyer's receipts, labels and NDA books. An NDA inspector would immediately see the wrong
     name and licence number. **A resold copy is useless for running a legitimate pharmacy.**
2. **Activation and seat limits.**
   - Each installation generates a device key pair, held in the OS keystore or TPM where
     available.
   - Activation means we sign the device's public key plus a hardware fingerprint hash into the
     licence.
   - Activation works online in one request, or **offline via a short code exchange** by SMS,
     WhatsApp or phone, for pharmacies without internet.
   - The licence states a seat limit. Hardware changes allow N self-service re-activations a
     year; more than that needs a call to us.
   - "Own it" needs no periodic check-in, which protects privacy. **Downloads of updates and
     content packs, however, require a valid licence and active maintenance.**
   - Subscription licences refresh monthly, with a 30-day offline grace period.
3. **Content and updates as the real moat.**
   - The value grows over time: rule packs for regulatory changes, guideline pack updates, EFRIS
     changes, drug catalogue updates and better AI models.
   - All of these come only through the licensed update channel. A pirated copy falls behind the
     regulations within months.
4. **Detection and traceability.**
   - The activation server flags one licence activating on many devices or networks.
   - If the client has enabled EFRIS, EFRIS registration also ties devices to their TIN.
   - A **licence-ID watermark**, invisible and in metadata, goes into exported PDFs, backups and
     reports, so a leaked or resold installation can be traced to its source licence.
5. **Code protection, kept proportionate.**
   - We ship compiled and minified builds only, never source.
   - Licence verification and integrity checks live in the Rust layer, and the web bundle's
     hashes are verified at start-up against a signed manifest.
   - Updates are signed.
   - Don't over-invest in obfuscation. Layers 1–4 matter more.
6. **Legal.**
   - The end-user licence agreement (EULA) states: non-exclusive, **non-transferable**, licensed
     to one legal entity and its listed premises, no resale, sublicensing, rental or reverse
     engineering, audit rights, and termination for breach.
   - Acceptance is click-through and recorded with a signed timestamp.
   - Register the product name as a trademark with URSB, and keep proof of authorship of the code
     (dated repository history) for copyright enforcement. Uganda enacted new copyright
     legislation in 2026. **[VALIDATE]** Have a Ugandan IP lawyer review the EULA.
7. **Turn would-be resellers into partners.** IT consultants and suppliers who want to sell the
   system can join an **official reseller/partner programme** with wholesale pricing or
   commission. Every sale they make issues a proper licence through our portal. This channel
   costs less than chasing pirates.

**Never lock data.** Even on revocation or lapse, data export always works. This protects
patients and our reputation, and it is consistent with the Data Protection and Privacy Act.

### 14.4 Licence file & licensing service

```jsonc
{
  "licenceId": "lic_01J…",
  "type": "perpetual" | "subscription",
  "tenant": { "legalName": "…", "tradingName": "…", "tin": null /* optional */,
              "premisesLicenceNo": "…", "address": "…" },
  "licenceProfile": "retail_pharmacy" | "drug_shop" | "wholesale_pharmacy" | "wholesale_and_retail",
  "branches": 1, "seats": 3,
  "features": ["pos", "ingest_ocr", "cds", "cloud_sync", "efris", "..."],
  "maintenanceUntil": "2027-12-01",        // perpetual: updates allowed until
  "validUntil": null,                       // subscription: refresh date
  "brandPackHash": "sha256:…",
  "devices": [ { "deviceId": "…", "pubKey": "…", "fingerprintHash": "…", "activatedAt": "…" } ],
  "issuedAt": "…",
  "sig": "ed25519:…"                        // over canonical JSON; public key embedded in app
}
```

- **Licensing service:** a small Cloudflare Worker + D1 (already in the stack). It handles
  issuing, activation (online and offline code), revocation, the partner portal and the
  branded-build trigger. It also has an internal admin console for us.
- **Phase 1** only needs a CLI that issues and signs licences offline. The service comes in
  Phase 3, before selling at scale.

---

## 15. Roadmap: pilot-first

The pilot is **Titanium Family Medicare Limited**:

- NDA licence No. NDA/PRE/WHP/0020
- Masanafu, Sentema Road, Kampala
- Logo to follow
- **No TIN.** The client prefers not to share it, and the system must not need it (§3.1,
  principle 6).
- **One premises.** It is legally a wholesale pharmacy but in practice mostly sells retail, so
  it uses the `wholesale_and_retail` profile with **one premises and a single stock pool**
  (§10.1). The **retail POS is the home screen**, and the wholesale desk is one key away.

It must get **a working system on
the first visit**. The fixtures (40 real supplier invoices and 60 pack photos, §5.6) will mostly
be collected _during_ that pilot. So Phase 1 must be genuinely useful **before** the AI is tuned,
and it must include a way to collect those fixtures.

| Phase                                                 | Duration (indicative) | Deliverables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Exit criteria                                                                                                                                         |
| ----------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0: Spikes**                                         | 1–2 weeks             | SQLite-WASM/OPFS + Tauri SQLite behind the shared Kysely layer; search index perf on 20k synthetic products on a low-end PC; PaddleOCR-in-browser spike on **synthetic and public sample invoices** (does not wait for real fixtures); licence-file and brand-pack ADR; confirm regs status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | §4.1 perf met in spike; OCR spike runs offline on target hardware                                                                                     |
| **1: Pilot build (Titanium Family Medicare edition)** | 8–10 weeks            | Monorepo; core ops/projections; catalogue + units + seed import + quick product add; batches/FEFO; POS per §4 (without line-busting); shifts/Z-report; GRN smart grid + CSV/XLSX + digital-PDF (T0) **+ invoice photo capture with first-pass T1 OCR as an assistant** (user corrects in the grid); expiry and stock alerts with user-set levels (§8.1), in-app + email via SMTP; dispensing labels and receipts with manual/shorthand dose instructions; users/roles/PIN/audit; basic reports; local + Google Drive encrypted backup/restore; **branded build + offline-signed licence for the pilot** (§14); **"Data capture kit"**: consented capture of invoices + pack photos into a redacted fixtures package (§5.6); **wholesale desk essentials (§10): licence profiles, B2B accounts, price lists, invoices + delivery notes with batch/expiry, credit sales and receivables, returns to quarantine, buyer-licence and signed-order settings**; PWA + Windows installer. _Adding wholesale may extend Phase 1 to about 10–12 weeks._ | Runs real retail **and wholesale** sales at the pilot for 2 weeks; restore-on-new-PC passes; §4.1 targets met; fixtures collected                     |
| **2: No more typing + assisted dispensing v1**        | 8–10 weeks            | OCR tuned on the pilot's fixtures + supplier templates + digital-tick UI + scan-to-tick; pack-photo onboarding; stock taking (§7); Prescription Book, Classified Drugs Book, controlled register; LAN hub multi-till + phone line-busting; customers & credit; **assisted dispensing engine (§9)** + first reviewed guideline pack for a **priority list of about 30 drugs** chosen from the pilot's sales data (common paediatric and antimalarial/antibiotic/analgesic items) + guideline document lookup; **forecasting v1 and reorder suggestions (§8.3)**; wholesale quotes/orders, WhatsApp-order parsing, statements, recall lists (§10.4); SMS plugin                                                                                                                                                                                                                                                                                                                                                                                 | §5.1 verification-time target met on the fixtures; CDS test suite 100% green and pharmacist sign-off; CDS time budget (§9.4) met; rule-pack sign-off  |
| **3: Connected business & selling at scale**          | 8 weeks               | Cloud sync (Cloudflare) + subscription tier + owner mobile dashboard + server-side alerts + multi-branch & transfers; licensing service + activation + branded-build pipeline + partner portal (§14); EFRIS; MoMo collections; T2 local VLM; T3 hosted inference (opt-in); self-host server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Owner sees live sales remotely; a second, non-pilot client onboarded end-to-end through the licensing service; EFRIS sandbox certified **[VALIDATE]** |
| **4: Intelligence**                                   | ongoing               | Global forecasting model; expanded interaction table; more guideline packs; generated (cited) guideline answers; multi-language and pictogram labels; LoRA fine-tune on collected fixtures; supplier e-invoice network; pill-counting R&D                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |                                                                                                                                                       |

---

## 16. Engineering rules for the implementer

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
9. **No invented clinical content.** Dose values, contraindications and interactions come only
   from reviewed guideline packs built from documents in `/docs/references/`. Until those
   exist, use a pack clearly marked `TEST ONLY — NOT FOR CLINICAL USE`.
10. **Licence checks live in the core.** They cannot be bypassed by UI changes. Identity fields
    on receipts and labels always come from the verified licence.
11. **Commit hygiene.** Make small PRs per module, each with a short description and screenshots
    for UI changes.

### 16.1 Reviewer checklist (what will be checked)

- [ ] Works fully offline (network disabled in DevTools / cable unplugged) for sale, receive and
      count.
- [ ] Stock is derived from movements, with no mutable qty columns written directly.
- [ ] Every mutation produces a hash-chained op, and projections can be rebuilt with identical
      results.
- [ ] FEFO picks the earliest-expiring non-expired batch. Expired, recalled and quarantined
      batches are blocked.
- [ ] Unit-of-measure maths is correct, and there is no floating-point money anywhere.
- [ ] §4.1 performance targets met on the reference DB and hardware profile.
- [ ] Rule-pack behaviour matches §1.3 and §4.4, with citations present. All compliance rules
      default to `off`. With a rule off there is no prompt and no record. Override records exist
      only when `compliance.logOverrides` is on.
- [ ] Backup → wipe → restore reproduces an identical DB (hash compare).
- [ ] Two devices with conflicting offline edits converge to the same state.
- [ ] Invoice pipeline meets the fixture accuracy and verification-time targets, with regression
      tests in CI.
- [ ] No third-party runtime service is required for any core feature.
- [ ] Personal data minimised, access-controlled and encrypted in backups.
- [ ] CDS: no prompts for unflagged drugs; flagged drugs within the §9.4 time budget; every
      suggestion cites its pack and page; pack test suite 100% green; all actions logged.
- [ ] Forecasting excludes stock-out days and never suggests more than can be sold before
      expiry; explanations shown.
- [ ] Notifications deduplicated, respect user preferences, and queue offline.
- [ ] Licence tampering (editing identity fields or the licence file) is detected and blocks
      sales; data export still works.
- [ ] Wholesale: every invoice line carries batch and expiry; buyer-licence and signed-order
      settings behave per mode for each class (`require` / `warn` / `off`, default `off`); returns only for batches sold to that customer; the recall list for a batch is
      complete.

---

## 17. Open questions for the product owner

**Answered (27 Nov 2026):**

- **Wholesale.** The pilot is a wholesale pharmacy. Design for both, mainly retail. Wholesale
  rules are included, and the owner can allow sales without the buyer's NDA licence (§10.3).
- **Pricing.** Two offers: one-time purchase with white-label branding, or a monthly
  subscription. Resale must be prevented (§14).
- **Pilot.** Titanium Family Medicare Limited (NDA/PRE/WHP/0020, Masanafu, Sentema Road,
  Kampala). It provides the 40 invoices and 60 pack photos, collected
  mostly during the pilot, so Phase 1 must already work (§15).
- **Assisted dispensing.** Wanted, toggleable, and driven by guidelines the product owner
  supplies (§9).
- **Notifications.** Email or SMS, chosen by the client, with user-set levels (§8).
- **Forecasting.** Wanted (§8.3).

**Still open:**

1. **The pilot's logo.** The pilot's other details are settled (§15):
   - Legal name, licence number and address are known.
   - It runs a mostly retail business from one premises.
   - No TIN will be provided.
2. **The pilot's hardware:** PC specs, OS, printers (receipt and label?), scanners, phones,
   internet reliability.
3. **Guideline and process documents** to attach in `/docs/references/`: Uganda Clinical
   Guidelines edition, prescribing guidelines, and the documents describing the desired checkout
   and dispensing flow. Also, who reviews and signs off clinical packs (presumably the product
   owner as pharmacist)?
4. **Price points** for "Own it", the maintenance plan and the subscription tiers. Will "Powered
   by …" attribution be removable, and at what price?
5. **SMS provider preference**, and whether we resell SMS credits.
6. **EFRIS urgency** for target clients (VAT-registered or designated?).
7. **Regulatory documents:** the retail section of the 2014 Licensing Regulations, the current
   NDA/NDHPA private-pharmacy GPP checklist, and any NDHPA 2026 regulations.
8. **Product brand name and domain** (needed for the licensing service, cloud and trademark
   registration).

---

## 18. Sources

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

**Commercial / IP**

- [Museveni signs copyright law in latest batch of Acts (UBC, 2026)](https://ubc.go.ug/?p=23883)

**Clinical decision support & labelling (no links verified; look up current editions)**

- Uganda Clinical Guidelines (MoH Uganda), edition to be supplied by the product owner
- USP Pictograms; FIP pictogram project (medication-label pictograms)
- US FDA guidance "Clinical Decision Support Software" (2022), as a reference for the
  "transparent CDS" principle

**Local-first sync**

- [Local-first sync engines 2026: ElectricSQL vs PowerSync vs Triplit](https://www.pistack.xyz/posts/2026-10-21-local-first-sync-engines-electricsql-powersync-triplit/)
- [ElectricSQL: alternatives](https://electric-sql.com/docs/reference/alternatives)
