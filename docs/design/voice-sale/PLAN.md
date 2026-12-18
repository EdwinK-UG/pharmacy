# Voice Sale (Experimental) — Design Plan (Version 1)

**Status:** Experimental (Version 1 — owner opt-in, default OFF)
**Related ADR:** [ADR-038](../../adr/038-voice-sale.md)
**Scope:** Fast multi-item entry at the retail Sell counter using on-device speech or typed shorthand, with deterministic parsing and mandatory confirmation before anything enters the cart.

---

## 1. What Version 1 Does

At a busy counter, a dispenser often hears or reads a short list of medicines at once — for example:

> "Panadol 30 tablets, cetirizine one strip and hydrochlorothiazide two strips"

Version 1 adds an optional **Voice sale** flow beside the normal Sell screen:

1. **Off by default, zero cost when off.** Controlled by owner setting `voiceSale.enabled` (boolean, default `false`, editable only by `settings.manage`). An owner can preview the settings screen on a device by opening `?experiments=voice-sale` (remembered in `localStorage["dawa.experiments"]`, supporting multiple comma-separated experiments alongside `guided-sale`; `?experiments=` clears all).
2. **Input: push to talk (on-device only) or type.**
   - A plain text box is always present and always works (typing, or the device's own keyboard voice typing such as Windows voice typing or an Android keyboard microphone).
   - A push-to-talk microphone button (and hold-to-talk key `F6`) appears **only** when the browser reports that strictly on-device speech recognition (`SpeechRecognition.available({ langs: ['en-US'], processLocally: true })`) is `'available'` or `'downloadable'`.
   - Online browser speech recognition is **never** used as a fallback. When on-device recognition is unavailable (including most Windows WebView2 builds today), the microphone button is hidden and the panel says:
     > "Voice on this computer is not available yet. Type, or use your keyboard's voice typing."
   - Push to talk only: never listens in the background. Automatically stops listening after 30 seconds, or immediately on panel close, sign-out, or lock.
3. **Pure, deterministic understanding (`@dawa/core/voice-sale`).**
   - Splits multi-item orders on commas, `and` (keeping common fixed-combination names like *artemether and lumefantrine* together unless preceded by a quantity/unit), `plus`, `also`, `then`, and new lines.
   - Extracts:
     - **Product phrase** and **strength hints** (`500`, `500 mg`, `250 milligrams`, `20/120`), keeping strengths for search ranking and never mistaking them for quantities.
     - **Quantities**: digits or English number words (`a`/`an` = 1, `one` through compound hundreds). Fractions (`half`, `one and a half`, `1.5`, `1/2`) are refused and flagged so the dispenser enters a whole unit.
     - **Unit words**: `tablet(s)`, `tab(s)`, `capsule(s)`, `cap(s)`, `strip(s)`, `pack(s)`, `box(es)`, `bottle(s)`, `tube(s)`, `sachet(s)` (never "blister"), kept in one file (`words.ts`) so Luganda/Swahili words can be added later.
     - **Spoken or shorthand regimens**: `"one tablet three times a day for seven days"` → `1x3x7` → `parseDosageShorthand` → 21 base units + label text; `"two twice daily for five days"` → `2x2x5` → 20; `"1x3x5"` → 15.
     - **Durations without a regimen** (`"for a week"`, `"for five days"`, `"enough for a month"`): leave quantity empty and show *"How many a day? Say or type the regimen, for example 1x3x7"*.
     - **Patient context words** (`child`, `baby`, `infant`, `kid`, `son`, `daughter`, ages in years/months, `pregnant`, `breastfeeding`, `elderly`, `old`): always flagged for the dispenser, **never** used to calculate or alter a quantity.
   - Zero AI/LLM calls, zero network calls, zero guessing: the same text always produces the exact same output, with word-by-word parser annotations shown on screen.
4. **Stock matching (reusing Sell's `PharmacySearchIndex`).**
   - Searches active products with sellable stock today, and an NDA registration number for medicines.
   - Shows the top match plus up to two alternatives (plus an inline search box to pick another product).
   - Never auto-picks when the top two scores are close (`second / top >= 0.88`) or when a sound-alike medicine is detected (`sound-alike.ts`, starter list marked `TEST ONLY — NOT FOR CLINICAL USE`).
   - Uses spoken unit if available and sellable; uses the product's default sale unit (ADR-032, strip by default) when no unit is spoken; flags unavailable or non-splittable units; fills the till default (1 strip) in amber when no quantity was heard at all.
5. **Mandatory Confirm screen.**
   - Shows every parsed line: what was heard + word-by-word badges, picked product (brand, generic, strength, dosage form, regulatory class), editable quantity and unit, working calculation (e.g. `1 x 3 x 7 = 21 tablets = 2 strips + 1 tablet`), and flags.
   - `"Add N items to cart"` stays disabled while any line is amber (unpicked product, sound-alike, close match, unconfirmed default qty, duration without regimen, fraction, unit problem, or unticked patient context).
   - **Approvals before adding to cart:**
     - Prescription-only lines (`ClassA`, `ClassB`, `Controlled`): asks for a pharmacist's approval (`duty.sign_in`, roles `owner` / `pharmacist`); skipped if a pharmacist is already signed in.
     - Patient context words (`pregnant`, `breastfeeding`, `child`, `baby`, `infant` — marked `TEST ONLY` for Edwin's confirmation): whole-order pharmacist approval with the prompt *"Pharmacist check needed: the patient may be a child or pregnant."*
   - Adds confirmed lines into the normal Sell cart via `addProductToCart` (attaching the regimen's `dosageShorthand` where spoken). Never opens tender, never pays or completes a sale, and never prints on its own.
6. **Best-effort audit record (`voice_sale.recorded`).**
   - Written once after `sale.completed` off the checkout path; failures never affect the sale.
   - Holds only structured IDs, integer quantities, match rank, fixed-enum flags, and optional approver user ID. **No audio, no transcript, no spoken words, no patient data, no prices.**

---

## 2. Screens

### A. Owner Settings (`More > Voice sale (experimental)`)
- Protected behind `OwnerConfirm` (`settings.manage`).
- Visible when `voiceSale.enabled` is true OR `?experiments=voice-sale` has been enabled on the device.
- Contains:
  - Toggle checkbox: *"Switch Voice sale on for this pharmacy"*.
  - Sync compatibility notice: update every till before switching on.
  - Plain-language privacy explanation (on-device speech stays on the computer; no audio stored or uploaded; transcript cleared on close/add/sign-out/lock).
  - Live on-device speech status card, with a one-tap download button when the browser reports `'downloadable'`.

### B. Sell Screen Entry + Voice Sale Panel
- A **"Voice sale"** button appears in the Sell header **only** when `voiceSale.enabled === true` and the signed-in user has `sale.create`.
- First use on a device displays a dismissible one-time notice: *"Say medicine names and quantities only — not the patient's name or illness. Speech stays on this computer."*
- Modal panel with:
  1. **Input area:** text box (always visible), optional push-to-talk button (`Hold to talk (F6)`) or unavailable fallback notice, and **"Check order"** button.
  2. **Confirm area:** one card per parsed line (amber background while unresolved, white once ready), candidate picker buttons, editable quantity & unit dropdown, working breakdown, flags, Remove button, and **"Add N items to cart"** button.

---

## 3. Version 2 Roadmap (Not Built Yet)

Once the pharmacist-approved dispensing rule library (`packages/core/src/dispensing/`) is merged and Edwin has approved individual Uganda Clinical Guidelines rules:
- Version 2 will ask age, weight, pregnancy, and breastfeeding on the Confirm screen **only** when an approved rule requires them.
- It will call `regimensFor` / `quantityFor` strictly on approved rules (drafts and stale approvals stay invisible), display the rule's working and UCG citation in the reserved `suggestedByRule` slot, and still require dispenser confirmation and pharmacist approval.
- Regulatory classification of dose-calculation software (PLAN §9.8) will be resolved before Version 2 enables any rule-computed quantities.

---

## 4. Open Questions for Edwin (Product Owner / Pharmacist)

1. **Local counter words (`packages/core/src/voice-sale/words.ts`):**
   We added three starter counter words marked `TEST ONLY`: `card(s)` → strip, `tin(s)` → pack, `piece(s)` → tablet. Which local counter words should we keep, change, or remove?
2. **Luganda and Swahili number/unit words (`words.ts`):**
   Version 1 uses English words and digits only, with all number and unit tables in one file (`packages/core/src/voice-sale/words.ts`). Please provide the approved Luganda and Swahili number/unit word list when ready for a follow-up PR.
3. **Child / pregnancy pharmacist approval rule (`VoiceSalePanel.tsx`, marked `TEST ONLY`):**
   Currently, hearing `pregnant`, `breastfeeding`, `child`, `baby`, or `infant` anywhere in the order triggers a whole-order pharmacist approval prompt (*"Pharmacist check needed: the patient may be a child or pregnant."*), even for OTC items like Paracetamol or ORS. Should this remain a pharmacist PIN prompt, become a dispenser confirmation tick only for OTC items, or apply only to specific classes?
4. **Hold-to-talk keyboard shortcut (`VOICE_HOLD_TO_TALK_KEY`):**
   `F2` (customer), `F4` (park), `F8` (tender), `F9` (exact cash), and `F10` (mobile money) are already used on the Sell screen. Version 1 uses **`F6`** for hold-to-talk. Does `F6` feel comfortable on your till keyboards, or would you prefer another key (e.g. `F7` or `Alt+V`)?
5. **Sound-alike starter list (`packages/core/src/voice-sale/sound-alike.ts`, marked `TEST ONLY — NOT FOR CLINICAL USE`):**
   Version 1 includes 7 starter pairs (`hydralazine/hydroxyzine`, `cetirizine/sertraline`, `chlorpromazine/chlorpropamide`, `clonidine/clonazepam`, `prednisone/prednisolone`, `carbamazepine/oxcarbazepine`, `amlodipine/amiloride`). Which additional Uganda pharmacy look-alike / sound-alike pairs should be added?
