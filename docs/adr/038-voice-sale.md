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
3. **Offline use.** The normal disabled path avoids microphone access and voice-specific catalogue reads. Bundle size, offline caching and shared settings, cart and audit code still have a cost.

---

## 2. Decisions

### 2.1 Strictly On-Device Speech Only (`processLocally = true`)
- Use a verified [desktop Whisper model](../design/voice-sale/WHISPER.md) first, then local English browser recognition, then typing. The browser must report available with `processLocally: true` and its recognition instance must support and retain that setting. No online fallback. When the browser reports its local English pack as downloadable, a person may press Download English speech pack: the click asks the browser to download its own pack (`SpeechRecognition.install` with `processLocally: true`). No audio or order text is sent, and typing stays available.
- **Push-to-talk only:** Never listens in the background. Automatically stops after 30 seconds, or immediately on panel close, sign-out, or screen lock.
- A failed transcription discards the clip. Use the next available local engine on a new press.

### 2.2 Pure, Deterministic Understanding & Mandatory Confirmation
- Parsing (`@dawa/core/voice-sale`, imported lazily outside the main till chunk) is pure TypeScript with zero randomness, zero ML models, and zero network calls. The same text always produces identical parsed lines and word-by-word token annotations.
- Matching reuses Sell's existing `PharmacySearchIndex`, filtered to active products with sellable stock today. Since 19 Dec 2026 an NDA registration number is not required (Edwin): stock brought in with Move-in has none, and Sell already sells it.
- Names match exactly first (brand, brand without its own form and strength, or generic, with words split or joined either way), then as a longer brand of the heard name ("Panadol" -> "Panadol Advance"), then by sound ("banado" -> Panadol, "coatem" -> Coartem). A stocked product with the heard name is found even outside the search's best hits. A line with no product says why: not in stock, out of stock or switched off.
- **Safety gating on the Confirm screen:**
  - The highest-ranked eligible match is preselected. Close scores (`secondScore / topScore >= 0.88`) or [sound-alike names](../design/voice-sale/BRANDS.md) show an amber advisory with alternatives first in the dropdown. A pick made by sound, or from earlier choices, is always amber and shows what was heard. Brands with the same generic, strength and form never warn about each other (Edwin, 19 Dec 2026). The dispenser can confirm the order without an extra tap. A strength or form conflict still blocks Add and the heard strength remains visible.
  - Spoken directions carry over to the heard name, a brand of it or a close-sounding spelling with the same strength and form, never to another member of a listed sound-alike group.
  - The same product on several rows must fit the sellable stock together.
  - Fractions (`half`, `1.5`, `1/2`), durations without a regimen (`for a week`), unavailable units, non-splittable units, missing quantities (defaulting to 1 strip per ADR-032), and patient context words (`child`, `pregnant`, `breastfeeding`, `elderly`, ages) turn the row amber and disable `Add N to cart` until resolved or removed.
  - Patient context words **never** calculate or alter a quantity in Version 1.
  - Use the shop's configured duty scope for restricted items. Keep child, pregnancy and breastfeeding context checks provisional. A qualified role in this implementation means an owner or pharmacist with `duty.sign_in`. This only establishes an application permission. See [open policy decisions](../design/voice-sale/ROLLOUT.md).
  - `"Add to cart"` only adds lines to the normal Sell cart (attaching `dosageShorthand` when a regimen was spoken). It never opens tender, completes payment, or prints.

### 2.3 Privacy: Zero Stored Audio or Transcripts
- Microphone capture and transcription use temporary local buffers. The app does not save, log or upload the audio.
- The spoken/typed text exists only in React component memory and is cleared immediately on panel close, after `"Add to cart"`, on sign-out / user switch, and on screen lock.
- First use on a device displays a one-time reminder not to speak patient names or illnesses.
- **Exception, learning (Edwin, 19 Dec 2026).** When lines are added to the cart, the till keeps, in this browser's local storage only: the heard medicine-name words (normalised, at most four words) with the product chosen for them, and the unit confirmed for a bare count ("two Panadol" as tablets or strips), each per person and for everyone on the till. Product ids, unit levels and counts only. No audio, whole transcript, quantity or patient word, and lines that mention a patient are skipped. It is not synced. The owner can clear it on the Voice sale owner screen. This replaces the earlier rule that no word from an order is ever retained. Adapting the speech model itself to a person's accent is out of scope.

- **Exception, cloud speech (Edwin, 19 Dec 2026; staging test only).** When the owner turns on "Cloud speech (Cloudflare) on this computer" (off by default), each recording, after the dispenser stops recording, goes with the stock-name hint to this app's own server (`/cloud-speech`), which asks Cloudflare Workers AI (`@cf/openai/whisper-large-v3-turbo`, English) for the text. The till holds no Cloudflare key: each request carries the licence and a device signature over that recording and hint, good once. The server keeps neither the audio nor the text and logs neither; it counts only audio seconds per pharmacy and overall per day, capped at 200 minutes per pharmacy by default (`SPEECH_DAILY_MINUTES`). A first-use notice on each computer says that recordings go to Cloudflare and must not name patients. Offline, over the cap or on failure, the same recording is heard on the computer (on-device Whisper), else the panel falls back to the browser's local speech, then typing, with one line saying so. The voice audit records `cloud_speech` as the input, which older tills reject, so update every till first. Not on the live branch, the live reader or `dev/phase-1`.

### 2.4 Ledger Op (`voice_sale.recorded`) & Sync Compatibility Caveat
- Setting key: `voiceSale.enabled` (boolean, default `false`, requires `settings.manage`).
- New append-only op `voice_sale.recorded` (requires `sale.create`, no projection table, excluded from Sell catalogue reloads in `remote-change.ts`), dispatched best-effort after `sale.completed` off the checkout path.
- Command-bus guards enforce: `voiceSale.enabled === true`, sale exists and has status `'completed'`, actor equals `sale.cashier_id`, and at most one `voice_sale.recorded` op per sale.
- Current audit format 2 has a version, structured IDs, time, input mode and up to 40 lines. New writes reject extra fields and context flags. Each reported product and unit must be covered by sold base units and any reported approver must be active and eligible. Unversioned history has a separate compatibility reader. See [preflight and privacy](../design/voice-sale/ROLLOUT.md).
- **Sync compatibility caveat:** A till running an older app version that does not know `voice_sale.recorded` or the `voiceSale.enabled` setting key will stop syncing when it encounters either op. **Every till in a pharmacy must be updated to this version (or newer) before the first Voice sale setting change.** This warning is shown directly on the Voice sale owner settings screen.

### 2.5 CSP, External Hosts & Tauri WebView2 Microphone Permissions
- **CSP & external hosts:** No changes to `apps/web/public/_headers`, `apps/desktop/src-tauri/tauri.conf.json`, or `scripts/check-dist-no-external-urls.mjs`. The browser contacts no new hosts. In the owner-only browser experiment, a same-origin Pages function fetches seven pinned public files from Hugging Face on explicit download. Only fixed model paths are forwarded. See [the browser test](../design/voice-sale/WHISPER.md#browser-test).
- Desktop capture uses the microphone only on a user gesture. Model installation reuses the packaged HTTPS update host. The desktop validates an active owner signature for install and removal. The native voice plugin exposes only its dedicated commands. No per-till host list is read.

### 2.6 Regulatory Question on Dose Software (PLAN §9.8) — Deferred to Version 2
- Version 1 performs **no clinical reasoning and no dose calculation from patient characteristics** (age, weight, pregnancy, condition). The only arithmetic is multiplying explicit dispenser-spoken regimens (`AxBxC` via the existing `parseDosageShorthand` label helper) and unit conversions (`strips × strip size`).
- Any clinical regimen or dose suggestion based on patient parameters (Version 2, reading strictly pharmacist-approved rules from `packages/core/src/dispensing/`) raises software-as-a-medical-device / clinical decision support regulatory questions under PLAN §9.8. Those questions remain explicitly deferred to Version 2 and require product-owner and regulatory sign-off before any clinical rule is wired into Voice sale.

---

## 3. Consequences

- **Disabled cost.** The parser and speech components run lazily. The service worker can precache the chunks for offline use. Shared cart checks, settings, audit code and native bindings still ship. Existing voice items keep checkout protections if the switch changes.
- **Fast on 20,000 products:** Parsing and matching a 5-line order against a 20,000-product synthetic catalogue runs well under the 30 ms budget (gated in `pnpm test:perf`).
- **Clean path to Version 2:** `ParsedVoiceLine` includes a typed `suggestedByRule` slot (always `null` in Version 1) so Version 2 can attach approved UCG rule citations without rewriting the Confirm screen or parser contract.
