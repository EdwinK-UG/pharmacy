# ADR-040: Cloud reading Max (read, check, then match to the pharmacy's products)

- Status: Proposed
- Date: 2026-12-18
- Builds on: [ADR-039](039-cloud-reading-gemini-deepseek.md)

## Context

The owner asked whether a second pass that checks the first cloud read, and a third that picks the
most likely of the pharmacy's own products for each line, would make invoice reading more accurate,
and what it would cost in tokens.

## Decision

- **Cloud reading Max** is a separate option, off unless the Worker's `MAX_READING` is `on` and the
  computer ticks it in **Settings → Reading** (off by default on every computer). Invoices only.
  The option shows only where the reader server offers it: the app asks `GET /health`
  (`maxReading`) and every invoice read says `meta.maxAvailable`. If a computer asks for Max where
  it is off, the Worker refuses with `max_off` before counting anything, and the app reads the
  invoice again at once with normal cloud reading (never falls back to the reader on the computer
  for this) and hides the option.
- Step 1, read: the same read as normal cloud reading.
- Step 2, check: the same reader by default (`MAX_REVIEWER = "same"`), or the other reader
  (`"other"`, or the app's pick when `PROVIDER_CHOICE` is on), gets the photo and the first read and
  returns the corrected page with a reason for each change. Every changed value is marked amber and
  the line shows the reason ("quantity 5 → 50 (photo says 50)"). The invoice details are checked
  the same way: a supplier, invoice number, date or total the check changed or called unclear is
  shown amber on the receiving screen with what changed and why, so a total "corrected" to the sum
  of the lines never looks as if it simply matched. If the check fails on a page, that page keeps
  the first read and a note says so.
- Step 3, match: after the till's own product search, lines it could not settle (unmatched, or a
  weak name match) go to `POST /v1/match/invoice` with at most 5 of the pharmacy's products per
  line, shortlisted on the till (its product search, then a spelling fallback for misspelt names).
  Only product names, strengths, forms and pack sizes are sent: never prices, stock levels, costs or
  patient details. The reader must pick one of the products offered or say none fits; any other
  answer counts as none. It never makes up a product. Text only, no photo.
- Nothing is saved by the cloud: every line still waits for the user to check and tick it on the
  receiving screen, and the picked product is labelled "Matched by the cloud check".
- Limits: a Max read counts as **3 pages** per page against the daily allowance, ceiling and trial
  (the read, the check, and the match). The match is allowed only after a Max read in the same read
  session, once per page read, signed with the device proof bound to the lines sent.
- The log line has the tokens of each step (read, check, match), how many values the check changed,
  and how many lines were matched. Never product names, the photo or the answer.

## Consequences

- Max uses about 2 to 2.5 times the tokens of a normal read: the check sends the photo again plus
  the first read; the match is small and text only. It also takes longer (up to 100 s per read).
- Known limit: the check's changes are compared line by line in order, so if the check adds a line
  in the middle of a page, the lines after it may show as changed and need an extra look.
- The measured accuracy and cost on a real invoice are kept outside the repository (real supplier
  data). Production keeps `MAX_READING` off until the owner turns it on.
