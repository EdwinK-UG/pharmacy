# ADR-005: Receiving Document Parsers (`xlsx` and `pdfjs-dist`)

- **Status:** Accepted
- **Date:** 2026-11-27
- **Milestone:** M06 (Receiving & Data Capture Kit)
- **References:** `docs/PLAN.md` §5.2, `docs/HANDOFF.md` §4 rule 7

## Context

M06 implements the Tier 0 (T0) exact extraction pipeline for structured supplier invoices:

1. Spreadsheets (`.xlsx` / `.xls`) uploaded via the Receiving column-mapping wizard.
2. Digital PDFs (`.pdf`) with an embedded text layer, reconstructed into rows/columns via `(x, y)` coordinates without invoking OCR.

Both parsers must run 100% offline inside both the PWA browser and the Tauri 2 Windows desktop shell, with zero external CDN requests and strict version/licence governance.

## Decision

We adopt two pinned open-source libraries:

| Package                       | Pinned Version | Licence    | Scope                                                             |
| ----------------------------- | -------------- | ---------- | ----------------------------------------------------------------- |
| `xlsx` (SheetJS CE)           | `0.18.5`       | Apache-2.0 | `@dawa/ingest` — `.xlsx` / `.xls` worksheet extraction            |
| `pdfjs-dist` (Mozilla PDF.js) | `6.5.438`      | Apache-2.0 | `@dawa/web` — lazy-loaded T0 PDF text-layer coordinate extraction |

### Bundle, Offline & Security Considerations

1. **`pdfjs-dist@6.5.438` (Apache-2.0):**
   - Imported lazily inside `apps/web/src/receiving/pdf-extractor.ts` (`await import('pdfjs-dist')`) so it never slows Retail POS cold boot.
   - Worker is bundled locally via Vite `?url` (`pdfjs-dist/build/pdf.worker.min.mjs?url`) and precached by Workbox (`globPatterns` includes `mjs`), eliminating any CDN worker fetch. `useSystemFonts: true` avoids external font fetches.
2. **`xlsx@0.18.5` (Apache-2.0):**
   - Pure JavaScript, zero network calls, works identically in Node (Vitest golden-file tests) and browser (PWA/Tauri).
   - **Security note:** `xlsx@0.18.5` has known upstream prototype-pollution / ReDoS advisories on untrusted adversarial workbooks. Scope & mitigations:
     - Only invoked locally on user-selected supplier invoice spreadsheets in the Receiving screen (never executed on a shared server or unauthenticated input).
     - Invoked solely with `XLSX.read(bytes, { type: 'array', raw: false })` and `XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: false })` returning plain string arrays, then validated through integer UGX normalisers and Zod schemas before any ledger write.
     - Re-evaluate migrating to a maintained Apache/MIT spreadsheet reader (e.g. `read-excel-file` or SheetJS CDN tarball if needed) if untrusted third-party workbook ingestion is ever added in Phase 3+.

## Consequences

- Both T0 Excel and T0 digital PDF extraction work fully offline in PWA and desktop builds with zero third-party network requests (`pnpm check:dist` verified).
- Exact versions are pinned without caret ranges in `packages/ingest/package.json` and `apps/web/package.json`.
