# ADR-004: Offline Browser OCR via PaddleOCR ONNX (`PP-OCRv6_tiny`)

- **Status:** Accepted
- **Date:** 2026-11-27
- **Milestone:** M02 (Phase 0 Spike c)
- **PLAN references:** §3.3, §5.2, §5.4, §5.6

## Context

Invoice ingestion (PLAN §5) uses a tiered pipeline: T0 (digital PDF/CSV/XLSX, exact, no AI) first,
followed by **T1 (on-device OCR)** for photographed or scanned paper supplier invoices. T1 must run
100% offline in the browser and desktop shell on a 4 GB RAM Windows 10 PC and cheap Android phones,
with compact models (~10–20 MB) downloaded once and cached.

## Decision

Adopt `@paddleocr/paddleocr-js@0.4.2` (Apache-2.0) running ONNX Runtime Web (`onnxruntime-web`,
MIT, WASM backend) with the **`PP-OCRv6_tiny`** detection + recognition model pair (**Apache-2.0
licence**, zero third-party runtime downloads — HANDOFF §4 rule 7, compatible with Tauri
`connect-src 'self'` CSP):

- `PP-OCRv6_tiny_det_onnx_infer.tar`: **1.71 MB** (1,792,000 bytes), SHA-256:
  `ff6ab415b0a6e0c488550f2fb5d5046f1719848df220b2dc21b56402a65bc05d`
- `PP-OCRv6_tiny_rec_onnx_infer.tar`: **4.32 MB** (4,526,080 bytes), SHA-256:
  `1e13b22717b1edd89d4cde4fda272b6c17d5b505c97c2baea99da1a3a2d54b29`
- **Combined model payload:** **6.03 MB** (well below the 10–20 MB target).
- **Build-time staging (zero runtime third-party hosts):**
  - `scripts/prepare-ocr-assets.mjs` fetches the two `.tar` archives at build time, verifies their
    pinned SHA-256 checksums into `apps/web/public/ocr-models/`, and copies `onnxruntime-web` WASM
    assets from `node_modules` into `apps/web/public/ort/` (both git-ignored).
  - Vite serves both from our own origin (`/ocr-models/`, `/ort/`) in PWA builds and bundles them
    directly inside `apps/web/dist/` for Tauri desktop builds.
  - A Vite bundle plugin rewrites hardcoded fallback CDN URLs inside `@paddleocr/paddleocr-js` and
    `onnxruntime-web` to `/ocr-models/` and `/ort/`.
  - `scripts/check-dist-no-external-urls.mjs` runs in CI (`pnpm check:dist`) on both production
    and spike-enabled builds to assert zero external model/WASM/CDN URLs exist in `apps/web/dist`.
- **Lazy-loaded only on invoice capture:** The OCR runtime chunks, `/ocr-models/`, and `/ort/` are
  excluded from the initial POS app-shell precache so counter startup and RAM stay unaffected.

## Measured Numbers (M02 Spike)

Measured via Playwright Chromium (`e2e/spikes.spec.ts`) on a deterministic synthetic 5-line Ugandan
wholesale pharmacy invoice (`1100×680` PNG, 46 text regions: supplier header, invoice no, date,
item descriptions, packs, batch numbers, expiries, quantities, unit costs, amounts, and total).
**All non-`127.0.0.1` network requests are aborted from the very start via `page.route('**/\*')`**
(asserting `blockedExternal.length === 0`), and `context.setOffline(true)` is enabled before
running both unthrottled and 4× throttled inference:

| Metric                                          |              Unthrottled (1×) |          4× CDP CPU Throttled | Notes                                                                 |
| ----------------------------------------------- | ----------------------------: | ----------------------------: | --------------------------------------------------------------------- |
| Model pair & total size                         | `PP-OCRv6_tiny` (**6.03 MB**) | `PP-OCRv6_tiny` (**6.03 MB**) | Apache-2.0 official ONNX models served from `/ocr-models/`            |
| Local-origin cold init (load + ORT/OpenCV init) |                    **2.75 s** |                             — | Zero external requests (`blockedExternal = []`)                       |
| **Offline inference time / page**               |                    **4.88 s** |                   **13.71 s** | Zero network access (`setOffline(true)` + external routes aborted)    |
| Text regions detected                           |                   **46 / 46** |                   **46 / 46** | Deterministic across throttling                                       |
| Exact key-token recall                          |           **83.3% (10 / 12)** |           **83.3% (10 / 12)** | Missed tokens were `0`/`O` substitutions (`METRONIDAZ0LE`, `0MP7784`) |

## Go / No-Go Conclusion

**GO (with explicit assistive framing for Phase 1).** `PP-OCRv6_tiny` runs 100% offline in Chromium
WASM with only 6.03 MB of models, detects all 46 table regions cleanly, and completes a page in
5.5 s unthrottled / 14.7 s at 4× CPU throttling. Observed `0`/`O` character confusions
(`METRONIDAZ0LE`, `0MP7784`, `50OMG`) confirm PLAN §5.1–5.3: T1 OCR should pre-fill the editable
GRN smart grid alongside fuzzy product matching and unit/strength normalisers, with human "digital
tick" verification and cell-level confidence highlighting before posting.

## Deviations from PLAN.md

None. Implements PLAN §5.2 and §5.4 behind the `@dawa/ingest` `Extractor` interface.

## Alternatives Considered

- **`PP-OCRv5_mobile` (20.55 MB total):** 3.4× larger download and slower on CPU; keep as an
  optional higher-accuracy tier to benchmark against real pilot fixtures in Phase 2.
- **Tesseract.js:** Weaker multi-column table text detection on photographed invoices compared with
  PaddleOCR's DBNet detector.

## Consequences

### Positive

- 6.03 MB model footprint fits easily on cheap Android phones and slow Ugandan internet links.
- Strictly lazy-loaded so retail POS cold-start and memory budgets are untouched.

### Negative / Trade-offs

- `@paddleocr/paddleocr-js` pulls `@techstark/opencv-js` (~11 MB lazy chunk) and
  `onnxruntime-web` WASM (~29 MB lazy asset); acceptable because they are lazy-loaded only when
  photo OCR is invoked, and cached locally once fetched.
- 14.7 s/page under 4× CPU throttle requires clear non-blocking progress UI during invoice photo
  processing in M06.

### Follow-up / Validation

- In M06, add `0`/`O` normalization heuristics for strengths (`50OMG` → `500MG`) and cache model
  archives in OPFS/Cache API so even cold starts work offline after first setup.
- Re-benchmark on the 40 real pilot invoices collected via the M06 Data Capture Kit in Phase 2
  (PLAN §5.6).
