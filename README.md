# Pharmacy POS & Management System

An offline-first POS and inventory system for Ugandan community pharmacies and drug shops.

- **Plan:** [docs/PLAN.md](docs/PLAN.md). Read it before writing code.
- **Implementation brief:** [docs/HANDOFF.md](docs/HANDOFF.md)
- **Pilot site:** [docs/pilot/titanium-family-medicare.md](docs/pilot/titanium-family-medicare.md)
- **Hosting the web app on Cloudflare Pages** (production, staging and per-PR previews, built by
  Cloudflare, no GitHub Actions minutes): [docs/hosting/CLOUDFLARE.md](docs/hosting/CLOUDFLARE.md).
  Staging and previews are **TEST BUILDS** (built-in test licence, `TEST — NOT FOR SALE` stamps,
  "Load sample data"); production accepts only real licences. Design:
  [ADR-016](docs/adr/016-cloudflare-hosting-and-test-licence.md).

## Build settings for Cloudflare Pages

| Setting                    | Value                                                                       |
| -------------------------- | --------------------------------------------------------------------------- |
| Build command              | `pnpm install --frozen-lockfile && pnpm cf:build`                           |
| Output directory           | `apps/web/dist`                                                             |
| Variables (all)            | `NODE_VERSION=22`, `PNPM_VERSION=12.21.0`                                   |
| Variable (production only) | `LICENCE_PUBLIC_KEYS` = the vendor **public** key(s)                        |
| Optional                   | `DAWA_OCR_RELEASE_TOKEN` (read-only GitHub token for the OCR model release) |

`pnpm cf:build` builds only `@dawa/web` and its packages, then checks the output. The environment
(production, staging, preview) comes from the branch, so there is nothing else to set.
`pnpm test:testbuild` runs the browser test of a test build locally.
