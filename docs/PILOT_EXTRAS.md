# Pilot extras: features pulled forward from Phase 2

The product owner wants these features available at the pilot so they can try them. None of
them depend on the real supplier invoices. Recorded 2026-11-28. Status: **planned, not
started**.

## Features and dependencies

| Feature | Depends on | Notes for the pilot |
|---|---|---|
| **Stock taking**: daily cycle counts, several phones counting at once, blind counts (PLAN §7) | Products and batches (M04) | Multi-phone counting needs the LAN hub, so build that first |
| **Multi-till / LAN hub** (PLAN §3.4 `lan-hub`) | Core ledger (M03) | The main PC acts as hub for phones and a second till, with no internet |
| **Prescription Book, Classified Drugs Book, controlled-drug register** (PLAN §4.4, §4.6) | POS (M05) | Off by default, per standing decisions. Switch them on to try them |
| **Assisted dispensing** (PLAN §9) | POS (M05), plus **product-owner documents and sign-off** | Build the engine first with a clearly marked *TEST ONLY* sample pack. Real rules come only from reviewed guideline packs |
| **Adverse-reaction reporting and recalls** (pharmacovigilance) | Sales with batches (M05) | The export needs the NDA reporting format |
| **Forecasting and reorder suggestions** (PLAN §8.3) | Sales history | Poor on day one unless past sales are imported (Excel, an old system, stock cards) |
| **SMS alerts** | An SMS provider account | Interface exists (M08). Needs a provider choice and sender-name registration |

Estimated **5–7 extra milestones**.

## Hosting the real web app on Cloudflare (after Fix PRs A and B are merged)

This is the real app, not a separate demo. It runs on the product owner's **existing
Cloudflare account** as a separate **Cloudflare Pages** project connected to the private
GitHub repo:

- **Preview deployments:** every pull request automatically gets its own preview URL, so
  the owner can try any change before it is merged.
- **Staging:** the default branch auto-deploys to a staging URL. It is built with a
  **test** licence key and has an optional "Load sample data" button. Prints are stamped
  "TEST: NOT FOR SALE", so the owner can test selling without issuing real licences.
- **Production:** built with the **real** vendor public key. This is what subscription
  customers will open later. Their data stays in their browser or desktop. Cloud sync
  and backup (Cloudflare Workers + Durable Objects, PLAN §3.4) is Phase 3.
- **Access control:** optionally protect staging and previews with Cloudflare Access (free
  tier), invited emails only.
- **Owner does:** the Cloudflare dashboard clicks (Workers & Pages → Create → Pages →
  Connect to Git, build command, environment variables), using exact steps from a short
  doc. Agents never receive Cloudflare credentials.

## Printing follow-ups (product owner, 2026-11-28)

- **Larger dispensing label.** 50×30 mm is too small for a full dispensing label. Add a
  **75×50 mm** label layout (also 70×40 mm if cheap) and make 60×40 mm the minimum
  recommended size. UK-style dispensing labels are about 70×35 mm. Include room for
  pictograms later.
- **Full dosing instructions on the 75×50 mm label.** Show:
  - the dose and form ("Take 1 tablet")
  - frequency **plus a morning / midday / evening / night time grid** with ticked boxes, for
    low-literacy patients
  - duration ("for 5 days"), plus "complete the course" where relevant
  - food timing ("after meals")
  - maximum dose in 24 hours, where relevant
  - route and special instructions (shake well, dissolve, do not crush)
  - an optional second-language line (Luganda first) and pictograms later

  The shorthand gets food and time-of-day codes, e.g. `1x3x5 pc` = after meals. The exact
  codes are to be agreed with the product owner. When assisted dispensing is on, the
  accepted guideline dose fills these fields. Translations and pictogram meanings must be
  reviewed by the product owner, and no clinical text is invented.
- **Direct TSPL output for label printers** (e.g. Xprinter XP-365B). Today labels print via
  the Windows driver (HTML fallback). Raw ESC/POS suits receipts only.

## Documents needed from the product owner

Put them in `docs/references/`.

1. Uganda Clinical Guidelines (the edition in use)
2. Prescribing and dispensing guidelines to follow
3. Documents describing the desired checkout and dispensing process
4. The first ~30 priority drugs (or the planner proposes a list from the EMHSLU)
5. A drug-interaction reference the product owner trusts and may use commercially
6. The NDA adverse-reaction reporting form or format
7. Optional: the Prescription Book and Classified Drugs Book formats Titanium uses
8. Past sales and stock records from Titanium, for forecasting
9. SMS provider choice (email works without one)

## Open decisions

- **Option A:** one bigger pilot build before the first visit.
- **Option B** (recommended): visit 1 with Phase 1 (sell, receive, collect the 40 invoices and
  60 pack photos), then visit 2 a few weeks later with these extras. Forecasting then has
  real sales data.

## Who builds them

Superseded: the original note proposed the Antigravity agent. From M07 the project uses
`docs/CLAUDE_WORKFLOW.md`: Sonnet 5.5 (high) implements and Opus 5.5 (high) reviews.

## Parallel-start candidates (safe before M14 finishes)

These are self-contained packages with little overlap with M13/M14, so they can be built in
parallel:
- `@dawa/forecast`: pure TypeScript engine (method selection, stock-out correction,
  expiry-capped reorder quantities) with tests on the demo dataset
- `@dawa/cds`: assisted-dispensing engine, guideline-pack schema, the TEST-ONLY sample pack
  and its test-suite runner (no UI integration yet)

Everything else (stock taking, LAN hub, compliance books, pharmacovigilance, POS
integration) waits until M14 is merged, to avoid conflicting edits in the POS, ledger and
sync code.
