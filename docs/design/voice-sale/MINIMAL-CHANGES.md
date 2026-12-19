# Voice sale at the counter

Based on `claude/voice-sale-hardening-review` at `09d64a3e`. Voice sale stays off by default. No shop settings or name groups changed.

## What went wrong

The splitter rejected “of” between a unit and a name. Both counts, units and names went into one local stock query. A single screened name triggered a warning about its entire group.

## What changed

“Three tablets of Panadol Two tablets of cetirizine” now produces two rows with the example stock.

- **Panadol, 3 tablets** shows “Panadol isn't in your stock” with a search box and no substitutes.
- **Cetirizine, 2 tablets** preselects Codimex-ct 10 mg tablets. A lone screened name shows no warning.

The dispenser packs each order by hand. At Edwin’s direction the panel preselects the highest-ranked compatible product. Similar names or close scores (at least 88% of the top score) show an amber Check match row with a short advisory. Alternatives come first in the dropdown. The normal Add confirmation accepts the displayed product without an extra tap. A conflicting strength stays visible and blocks Add.

| Before | After |
| --- | --- |
| Token chips, flags and calculations on every card | Ready, Check match or Needs a choice. One reason appears first. Why? reveals details. |
| Repeated candidates and competing actions | A large tap-or-hold button and editable text. After review, Add N to cart sits beside Cancel. |

Counts can precede or follow names. Missing counts stay blank until entered or confirmed. Manual search offers an optional sounds-like lookup. Changing medicines cannot carry over directions. Strength, form, prescription and patient-word checks still apply. A pending pack now refreshes locally and hiding the page cancels capture.

## Verification

- Node 22.24.0. Frozen pnpm install, typecheck, lint and format check passed.
- Core passed 1,012 tests with 8 skipped. Web passed 1,255 with 1 skipped. All four serial performance gates passed. Five lines against 20,000 products took 5.31 ms median over seven runs (30 ms budget).
- A local matrix of 11,328 three-item orders passed. Isolated Chrome checks at 1024 × 660, 390 × 844 and 320 × 660 used the Sell index, synthetic stock and simulated speech. Tap, hold, discard, preselection, dropdown switching, strength conflicts and confirmation passed.

## Still open for Edwin

Validate microphones, pack installation and recognition on the intended Windows hardware using approved scripts. The [rollout checks](ROLLOUT.md) and policy sign-off remain open.
