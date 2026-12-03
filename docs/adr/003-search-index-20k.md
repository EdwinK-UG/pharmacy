# ADR-003: In-Memory Pharmacy Search Index in Web Worker (20,000 Products)

- **Status:** Accepted
- **Date:** 2026-11-27
- **Milestone:** M02 (Phase 0 Spike b)
- **PLAN references:** §3.3, §4.1, §4.2

## Context

PLAN §4.1 sets strict counter-speed acceptance criteria on a 4 GB RAM Windows 10 PC with 20,000
products:

- Keystroke to search results rendered: **< 50 ms (p95)**
- Scan to line added: **< 100 ms**
- Must support brand, generic/INN, pharmacy synonyms (`pcm` → paracetamol, `flagyl` → metronidazole,
  `coartem` → artemether/lumefantrine), strength (`amox 500`), dosage form (`syr`, `susp`, `inj`),
  exact barcode lookup, typo tolerance, and ranking by text score → branch sales frequency →
  in-stock status.

## Decision

Implement a zero-dependency, pharmacy-specific `PharmacySearchIndex` in `@dawa/search` running
inside a dedicated Web Worker (`apps/web/src/spikes/search.worker.ts`, promoted to production in
M05):

- **O(1) barcode map** (`Map<string, number>`) for instant HID/DataMatrix lookups.
- **Compact `Int32Array` posting lists** per normalized token (splitting combined strengths like
  `500mg` → `500`, `mg` and ratios like `250mg/5ml` → `250`, `250mg`, `5ml`).
- **Sorted vocabulary array** with binary-search prefix matching (capped to top prefix matches).
- **Trigram + bounded Levenshtein fallback** (`maxDist` 1–2) triggered only when exact/prefix hits
  are sparse, keeping common-case queries sub-5 ms.
- **Editable pharmacy synonym table** + multi-token coverage bonus + log-scaled branch sales
  frequency + in-stock boost.

## Measured Numbers (M02 Spike)

Measured via Playwright Chromium (`e2e/spikes.spec.ts`) on 20,000 deterministic synthetic Ugandan
pharmacy products inside a Web Worker across **120 full round-trip queries** (main thread → worker
→ main thread, 3 rounds × 40 diverse queries covering exact barcodes, synonyms, strengths, dosage
forms, prefixes, and typos):

| Metric                             |                    Unthrottled (1×) |                4× CDP CPU Throttled |         Target (§4.1) |
| ---------------------------------- | ----------------------------------: | ----------------------------------: | --------------------: |
| Dataset size                       | 20,000 products (614 unique tokens) | 20,000 products (614 unique tokens) |       20,000 products |
| Cold index build in worker         |                        **105.3 ms** |                        **159.1 ms** | < 3,000 ms cold start |
| Query latency — p50                |                          **1.5 ms** |                          **2.8 ms** |                     — |
| Query latency — **p95**            |                          **4.8 ms** |                          **6.9 ms** |           **< 50 ms** |
| Query latency — p99                |                          **9.0 ms** |                          **9.6 ms** |                     — |
| Query latency — max                |                         **10.0 ms** |                         **11.6 ms** |                     — |
| Query match rate & anchor accuracy |        100% (120/120), anchor exact |        100% (120/120), anchor exact |                  100% |

## Go / No-Go Conclusion

**GO.** Even under 4× Chromium CDP CPU throttling, the custom Web Worker search index builds over
20,000 products in 159 ms and answers full round-trip queries at **6.9 ms p95** (over 7× faster
than the 50 ms budget) with zero external dependencies and minimal GC pressure.

## Deviations from PLAN.md

None. PLAN §3.3 explicitly permits "MiniSearch or custom trigram + prefix index" in a worker.

## Alternatives Considered

- **MiniSearch:** Solid library, but a purpose-built `Int32Array` posting + sorted-prefix +
  pharmacy-strength tokenizer gives tighter memory control, exact pharmacy synonym/strength
  splitting, and zero external dependency risk.
- **SQLite FTS5:** Extra worker IPC + SQL serialization overhead per keystroke and weaker typo
  tolerance than trigram + bounded edit distance.

## Consequences

### Positive

- Leaves ~43 ms of headroom inside the 50 ms p95 budget for React rendering on low-end hardware.
- Zero runtime dependencies in `@dawa/search`; tiny worker bundle (7.5 kB).

### Negative / Trade-offs

- Incremental single-product updates (when catalogue items or stock change from ops) must be wired
  cleanly in M05 so the worker never needs a full rebuild on every sale.

### Follow-up / Validation

- Re-benchmark on the actual 20k-product + 2-year-sales DB with UI rendering included in M05/M14,
  and verify on the pilot PC per `docs/pilot/RUNBOOK.md`.
