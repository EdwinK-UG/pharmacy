# NDA register snapshots

Public reference lists from the Uganda National Drug Authority register
(https://www.nda.or.ug/drug-register/). They contain no pharmacy, patient or customer data.

| File                                              | Register                                  | Rows  | Retrieved        |
| ------------------------------------------------- | ----------------------------------------- | ----- | ---------------- |
| nda-register-human-2024-02.xlsx                   | Human medicines (NDA download)            | 3,988 | Feb 2024 edition |
| nda-register-human-2026-11.xlsx                   | Human medicines (site updated 8 Nov 2026) | 2,454 | 2 Dec 2026       |
| nda-register-herbal-human-2026-11.csv             | Human herbal medicines                    | 68    | 2 Dec 2026       |
| nda-register-local-traditional-herbal-2026-11.csv | Local traditional herbal products         | 409   | 2 Dec 2026       |

The 2026 snapshots were extracted from the NDA website by the product owner's tooling.

Comparing the human registers: 1,824 registration numbers are in both, 630 are new in 2026 and
2,164 are only in 2024. The missing ones are spread evenly across all number ranges, which
suggests registrations that were not renewed rather than an incomplete extraction. Pharmacies
still hold such stock, so the dictionary keeps them, marked "not in the current register".

Known quirks:

- the herbal CSV has a UTF-8 BOM and a few mojibake sequences (e.g. "Â€™")
- pack sizes can span lines, with "I." / "II." prefixes or "\*" separators
- registration dates use M/D/YYYY or ISO strings (the 2024 file uses Excel serials)
- local traditional herbal numbers use another format (e.g. HDA094), and names and
  addresses can contain newlines
