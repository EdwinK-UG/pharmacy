# Brand packs

A brand pack is **look and wording only**: app name, colours, logo, footer text, contact details
and the launch screen. It carries **no identity fields**. The pharmacy's legal name, trading name,
premises licence number, address, TIN and licensed profile come only from the Ed25519-signed
licence file (PLAN §14.2, §14.3), so a pack cannot be used to put another pharmacy's identity on
receipts. `parseBrandPack` rejects a pack that contains a `tenant` block.

- `logo` is `null` (a text wordmark is shown), a `/local/path`, or a `data:image/...` URI.
- Colours are `#rrggbb`. Every shade the UI uses is derived from `colors.primary` and applied as
  CSS custom properties (`--brand-primary-50` … `--brand-primary-900`) at start-up, so a pack
  restyles the whole app without a rebuild.
- `appName` and `shortName` are "locked": their hash goes into the licence (`brandPackHash`).
  Colours, logo and footer text can be changed by the client without a new licence.

The pilot's pack (`pilot.json`) is neutral: its real app name and update channel come from
GitHub Actions secrets at build time (docs/pilot/BRAND_OVERRIDE.md), so this public repository
names no client.

Build a branded Windows installer from a pack with the **Branded installer** workflow
(`.github/workflows/branded-installer.yml`), or locally with `DAWA_BRAND=<name>`.
