# ADR-016: Cloudflare hosting, three environments, and the test licence

- **Status:** Accepted
- **Date:** 2026-12-01
- **Milestone:** H1 (Cloudflare hosting)
- **References:** `docs/PILOT_EXTRAS.md` ("Hosting the real web app on Cloudflare"), ADR-001 (PWA),
  ADR-002 (OPFS SAH-pool, single tab), ADR-004 (offline OCR), ADR-010 (licensing),
  `docs/REVIEW_GUIDE.md` §2; owner steps in [`docs/hosting/CLOUDFLARE.md`](../hosting/CLOUDFLARE.md)

## Context

The owner wants to try the real app in a browser without installing anything, to demo it, and to
try every pull request before it merges, using the Cloudflare account they already have. Selling in
a demo must not need a real licence, and nothing made in a demo may ever be mistaken for a real
sale. The app must keep working exactly as before for real customers.

## Decision

### 1. Three environments, chosen by the build

`scripts/build-env.mjs` (used by `apps/web/vite.config.ts` and `scripts/cloudflare-pages-build.mjs`):

| Environment    | When                                                                                                                            | Licence trust                                                                    | Test mode |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------- |
| **production** | the default branch `claude/nice-rubin-dz8yqk`, **and every build outside Cloudflare** (`pnpm build`, CI, the desktop installer) | only the real vendor key(s) in `LICENCE_PUBLIC_KEYS` (or `VITE_LICENCE_PUBKEYS`) | off       |
| **staging**    | branch `dev/phase-1`                                                                                                            | only the built-in test key                                                       | on        |
| **preview**    | any other branch or PR                                                                                                          | only the built-in test key                                                       | on        |

`DAWA_ENV` can set it explicitly, but on Cloudflare a contradiction **fails the build**: the
production branch can only build as production, and no other branch can build as production. The
build **fails closed** in the one case a branch name alone cannot see, a renamed production branch
with `DAWA_PRODUCTION_BRANCH` forgotten (found in review of PR #20): `LICENCE_PUBLIC_KEYS` exists
only in the Pages project's **Production** variables, so a Cloudflare build that resolves to
staging or preview and still sees `LICENCE_PUBLIC_KEYS` (or `VITE_LICENCE_PUBKEYS`) **refuses to
build**, and Pages keeps the last good site. The owner guide also sets `DAWA_ENV=production` in the
Production variables only, so production never depends on the branch-name match alone: if the two
disagree the build fails; a Cloudflare production build without it warns. The build also refuses a
production key list that contains the test key. A production build with no key warns (it cannot
sell) but builds. The separate staging project (guide step 9), whose Pages "production branch" is `dev/phase-1`, must
hold none of those variables: in the staging branch case the errors say "delete them" and never
suggest `DAWA_PRODUCTION_BRANCH`, and naming the staging branch as the production branch is
refused (found in the second review). Tests: `scripts/build-env.test.mjs`.

### 2. The test licence is enforced out in the core, by build flag

- `@dawa/licensing` `verifyLicence(raw, keys, { allowTestLicence })`: **default `false`**. Without the
  flag it (a) never trusts the test public key, even if it is in the key list, and (b) rejects any
  licence that _claims_ to be a test licence (`kid` = the test key id, `licenceId` =
  `lic_TESTBUILD0001`, or the feature `test-build`), with the reason `test_licence_not_allowed`.
- `@dawa/core` `LicencePolicy.allowTestLicence` is passed to every verification (`readLicence`,
  `guardLicenceInstall`, the cache key). The web app sets it from `__DAWA_TEST_MODE__`, which is
  `false` in production. A production policy therefore refuses to _install_ the test licence and
  also blocks selling if a test licence is already in the ledger (a test backup restored into
  production): the status is `invalid`, no identity is shown, export still works.
- The vendor CLI, the activation helpers and the Rust shell never pass the flag, so they refuse
  the test key too. The desktop installer's compiled key list never contains it.

Tests: `packages/licensing/src/test-licence.test.ts` (accepted only with the flag; refused by
default; refused with the test key trusted; refused with only the real key; a re-labelled test
signature fails against a real `kid`; a marker alone is refused; real licences are unaffected in
both modes), `packages/core/src/licence-test-mode.test.ts` (the bus refuses to install it and
blocks sales under a production policy; sells under a test policy), `scripts/build-env.test.mjs`.

### 3. How the test licence works, and why it is safe although its private key is not secret

A test build signs its own licence for its own device on first start, with the built-in test key
(`test-issuer.ts`), and installs it through the normal `licence.installed` op. Selling then works
at once: no code, no activation, no vendor step. The licence is a perpetual licence for
**"DawaTill Test Pharmacy"** whose premises licence number is `TEST — NOT FOR SALE`.

**The test private key is not secret.** It is the SHA-256 of a sentence written in the source
(`TEST_SIGNING_SEED_PHRASE`), so no key material is in the repository and anyone can derive it.
That is deliberate, and safe, because the key is **worthless outside test builds**:

1. _Production refuses it by default._ Trust is opt-in per build; the flag is false unless the
   build is staging or preview. Knowing the key lets someone sign a licence that only a test build
   accepts, and a test build can only ever show test data with a banner and stamps.
2. _It cannot reach a real licence._ A licence verifies only against the public key whose id equals
   its `kid`. Production trusts only the vendor key, so a licence signed with the test key and
   labelled with the vendor's `kid` fails `bad_signature`; one labelled with the test `kid` or any
   test marker is refused as `test_licence_not_allowed`. Nothing signed with the test key
   verifies against the real key.
3. _The code is not in a production bundle._ The issuer is imported only behind
   `__DAWA_TEST_MODE__` (a build-time constant), so the seed phrase and the loader are tree-shaken
   out. `pnpm check:dist` (CI, every web build) and `pnpm cf:build` (`--deploy --expect <env>`)
   **fail a production build whose output contains** the seed phrase, the sample-data loader or
   the test banner, judged by the output's own `dawa-build.json` (`testMode: false`). The scan
   runs against what would be uploaded or bundled into the installer, not what a developer hoped.
4. _Defence in depth for build mistakes:_ the default of the flag is off in every API; the build
   resolver throws on contradictions and fails closed (section 1); `dawa-build.json` records the environment the output really
   is; and the deployed site can be checked with `scripts/verify-deployed-headers.mjs --expect`.
5. _What an attacker gains:_ free use of a clearly marked demo whose data stays in their own
   browser. They cannot sign a real licence, and a test build's output (receipts, labels, exports,
   reports, backups) all say `TEST — NOT FOR SALE`, so it is useless as a product.

Rotating the test key means changing the phrase and `TEST_PUBLIC_KEY_HEX` / `TEST_KEY_ID`; a unit
test checks they agree. Old test ledgers then show the licence as `invalid`, and the test build
installs a fresh one by itself.

### 4. What a test build looks like

- A persistent red **TEST BUILD** banner on every screen, including first run (with the
  environment, branch and commit), and the installed app is named "DawaTill TEST".
- `TEST — NOT FOR SALE` on every receipt (top and bottom), tear-off slip, dispensing label (every
  page of a label, ESC/POS, TSPL and HTML), the wholesale invoice and delivery note, every Excel
  and PDF report (first row / top and footer, and in the file properties), the data export (file
  name `TEST-…` and metadata) and backups (metadata, and `TEST-` / `-TEST` in the file name, Drive snapshots included; the mark
  sits after the time stamp in Drive names so retention still sorts by time). The stamp is a `stamp` field
  on the print documents and a `testStamp` field on the export metadata; both are empty in
  production, and the production output is byte-identical (golden files unchanged).
- A **Load sample data** card (staging and preview only): the existing deterministic demo
  generator, run on this browser's own ledger on its own device chain (`dev-sample-data`):
  default **500 products and 60 days of sales**, or the **2,000 products / 2 years** set. History
  ends today and stock expires in the following months. It loads once per browser. **The products
  are real** (P1b): picked from the bundled NDA dictionary by seed (essential medicines first, a few
  herbal products and built-in non-drug items), with the register's own brand, generic, strength,
  form, pack units, manufacturer and NDA number. Costs, prices (a markup on cost, the same price per
  base unit at every pack level), quantities, batches (`DEMO-nnnnn-A`) and sales are made up;
  barcodes are in-store (prefix 29), never a GTIN that could belong to a real product. The
  synthetic generator (brands such as "KampaParacetamol 3") remains for the scale and performance
  seeds only (`__DAWA_TEST_SEED_20K__`, `reports-bench`, `scripts/generate-demo-db.mjs`).
- The first-run steps that remain are the licence agreement and creating the owner (both one
  screen), so the real first-run path is still what is tried.

### 5. Cloudflare Pages build and serving

- **Cloudflare's own Git integration builds it** (`pnpm cf:build`, build output `apps/web/dist`); no
  GitHub Actions minutes. The script builds only `@dawa/web` and its dependencies, then checks the
  output (files Pages reads, 25 MiB / 20,000-file limits, expected environment, no test code in
  production).
- **OCR models** come from the repo release `ocr-models-v1` through the API when
  `DAWA_OCR_RELEASE_TOKEN` (optional, read-only, one repository) is set, otherwise from the pinned
  PaddleOCR CDN. Every source is retried with a timeout, and nothing is used unless its SHA-256
  matches the pin (unchanged ADR-004 rule).
- **A Pages-only change to the OCR runtime.** Pages refuses files over 25 MiB, and the default
  `onnxruntime-web` bundle ships a 29.5 MB WebGPU WASM. The app uses only the CPU `wasm`
  backend, so a Pages build uses the package's own CPU-only build (`onnxruntime-web/wasm`,
  14.8 MB WASM) and ships only that runtime. The OCR browser test (`Spike (c)`) passes unchanged
  on such a build (46 items, the same recognised text). Desktop and CI builds are unchanged.
- **`_headers`**: `index.html`, `sw.js`, the manifest and `dawa-build.json` are `no-cache` (never
  long-cached); hashed `/assets/*` and `workbox-*` are immutable for a year; the fixed-name
  `/ocr-models`, `/ort`, `/zxing` files one day; `nosniff`, `X-Frame-Options: DENY`, a strict
  referrer policy and `noindex` everywhere. Pages **joins** repeated headers, so exactly one rule
  sets `Cache-Control` per path (`scripts/cloudflare-files.test.mjs`). `Content-Type` is not set
  (below). No COOP/COEP (ADR-002).
- **No catch-all redirect.** The app is one page with no client routes. A top-level `404.html`
  turns Pages' automatic single-page fallback off, so a missing model or WASM file is a real 404.
  With a catch-all, it would answer `index.html` with status 200, and the service worker's
  CacheFirst rule for `/ocr-models/` and `/ort/` could cache HTML for a year.
- **PWA rules are untouched:** the single-tab OPFS lock (`@dawa/db` tab lock) and "service-worker
  updates apply only when idle" (`apps/web/src/pwa.ts`) are not modified; `sw.js` is never
  long-cached, so a new version is found on the next load, and applied only when the till is idle.

## Not verified locally (to check when the owner connects the repo)

These depend on Cloudflare behaviour that cannot be reproduced here. They are listed in the PR and
checked by `scripts/verify-deployed-headers.mjs <url> --expect <env>` after the first deploy:

1. `_headers` rules take effect as written (one `Cache-Control` per path).
2. `.wasm` is served as `application/wasm` and `.mjs` as JavaScript with no duplicated
   `Content-Type` (the docs do not say `_headers` may override it, so it is deliberately not set).
3. A missing path returns 404 (the top-level `404.html` behaviour in the Pages docs).
4. The build image runs `corepack`/`PNPM_VERSION` pnpm 12 and Node 22 with the documented variables.
5. The branch-to-environment mapping on a real PR build (`CF_PAGES_BRANCH`).

## Consequences

- One change in shared code (`verifyLicence` takes an options object with a safe default) and one
  optional field each on `PrintIdentity` and `ExportMetadata`; production output is unchanged.
- `turbo.json` now declares the build's environment variables (strict mode would otherwise hide
  them from the web build).
- Follow-ups, not done here: a Content-Security-Policy header for the web host (needs a run
  against Drive sign-in and OCR workers on a real deployment); refuse to _restore_ a test-stamped
  backup into a production install (today the restored ledger just cannot sell); run
  `pnpm test:testbuild` (the test-build browser test) in CI if the owner wants it gated.

## Amendment 2026-12-02 (S2): the DEMO build

A fourth `DAWA_ENV`, `demo`, serves the public demo at `demo.dawatill.app` (its own Pages project).
It reuses the test-licence path (`__DAWA_TEST_MODE__` is true, only the built-in test key is trusted,
production-side rejection of the test key is unchanged) and adds `__DAWA_DEMO__`. Differences from a
TEST build: a calmer "DEMO" strip, the stamp `DEMO, NOT A REAL RECEIPT`, the licence name
"Demo Pharmacy, Kampala", sample data loaded automatically after first sign-in (through the existing
`loadSampleData` entry point), and a "Reset demo" that erases the browser's data at the next start.
Guards mirror the production/staging ones: explicit `DAWA_ENV=demo` only; refuse any real licence key
or `DAWA_PRODUCTION_BRANCH`; a run-time host guard (demo never on dawatill.app / app.dawatill.app, others
never on demo.dawatill.app); and `check:dist` forbids the demo markers in a production build.
Runbook: docs/hosting/CLOUDFLARE.md, "Demo site".
