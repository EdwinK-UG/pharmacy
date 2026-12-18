# Review the Uganda Clinical Guidelines 2023 pack

**TEST ONLY — NOT FOR CLINICAL USE**

The review sheet has one row for each cited value and each known gap in the draft. The printed
page is the number on the guideline page. The PDF page is the 1-based page you can jump to in
your PDF viewer. Use the original PDF with the SHA-256 recorded in the pack.

## Generate and check the sheet

```sh
pnpm rules:review-sheet
```

Open `review-sheet.csv` in a spreadsheet and save a working copy as UTF-8 CSV. Git ignores
the locally generated CSV. The repository includes the Markdown sheet for reading. Compare
every row for each item with the cited passage. The grouped
unknowns at the end of the Markdown sheet show where the draft still needs a decision.

- Enter `approve` on every row of an item you have reviewed and accept. An approved unknown
  remains a gap and can still block calculation.
- Enter `change` on the rows to correct. Use the same value shape as the draft. For structured
  quantities, paste the corrected JSON, including the amount and unit. The tool keeps the
  citation and leaves the item in draft for a second pass. A previously uncited unknown
  needs a citation in the draft before it can be given a clinical value.
- Enter `reject` to reject the item. Use the note column to record why.

Keep the item ID, field, original value and hash columns intact. A monograph, each of its
regimens, and the linked condition are reviewed separately. A change in a regimen can
also invalidate its monograph's approval.

## Apply the pharmacist's decisions

```sh
pnpm rules:apply-review path/to/your-reviewed.csv --by "Your pharmacist name"
```

The command checks the rows against the current pack, reports the decisions applied, and
records the review date in Africa/Kampala. Generate a new sheet after applying changes.
The initial pack and the two source-table cases are drafts. A case starts running when its
referenced regimen, monograph and condition all have valid approvals. The cases record
the source arithmetic and verify the engine holds back unsupported schedules.

## Scope of this draft

The first draft covers the five conditions in the brief drawn from the guided-sale work,
plus mild pain and illness-specific fever, diarrhoea and dehydration, nasal allergy,
intestinal worms, uncomplicated cystitis, and hypertension and type 2 diabetes refills.
Dyspepsia currently has alarm and referral guidance. The cited section gives no universal
regimen.

Priorities for the next clinical pass include the omitted malaria alternatives, the
concurrent typhoid antibiotic pathways, the older-child and adult ORS pathways, and the
wider antihypertensive and diabetes algorithms. Pregnancy, breastfeeding and elderly
rules appear only when the cited section addresses them. Where it gives counselling
without a dose, the pack records the counselling. Charts for longer courses, changing
schedules, formulations and unresolved maximums remain visible for review.
