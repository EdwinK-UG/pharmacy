# ADR-036: Invoice reader for pharmacies that keep their existing system

- **Status:** Proposed
- **Date:** 2026-12-17
- **Milestone:** IR0 (Invoice Reader — Phase 0 Design)
- **PLAN references:** §5 (invoice ingestion), §12 (integrations), §13 (security & privacy), §14 (licensing); ADR-004 (offline reader), ADR-005 (receiving parsers), ADR-010 (licensing & branding), ADR-012 (reports & exports), ADR-016 (Cloudflare hosting & test licence), ADR-022 (cloud reading, entitlement & privacy), ADR-023 (phone link), ADR-029 (moving in from another system)

## Context

Many Ugandan and East African pharmacies want to keep their existing pharmacy management system (often an older desktop or LAN system) while adopting DawaTill's invoice photo reading when stock arrives. Re-typing 20–50 invoice lines by hand takes 15–20 minutes and introduces batch, expiry, quantity, and cost errors.

DawaTill already has the core reading machinery in this monorepo:

- **Cloud reader (`apps/cloud-reader`, `@dawa/cloud-reading`, ADR-022):** finds ~99.9% of invoice lines, ~88% of batch numbers, ~97% of expiry dates, and ~98% of quantities/prices/amounts (~5.5 s/invoice). Never stores or logs images or answers. Protected by signed licence + per-photo Ed25519 device proof + KV rate limits and monthly trial/paid allowances.
- **Offline reader (`@dawa/ingest`, ADR-004):** PaddleOCR PP-OCRv6 tiny on `onnxruntime-web` + OpenCV (rewritten at build time without `eval`) + table reconstruction (`layout.ts`). Finds ~51% of invoice lines; stays as the offline fallback when there is no internet or the cloud reader fails/times out.
- **Product matcher, normalisers, and validators (`@dawa/ingest`):** `matchInvoiceLine`, integer UGX/date/pack/batch normalisers, `validateDraftGrn`, and move-in spreadsheet parsers (`src/legacy/`).
- **Phone link (`apps/web/src/phone-link`, ADR-023):** QR pairing and end-to-end encrypted relay through the Worker's `LINKS` Durable Object (AES-256-GCM key only in the URL fragment; phone needs no licence).
- **Offline spreadsheet writer (`write-excel-file@4.1.1`, ADR-012):** pinned, already in the workspace.

Target environment constraints match DawaTill: a 4 GB RAM Windows 10 PC where the pharmacy's existing system runs, paired with a budget Android phone (or direct camera/upload), over intermittent mobile data, with all money in whole Uganda shillings (integers) and dates/times in `Africa/Kampala`.

## Decision

Build a small, standalone web app in the same monorepo — **`apps/invoice-reader`** — that turns photographed (or digital) supplier invoices into checked CSV or Excel files laid out exactly as the pharmacy's existing system expects, reusing DawaTill's reader rather than building a second one.

### 1. Package split: one reader, two apps

#### 1.1 `packages/reader-kit` (Phase 1 — pure move, zero behaviour change)

Extract the browser-side reading modules shared by `apps/web` and `apps/invoice-reader` out of `apps/web` into a new workspace package `@dawa/reader-kit`:

- `ocr/`: `ocr.worker.ts`, `ocr-client.ts`
- `reading/`: `cloud-client.ts`, `policy.ts`, `mode.ts`, `choice.ts`, `resize.ts`, `session-id.ts`, `provider.ts`
- `receiving/`: `ocr-extractor.ts`, `reader-flags.ts`

DawaTill's existing unit tests (`ocr-client.test.ts`, `cloud-client.test.ts`, `policy.test.ts`, `mode.test.ts`, `choice.test.ts`, `reader-flags.test.ts`, `source-guards.test.ts`) stay in `apps/web` exercising the re-exports unchanged, while `packages/reader-kit` adds its own unit tests (`reader-kit.test.ts`) covering the shared kit directly.

DawaTill's ledger-specific glue (`loadSettings`, `readStoredLicence`, `getAppLedger`, `LicenceProvider` integration) and build-time environment flags (`__DAWA_TEST_MODE__`, `VITE_CLOUD_READER_URL`) stay in `apps/web` behind a minimal interface implemented by each app:

```ts
export interface ReaderIdentityProvider {
  loadCloudIdentity(): Promise<CloudIdentity | null>;
  currentReadingMode(): Promise<ReadingMode>;
}
```

`apps/web` imports these modules from `@dawa/reader-kit` with zero behaviour change, unchanged tests, identical `pnpm reader:eval` synthetic metrics, and bundle sizes within 1%.

#### 1.2 `apps/invoice-reader` (Phase 2 — standalone Vite + React PWA)

- Shares `@dawa/ui`, `@dawa/ingest`, `@dawa/cloud-reading`, `@dawa/licensing`, `@dawa/reader-kit`, and `write-excel-file@4.1.1`.
- **No SQLite ledger, no sales, no stock, no `OP_SCHEMA_VERSION` change.** It never writes to DawaTill's ledger.
- **Single placeholder config file (`apps/invoice-reader/src/config.ts`):** holds the app name (`"DawaTill Invoice Reader"`, placeholder), target origin (`"https://invoice.dawatill.app"`, placeholder), and cloud reader host settings. The web manifest, phone-link page URL, and CSP checks read from this config so renaming or assigning a final subdomain later is a single edit.
- **Local persistence (IndexedDB on that computer only):**
  1. `licence` & `deviceKeys`: signed licence + Ed25519 device keypair (reusing `@dawa/licensing` activation flow).
  2. `products`: the pharmacy's uploaded product list (processed in a Web Worker, never uploaded).
  3. `aliases`: learned per-supplier matches (`supplierKey + normalizedDescription -> productCode`).
  4. `profiles`: saved `ExportProfile` JSON records.
  5. `exportHistory`: `{ id, supplierKey, invoiceNo, invoiceDate, totalUgx, profileId, fileName, exportedAt }` for duplicate-export warnings.
  6. `usageCounter`: local reads-per-calendar-month counter hook (no pricing/plan UI in MVP).
- **Nothing about the invoice content or photos is stored after export**, only the compact `exportHistory` entry. Settings includes **"Clear this computer's data"**.

### 2. End-to-end workflow (four screens, plain phone-friendly wording)

Screen wording avoids jargon ("GRN", "OCR", "blister"); it uses plain words ("invoice", "read", "check", "save file", "strip"). See [`docs/design/invoice-reader/screens.md`](../design/invoice-reader/screens.md) for wireframes.

1. **Start:** big **"Read an invoice"** button, **"Use my phone"** (QR in Phase 3), recent exports, settings. First run walks through licence activation, product list upload, and picking/building an export profile (each with a plain one-line explanation and "Skip for now" where safe).
2. **Photos:** add pages (camera or file picker, or via phone link in Phase 3), reorder, remove, **"Read"**. Multi-page invoices send one `session` id per invoice.
3. **Check:** review grid with invoice header (`supplierName`, `invoiceNo`, `invoiceDate`, `totalUgx`) and one row per line.
   - Uncertain cells from the reader are **amber** until the person checks them.
   - `qty × unitCost = lineTotal` check; any mismatch marks those three cells amber.
   - Sum of lines vs. invoice total shown as a plain note (VAT or discounts can explain a difference).
   - Batch and expiry are required for medicines on the Check screen (whether they appear as columns in the exported file is controlled by the export profile).
   - Unmatched lines are flagged with an inline search chooser over the pharmacy's uploaded product list (by name or code). Confirming a match saves a learned alias for that supplier.
   - **Every line needs a tick.** Export stays disabled until every amber cell is checked and every line is ticked. Keyboard-friendly on PC (`Tab`, `Enter`, arrow keys); large tap targets on phone.
4. **Save:** **"Save file for \<profile name\>"** showing the filename-safe output name (`<supplier>-<invoice-no>-<date>.<ext>`), duplicate-export check against local `exportHistory` (`"You exported this invoice on <date>. Export again?"`), plus **"Save to folder"** (File System Access API on Chrome/Edge PC, Phase 3) and **"Copy rows"** (clipboard TSV, Phase 3). After saving: `"Now import <file name> in your system"` plus any short import-screen note on the profile.

### 3. Reading policy & fallback

- **Default:** existing cloud reader (`POST /v1/read/invoice`) with licence + Ed25519 device proof + `session` id per invoice, identical to DawaTill (ADR-022). Existing prompts (`PROMPT_VERSION`), models, and device proof rules are untouched.
- **Offline / error / timeout:** same `readWithPolicy` fallback and plain messages as DawaTill, offering the on-device offline reader.
- **HTTP 402 (`allowance_exhausted` / `not_entitled`):** existing `"Cloud reading is part of DawaTill Plus"` message with brand contact details and `"Read on this computer instead"`. No payment flow, prices, or plan names in MVP.
- **Phase 3 T0 inputs:** digital PDFs (text layer via already-pinned `pdfjs-dist@6.5.438`) and Excel/CSV supplier invoices bypass camera/OCR via `@dawa/ingest` T0 parsers.

### 4. Data model

#### 4.1 `ReaderInvoice` (in memory during review only)

- **Header:** `supplierName`, `invoiceNo`, `invoiceDate` (`YYYY-MM-DD | null`), `totalUgx` (integer), `sourcePages` (count), `readBy` (`'cloud' | 'offline' | 'pdf' | 'excel'`).
- **Lines:** all fields of `DraftInvoiceLine` plus `productCode: string | null`, `productName: string | null`, `matchSource: 'alias' | 'gtin' | 'fuzzy' | 'manual' | 'none'`, `confirmed: boolean`, `checkedCells: string[]`.

#### 4.2 Product list matching

- One-time CSV/XLSX upload exported from the pharmacy's existing system, parsed in a dedicated Web Worker (untrusted input: file size cap, no formula evaluation, plain strings only, per ADR-005).
- Column-mapping wizard guesses columns and remembers the mapping per header fingerprint. Fields: `productCode` (required), `name` (required), `genericName`, `strength`, `dosageForm`, `packBaseQty`, `barcode`.
- Rows map to `MatchableProduct` and match via `matchInvoiceLine` (learned supplier alias → GTIN/barcode → fuzzy with exact strength & form compatibility).
- Re-uploading replaces the product list and drops learned aliases whose `productCode` no longer exists, displaying the dropped count.

#### 4.3 `ExportProfile` (JSON in IndexedDB; `.json` import/export in Phase 3)

```ts
export interface ExportProfile {
  id: string;
  name: string;
  systemName: string; // free text
  version: number;
  fileType: 'csv' | 'xlsx';
  csv: {
    delimiter: ',' | ';' | '\t';
    encoding: 'utf-8' | 'utf-8-bom' | 'windows-1252';
    lineEnding: 'crlf' | 'lf'; // default: 'crlf'
    quoteRule: 'as-needed' | 'always';
    includeHeaderRow: boolean;
  };
  columns: Array<{
    header: string;
    source:
      | 'supplierName'
      | 'invoiceNo'
      | 'invoiceDate'
      | 'lineNo'
      | 'productCode'
      | 'productName'
      | 'descriptionAsRead'
      | 'packText'
      | 'qty'
      | 'freeQty'
      | 'qtyPlusFree'
      | 'qtyInBaseUnits'
      | 'unitCost'
      | 'unitCostPerBaseUnit'
      | 'lineTotal'
      | 'batchNo'
      | 'expiry'
      | 'fixed'
      | 'blank';
    fixedValue?: string;
    dateFormat?: 'YYYY-MM-DD' | 'DD/MM/YYYY' | 'MM/DD/YYYY' | 'DD-MM-YYYY' | 'DD-MMM-YY' | 'MM/YYYY' | 'YYYY-MM';
    monthOnlyExpiryDay?: 'first' | 'last'; // default: 'last'
    numberSeparators?: boolean; // default: false (plain integers)
  }>;
  unmatchedLines: 'block' | 'blank-code' | 'omit'; // default: 'block'
  layout: 'flat' | 'header-block'; // default: 'flat'
  xlsxDatesAsExcelSerial?: boolean; // default: false (written as formatted text)
  importNote?: string; // optional short note shown after saving
}
```

- **CSV formula neutralisation:** any **text** cell starting with `=`, `+`, `-`, `@`, `\t`, or `\r` is prefixed with `'` so Excel cannot execute it as a formula (never applied to numeric sources).
- **XLSX:** written with `write-excel-file@4.1.1` (already pinned), single sheet, header row, formatted text dates by default (never `.xls`).
- **Built-in profiles (MVP):**
  1. **`DawaTill standard`:** flat UTF-8 CSV with every standard column, documented in `docs/`, usable as the default and as an import format for DawaTill itself later.
  2. **`Custom`:** built in-app with a column mapper (starting from a sample import file's header row or from scratch) with a live 3-row exact output preview.
  3. **Named third-party system profiles:** never invented; added only from sample import files or vendor instructions supplied by Edwin, backed by synthetic golden-file tests.

### 5. Security, privacy & CSP

- **Strict `_headers` (`apps/invoice-reader/public/_headers`):** modelled on `apps/web/public/_headers`, with no `'unsafe-eval'`, no `'unsafe-inline'` scripts, `object-src 'none'`, `frame-ancestors 'none'`, and `connect-src` restricted strictly to `'self'` plus the cloud reader / phone-link hosts actually used. No Google Drive OAuth origins needed.
- **Build-time checks:** reuse `scripts/lib/opencv-no-eval-plugin.mjs`, copy `source-guards.test.ts` to guarantee no model key name, SDK, or model host appears in `apps/invoice-reader` or `packages/reader-kit`, and run a dist URL scan (`check:dist`) and `_headers` CSP unit test.
- **Privacy:** one-time cloud reading notice on first use (same wording as DawaTill), photos sent only over HTTPS to the cloud reader (never stored), product list / aliases / profiles / history kept only in IndexedDB on that PC, and a one-click **"Clear this computer's data"** action.
- **Public repo discipline:** synthetic fixtures only in git; real answer-key invoice photo and 49-line truth stay strictly in git-ignored `data/fixtures-private/` and only aggregate counts are reported.

### 6. Phase 4: Vendor API (design only — do not build until approved)

For pharmacy-software vendors who want to embed invoice reading directly inside their own software:

- Server-to-server endpoint on `apps/cloud-reader` (e.g. `POST /v1/vendor/read/invoice`), authenticated by a per-client API key (`Authorization: Bearer <key>`).
- Keys are stored **only as SHA-256 hashes** in Workers KV, linked to a `licenceId`, displayed once at creation, revocable immediately, and never logged.
- Enforces the exact same rate limits, daily ceilings, and monthly entitlement/allowance as `/v1/read/invoice`.
- Returns the same JSON response shape as `/v1/read/invoice` plus `schemaVersion: 1`.
- Contractual condition of issuing a key: the vendor must show uncertain cells to a human for confirmation before posting stock.
- **No API key ever ships in a browser app.**

### 7. Phased delivery plan

| Phase | Branch (`neon/*`) | Scope | Acceptance |
| --- | --- | --- | --- |
| **Phase 0** | `neon/invoice-reader-design` | This ADR (`036`), `docs/adr/README.md`, screen sketches (`docs/design/invoice-reader/screens.md`) | Docs-only PR into `dev/phase-1`; report to Edwin and proceed on §12 defaults |
| **Phase 1** | `neon/reader-kit` | Extract `packages/reader-kit`; rewire `apps/web` to import from it | All existing unit & E2E tests pass unchanged; `pnpm reader:eval` synthetic numbers identical; `apps/web` bundle sizes within 1%; `pnpm check:dist` passes |
| **Phase 2** | `neon/invoice-reader-mvp` | `apps/invoice-reader` MVP: licence activation, photo capture, cloud + offline fallback, review grid, product list Worker + matching + aliases, `DawaTill standard` + `Custom` profile mapper, CSV/XLSX export, duplicate warning, clear-data, `_headers` + source guards + dist scan | Profile writer unit tests (delimiters, encodings incl. UTF-8 BOM & Windows-1252, CRLF, quoting, formula neutralisation, all date formats, month-end expiry, integer money, `qtyInBaseUnits`, `unmatchedLines`), synthetic golden-file tests, matching/re-upload tests, Playwright E2E (offline + mocked cloud), CSP + source-guard + dist scan pass; private 49-line answer-key export round-trip check passes (49/49) |
| **Phase 3** | `neon/invoice-reader-import-ux` | Phone link (`Use my phone`), File System Access API folder save, clipboard TSV copy, T0 PDF & Excel invoice inputs, profile `.json` export/import | Unit + E2E tests pass; no change to `apps/cloud-reader` without Edwin's approval |
| **Phase 4** | *(held)* | Vendor server-to-server API | Design only; build only when Edwin approves |

## Deviations from PLAN.md

Extends `docs/PLAN.md` §5 and §12 by packaging the existing invoice-reading pipeline into a standalone companion web app (`apps/invoice-reader`) for pharmacies that have not yet switched their POS/stock system to DawaTill. Does **not** alter DawaTill's till, ledger (`OP_SCHEMA_VERSION = 1`), cloud reader prompts/models, or regulatory opt-in rules.

## Alternatives Considered

| Option | Verdict | Why |
| --- | --- | --- |
| **CSV or Excel file with saved export profile** | **In (Phase 2)** | Highest reach across older pharmacy systems; low risk because the old system's own importer validates every row. |
| **Read pharmacy's exported product list (local)** | **In (Phase 2)** | Essential so exported lines carry the pharmacy's own product codes; read-only and stays on their PC. |
| **Save straight to a chosen folder (File System Access API)** | **In (Phase 3)** | Zero-install UX upgrade on Chrome/Edge PCs for systems with a watched/default import folder; clean fallback to download elsewhere. |
| **Copy rows to clipboard (TSV)** | **In (Phase 3)** | Low-effort extra for systems with Excel-like entry grids; user controls paste location. |
| **Desktop helper watching a folder** | **Later (only if needed)** | Medium operational cost (separate installer, updates, support); only worthwhile if a target system cannot be fed via browser download/folder save. |
| **Server-to-server Vendor API** | **Later (Phase 4, design only)** | Best long-term integration when a vendor cooperates, but requires vendor engineering and API key lifecycle management. |
| **Email invoice photo in** | **Later (if asked)** | Photos sit in a mailbox and email servers; worse privacy and latency than QR phone link. |
| **Screen-typing robot (RPA / keystroke injection)** | **Out (No)** | High patient-safety and stock-corruption risk: one focus shift or wrong field silently posts wrong stock with no validation boundary. |
| **Direct writes into the old system's database** | **Out (No)** | High risk: bypasses the old system's business/stock rules, can corrupt its schema or balances, and may violate its licence terms. |

## Consequences

### Positive
- Pharmacies keeping their old system can immediately benefit from DawaTill's ~99.9% cloud invoice reading without migrating their whole till.
- One shared `@dawa/reader-kit` means every OCR/cloud-reading improvement benefits both DawaTill and the Invoice Reader.
- Zero risk to DawaTill's ledger, existing tests, or CSP.

### Negative / Trade-offs
- Effectiveness depends on the client's existing system having a purchase/GRN file import screen (if it does not, the app still eliminates reading/lookup work via clipboard/CSV but cannot post stock automatically).
- Maintaining `packages/reader-kit` introduces one additional workspace package build step.
- Offline fallback still requires caching the ~6 MB OCR models + OpenCV chunk on first offline use.

### Open Questions for Edwin (do not block Phase 1–2; §12 defaults used in the meantime)

1. **Client systems & sample import files:** Which pharmacy systems do target clients use, and can we get a sample purchase/GRN import file (or vendor import guide) for each? May any third-party system names appear in this public repository? *(Default: `DawaTill standard` + `Custom` column mapper only; no named third-party profiles.)*
2. **Batch & expiry import support:** Do the clients' systems import batch numbers and expiry dates on each line, or only product and quantity? Should the Check screen ever allow skipping batch/expiry for medicines? *(Default: Check screen requires batch and expiry for medicines; export profiles may omit those columns.)*
3. **Licence & pricing:** Should there be a separate reader-only licence feature/type (no till features), what should it cost, and what monthly free allowance should it have? *(Default: reuse existing licence + device proof and existing trial/cloud-reading entitlement; no prices or plan names in MVP, local monthly counter hook only.)*
4. **Product name & web address:** Should the app carry the DawaTill name or a separate name, and what subdomain/origin will host it? *(Default: placeholder `"DawaTill Invoice Reader"` and `"https://invoice.dawatill.app"` in a single `apps/invoice-reader/src/config.ts`.)*
5. **Cloud reader CORS & deployment (when ready to deploy):** Adding the new app's final origin to `apps/cloud-reader` CORS and creating the Cloudflare Pages project/DNS will require Edwin's sign-off before any deploy.
