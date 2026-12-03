# Pack reader evaluation (`pnpm pack:eval`)

Measures the on-device "Read batch & expiry from a photo" reader (PaddleOCR models + `apps/web/src/packscan`)
on photos of packs. **Aggregate output only**: no file name, batch, or product name is ever printed or
written. Any request to a host other than the local server is blocked and counted (must be 0).

```
pnpm pack:eval --truth <dir> --images-root <dir> [--shop-catalogue <json>] [--json-out <file>] [--limit N] [--rebuild]
```

- `--truth`: a folder of `*.json` (one object per product, or arrays; subfolders are read). Format per product:
  `{product, images:[{file, side:"front"|"batch_expiry"|"barcode"|...}], batch, expiry:"YYYY-MM", expiry_raw, mfg_raw, has_2d_code, print_method, legibility}`.
  `file` is relative to `--images-root`. PNG, JPEG, WebP, BMP (HEIC is not readable by the browser: convert first).
- Batch and expiry are read from `batch_expiry` photos (else every photo except `front` / `barcode`); the best-confidence
  suggestion across them is scored. The product is suggested from the `front` photos.
- `--shop-catalogue`: optional JSON `[{brand, generic?, strength?}]` standing in for the shop's catalogue; the NDA
  register (real, bundled) is always searched too. Without it the product score is NDA-only.
- First run builds `apps/web/dist-eval` (a few seconds; git-ignored). `--rebuild` after code changes.
  Set `DAWA_CHROMIUM_PATH` to use a specific Chromium.

Reported: batch exact-match rate (and a lenient one ignoring `-`, `/`, spaces), how often something was suggested and
how often a suggestion was wrong, expiry month-match rate, **MFG date taken as the expiry (must be 0)**, product top-1 /
top-3 (the suggested brand names the truth product and strengths agree), time per photo (mean, median, p95, max), and
breakdowns by `print_method` and `legibility` for groups of 3 or more only.

## Synthetic packs

`pnpm pack:synth --out <dir> [--count 40] [--seed 1]` renders made-up packs (solid print, inkjet dot-matrix, dot-matrix
on a slanted/curved label, grey dots on glossy varnish) with truth in the same format, for trying the tool and for
regression. Synthetic scores flatter real ones: the extraction rules were tuned against them.

## Known limits (the clerk's check is the safety net)

- If the photo shows an `EXP` label whose own date was not read, and the only legible date is the
  manufacture date with its `MFG` label also unread, the reader cannot tell: it offers that date as the
  expiry (labelled, from the `EXP` row). About 1 pack in 100 in the synthetic sets. Real packs may differ.
- Dates are read day first (Uganda) unless the pack shows a date that can only be month first
  (06/30/2027, JUN 30 2027); then every ambiguous date on that pack is read month first. A pack that
  writes month first with no such date is read day first.
- The extraction rules were tuned against the synthetic packs. Always judge it on the real photos.
- Time: a normal photo is one OCR pass (about 1.6 s median on a laptop for a 12 MP photo, longer on a
  4 GB PC). More passes run only when nothing was found: the photo turned 90 and 270 degrees when the
  text looks sideways or nothing was read, then a contrast-stretched pass. A photo with no text at all
  stops after three passes (plain, turned twice).
