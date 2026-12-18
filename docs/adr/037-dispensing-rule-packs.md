# ADR-037 — Dispensing rule packs

- **Status** Proposed
- **PLAN references** §9.2–9.5, §9.8–9.9, §16 rule 9

## Context

Guided sale has test-only condition prompts. The dispensing library needs a separate source of
reviewed medicine rules before a screen can suggest a dose. The Uganda Clinical Guidelines 2023
supplied by the owner are the source for this draft.

## Decision

Keep the pack as JSON beside a pure TypeScript engine in `@dawa/core/dispensing`. A pack records
its source filename, edition, publisher, page count, and SHA-256. Every known clinical value
has a section, printed page, 1-based PDF page index, and short excerpt. Missing or ambiguous
facts are recorded as unknown with a reason. The PDF stays outside Git while redistribution
terms are checked. Clinical values and expected results are for the pharmacist to verify.

Conditions link generic monographs to regimens. The four shared condition IDs are exactly
the existing guided-sale IDs. The engine uses the register's generic match key and the
existing guided-sale form groups. A caller uses the catalogue medicine class and the current
prescription rules for its prescription gate.

The review command validates each decided row against its original value and item's current
SHA-256. Approval requires all rows for that item in one sheet. It records the pharmacist's
name and the date in Africa/Kampala. A correction retains its citation and resets the item
for review. Each review batch with decisions increments the pack version.

The hash is computed over canonical JSON with approval metadata removed, including metadata
on nested regimens. Changing a clinical value or its citation invalidates the affected
approval. A regimen needs valid approvals for itself, its monograph, and its condition.
The loader takes a frozen snapshot and returns only approved content. A structurally damaged
pack yields an empty result with a reason. A stale approval is excluded as a draft.

The engine checks eligibility and limits before producing a quantity. A missing fact, a range
that needs a choice, an unresolved maximum or a non-uniform schedule can stop calculation.
Course stock quantities are whole units. The dose can use a half tablet or a half-millilitre
measure only with cited permission for that exact measure. Packaging can increase the
dispensed quantity to a saleable unit. It cannot change the dose printed on the label.

Guided sale and voice sale can later call `loadPack`, match the selected condition and generic,
supply confirmed patient and product data, and show citations and calculation steps. They
must apply the existing prescription gate and evaluate cart checks before offering a
suggestion. The duplicate-ingredient check operates on exact generic components. Its
warning is a catalogue check and has no UCG citation. The engine makes no calls outside the process.

## Follow-up decisions

- Confirm which dosing software requires NDA or NDHPA registration under the applicable
  rules before a clinical release.
- Confirm the owner-supplied guideline's redistribution terms and the official signature
  and key distribution procedure before publishing an approved pack. A content hash
  detects changes after review. Signing and distribution are separate release controls.
- Confirm precedence when a newer disease-specific national guideline differs from the
  UCG. Where the source does not resolve a population, schedule or limit, keep the unknown
  visible for the pharmacist.
