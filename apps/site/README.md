# @dawa/site: the DawaTill marketing website

Static, mobile-first, no framework: Vite multi-page + Tailwind (base styles) + plain CSS and a
few small TypeScript files. Pages: `/`, `/activate/`, `/download/`, `/privacy/`, `404.html`.

- **All owner details** (contact, WhatsApp, company name, download and video URLs) are in
  `site.config.mjs` (or the matching `SITE_*` build variables). Empty values hide the matching
  button and show a friendly fallback.
- **Form backend:** `functions/api/activation-request.ts` (Cloudflare Pages Function) stores requests
  in D1 (`migrations/0001_activation_requests.sql`, binding `DB`) and e-mails the owner through the
  optional `NOTIFIER` service binding (`notifier/worker.js`). Validation is shared with the page in
  `src/shared/activation-form.ts`.
- **Build:** `pnpm site:build` (output `apps/site/dist`, then `scripts/check-dist.mjs`: 200 KB first-load
  budget, no inline scripts/styles, only allowed hosts). `_headers`, `robots.txt` and `sitemap.xml` are
  generated from the config.
- **Test:** `pnpm --filter @dawa/site test` (validation, handler with a mocked D1, templates, headers).
- **Screenshots:** `pnpm --filter @dawa/site screenshots` against a TEST build of the web app; see the script header.
- **Deploying:** docs/hosting/CLOUDFLARE.md, "Marketing site and app.dawatill.app".
