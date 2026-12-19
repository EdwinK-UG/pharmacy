# ADR-038: Experimental Voice Sale (Version 1 — On-Device Only, Deterministic)

- **Status:** Proposed (Experimental, default OFF)
- **Date:** 2026-12-18
- **Related:** [PLAN.md](../PLAN.md) §9.2, §9.8, §16 rule 9; [ADR-001](001-tauri-csp-and-pwa-scaffold.md); [ADR-022](022-cloud-reading-and-batch-merge.md); [ADR-024](024-patients-consent-and-prescription-reading.md); [ADR-032](032-default-sale-unit.md); [Voice Sale Plan](../design/voice-sale/PLAN.md)
- **Note on numbering:** ADR-037 is reserved for the dispensing rule packs (`packages/core/src/dispensing/`).

---

## 1. Context

Dispensers at retail counters frequently receive multi-item requests verbally or from a written list (e.g. *"Panadol 30 tablets, cetirizine one strip and hydrochlorothiazide two strips"*). Typing and searching each medicine one by one adds friction during peak queues, yet:

1. **No AI may make clinical or dispensing decisions at the counter** (PLAN §9.2, §16 rule 9). Every rule must be deterministic, inspectable, and repeatable.
2. **Privacy & DPPA 2019 (ADR-024):** Counter audio can inadvertently capture patient names or health conditions (special personal data). Sending counter audio to a third-party browser speech service without explicit licensing, consent, and governance is unacceptable.
3. **Offline-first & zero-cost when off:** Pharmacies operate offline on modest Windows 10 PCs (4 GB RAM) and Android browsers. When disabled (the default), the feature must add no extra queries, renders, network hosts, or CSP relaxations, and minimal bytes to the main bundle.

---

## 2. Decisions

### 2.1 Strictly On-Device Speech Only (`processLocally = true`)
- Use a verified [desktop Whisper model](../design/voice-sale/WHISPER.md) first, then local English browser recognition, then typing. The browser must report available with `processLocally: true` and its recognition instance must support and retain that setting. No online fallback or in-app language pack installation.
- **Push-to-talk only:** Never listens in the background. Automatically stops after 30 seconds, or immediately on panel close, sign-out, or screen lock.
- A failed transcription discards the clip. Use the next available local engine on a new press.

### 2.2 Pure, Deterministic Understanding & Mandatory Confirmation
- Parsing (`@dawa/core/voice-sale`, imported lazily outside the main till chunk) is pure TypeScript with zero randomness, zero ML models, and zero network calls. The same text always produces identical parsed lines and word-by-word token annotations.
- Matching reuses Sell's existing `PharmacySearchIndex`, filtered to active products with sellable stock today and an NDA registration number for medicines.
- **Safety gating on the Confirm screen:**
  - Close matches (`secondScore / topScore >= 0.88`) and sound-alike pairs (`sound-alike.ts`, [brand screening](../design/voice-sale/BRANDS.md)) never auto-pick; the dispenser must choose.
  - Fractions (`half`, `1.5`, `1/2`), durations without a regimen (`for a week`), unavailable units, non-splittable units, missing quantities (defaulting to 1 strip per ADR-032), and patient context words (`child`, `pregnant`, `breastfeeding`, `elderly`, ages) turn the row amber and disable `"Add N items to cart"` until resolved or removed.
  - Patient context words **never** calculate or alter a quantity in Version 1.
  - Prescription-only items (`ClassA`, `ClassB`, `Controlled`) and child/pregnancy context words (`TEST ONLY`, for Edwin's review) require pharmacist/owner approval (`duty.sign_in`) unless a pharmacist is already signed in.
  - `"Add to cart"` only adds lines to the normal Sell cart (attaching `dosageShorthand` when a regimen was spoken). It never opens tender, completes payment, or prints.

### 2.3 Privacy: Zero Stored Audio or Transcripts
- Audio is never recorded, persisted, logged, or uploaded.
- The spoken/typed text exists only in React component memory and is cleared immediately on panel close, after `"Add to cart"`, on sign-out / user switch, and on screen lock.
- First use on a device displays a one-time reminder not to speak patient names or illnesses.

### 2.4 Ledger Op (`voice_sale.recorded`) & Sync Compatibility Caveat
- Setting key: `voiceSale.enabled` (boolean, default `false`, requires `settings.manage`).
- New append-only op `voice_sale.recorded` (requires `sale.create`, no projection table, excluded from Sell catalogue reloads in `remote-change.ts`), dispatched best-effort after `sale.completed` off the checkout path.
- Command-bus guards enforce: `voiceSale.enabled === true`, sale exists and has status `'completed'`, actor equals `sale.cashier_id`, and at most one `voice_sale.recorded` op per sale.
- Payload holds only `{ saleId, at, input: 'typed' | 'on_device_speech', lines: [{ productId, heardQtyBase, finalQtyBase, finalUnitLevel, productChanged, qtyChanged, matchRank, flags, approverUserId }] }` (max 40 lines; `flags` restricted to a fixed enum; extra fields rejected before local or synced writes, patient context flags omitted). No audio, transcript, words, patient data, or prices ever enter the ledger.
- **Sync compatibility caveat:** A till running an older app version that does not know `voice_sale.recorded` or the `voiceSale.enabled` setting key will stop syncing when it encounters either op. **Every till in a pharmacy must be updated to this version (or newer) before the first Voice sale setting change.** This warning is shown directly on the Voice sale owner settings screen.

### 2.5 CSP, External Hosts & Tauri WebView2 Microphone Permissions
- **CSP & external hosts:** No changes to `apps/web/public/_headers`, `apps/desktop/src-tauri/tauri.conf.json`, or `scripts/check-dist-no-external-urls.mjs`. Zero external URLs or network hosts are introduced.
- Desktop capture uses the microphone only on a user gesture. Model installation reuses the packaged HTTPS update host. The desktop validates an active owner signature for install and removal. The native voice plugin exposes only its dedicated commands. No per-till host list is read.

### 2.6 Regulatory Question on Dose Software (PLAN §9.8) — Deferred to Version 2
- Version 1 performs **no clinical reasoning and no dose calculation from patient characteristics** (age, weight, pregnancy, condition). The only arithmetic is multiplying explicit dispenser-spoken regimens (`AxBxC` via the existing `parseDosageShorthand` label helper) and unit conversions (`strips × strip size`).
- Any clinical regimen or dose suggestion based on patient parameters (Version 2, reading strictly pharmacist-approved rules from `packages/core/src/dispensing/`) raises software-as-a-medical-device / clinical decision support regulatory questions under PLAN §9.8. Those questions remain explicitly deferred to Version 2 and require product-owner and regulatory sign-off before any clinical rule is wired into Voice sale.

---

## 3. Consequences

- **Zero impact when off:** Only the `voiceSale.enabled` setting key, the `voice_sale.recorded` schema/guard, the generalized experiment flag helper, and the tiny in-memory draft pointer live in the main bundle. The parser, sound-alike table, speech wrapper, Confirm panel, and Owner settings screen are lazy-loaded.
- **Fast on 20,000 products:** Parsing and matching a 5-line order against a 20,000-product synthetic catalogue runs well under the 30 ms budget (gated in `pnpm test:perf`).
- **Clean path to Version 2:** `ParsedVoiceLine` includes a typed `suggestedByRule` slot (always `null` in Version 1) so Version 2 can attach approved UCG rule citations without rewriting the Confirm screen or parser contract.
