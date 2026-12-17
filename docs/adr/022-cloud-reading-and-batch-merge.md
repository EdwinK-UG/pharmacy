# ADR-022: Cloud reading, its entitlement and privacy, and receiving into an existing batch

- **Status:** Accepted
- **Date:** 2026-12-04
- **Milestone:** CR1
- **PLAN references:** §1.3 (regulatory), §5 (invoice ingestion), §6 (pack photos), §11 (records,
  retention), §14 (licensing); ADR-004 (offline reader), ADR-005, ADR-010 (licensing), ADR-016
  (Cloudflare hosting and the test licence), ADR-021 (in-app updates)

## Context

A private benchmark on real Ugandan supplier invoices and pack photos (aggregate results only; the
data, the pharmacy and its suppliers are not in this repository) compared the offline PaddleOCR
reader (ADR-004) with Claude models:

| | Offline reader | Cloud model |
|---|---|---|
| Invoice lines found | about 51% | **about 99.9%** (Claude Sonnet 5.5, `claude-sonnet-5-5`) |
| Batch numbers read right | about 31% | about 88% |
| Quantity, price, amount | n/a | about 98% |
| Expiry dates | n/a | about 97% |
| Time per invoice | seconds, on the PC | about 5.5 s |
| Pack photo, batch / expiry | about 72% / 72% | **about 92% / 96%** (Claude Haiku 5.5, `claude-haiku-5-5`), about 0.6 s a photo |

The owner decided: pack photos use the latest Haiku (`claude-haiku-5-5`), invoices use Sonnet 5.5
(`claude-sonnet-5-5`), and **never an older model** (`claude-haiku-4-5` scored far worse). The offline
reader stays, unchanged, as the fallback.

A review of the receiving screen also found a gap: every goods received note (GRN) line was given a
brand new batch id, even when the product already had that batch, so the same batch received twice
showed as two batches.

## Decision

### 1. A cloud reader service: a Cloudflare Worker (`apps/cloud-reader`)

- `POST /v1/read/pack` (1 to 3 photos of one pack) and `POST /v1/read/invoice` (1 to 8 pages; each
  page is one model call, made on the server, at most four at a time). The body is
  `multipart/form-data`: the signed `licence` (JSON text), optional `session`, and one or more JPEG
  `image` files. The answer is JSON in the shape of the offline reader's draft
  (`@dawa/cloud-reading`): header (`supplier`, `invoiceNo`, `invoiceDate`, `total`) and lines
  (`description`, `packText`, `qty`, `freeQty`, `batchNo`, `expiryDate` as `YYYY-MM`, `unitCost`,
  `lineTotal`); for a pack `batch`, `expiry`, `mfg`. Every field carries `confidence` and `uncertain`
  (packs), or each line lists its `uncertain` cells and an `arithmetic` result (invoices). The
  `meta` block has the model, the latency, the image count, the prompt version and the allowance.
  Images and answers are never stored or logged: the log has the kind, status, image counts, the
  model and the time only (a test checks the exact set of log fields).
- **The model key is a Worker secret, `ANTHROPIC_API_KEY`**, set by the owner in the Cloudflare
  dashboard (steps in `docs/hosting/CLOUDFLARE.md`). It is never in git, never in `wrangler.toml`,
  never in an app, and never in a response. Tests fail if an app source or an app dependency mentions
  the key name, the SDK or the model host (`apps/web/src/reading/source-guards.test.ts`), and the
  Worker bundle check refuses a bundle that contains an `sk-ant-` string.
- **Update (December 2026): the model can also run on Amazon Bedrock.** `MODEL_PROVIDER` picks
  `anthropic` (default, `ANTHROPIC_API_KEY`) or `bedrock` (secret `AWS_BEARER_TOKEN_BEDROCK`, an
  Amazon Bedrock API key). Bedrock is called through its Anthropic Messages endpoint with the same
  SDK and the same request body; the model name gets the `global.anthropic.` inference-profile
  prefix. Staging uses Bedrock, production stays on Anthropic until the owner moves it. Steps:
  `docs/hosting/CLOUDFLARE.md` C3a.
- Official SDK `@anthropic-ai/sdk` (pinned, 1.14.0: the Messages API with a base64 JPEG image block
  and the text prompt), `output_config: { effort: 'low' }`, **no temperature**, `maxRetries: 0` (the
  app times out and falls back, so a hidden retry would only make it later). `stop_reason: "refusal"`,
  `max_tokens`, HTTP errors and timeouts are separate outcomes (the pack call sends
  `thinking: { type: "disabled" }` and a 2,000-token budget so reasoning cannot end it early); the provider's error text is never
  passed on. **CI and the tests never call the real API**: the provider is an interface and the
  SDK's own `fetch` is replaced in the one test that checks the request shape.
- Models come from Worker variables `PACK_MODEL` and `INVOICE_MODEL`, defaulting to
  `claude-haiku-5-5` and `claude-sonnet-5-5`.
- The prompts are in one versioned file, `src/prompts.ts` (`PROMPT_VERSION`). They are the tested
  wording; changing one needs a new version string and a new measurement. The app sends JPEGs
  resized to a 1600 px long edge (invoices) and 1280 px (packs) to save mobile data.
- **What staff must check is decided in `sanity.ts`, not trusted to the model.** A pack batch that
  looks like a GTIN or a date, an expiry far in the past or years ahead, a manufacturing date not
  before the expiry, or photos that disagree, are `uncertain`. Invoice lines are checked
  `qty x unit price = amount` (the pre-existing arithmetic rule; a mismatch makes all three cells
  uncertain), a batch that is a date, too short or too long, or equal to one of the row's own
  numbers is uncertain, an expiry that is not a real month or is implausible is uncertain, and the
  lines are added up against the invoice total (a note, since VAT or a discount can explain it).

### 2. Entitlement, privacy of the licence, and limits

- The app sends its signed licence. The Worker verifies it with `@dawa/licensing` against the vendor
  public key(s) in `LICENCE_PUBLIC_KEYS` (a public value), refuses a lapsed subscription, and
  **never trusts the public test key unless `ALLOW_TEST_LICENCE=true`, which only the staging Worker
  sets** (ADR-016: the test key is not secret, so a production Worker that trusted it would let
  anyone mint "paid" licences).
- **The test key can mint nothing** (review of PR #65): a licence verified by the test key is
  accepted only as the one fixed test licence id and is **never treated as paid**, whatever features
  it claims; it always takes the trial path under the global cap. A licence with any other id signed
  with the test key is refused, so a fresh id cannot reset any counter.
- **Old licence files cannot be replayed.** The Worker keeps a high-water mark of each licence id's
  `revision` in KV and refuses a lower one ("load the current licence file"). A licence that lost
  `cloud-reading`, or a till removed with `remove-device`, therefore stops working with its old file
  as soon as the newer revision has been seen once (or the vendor writes the mark by hand: runbook
  in `docs/pilot/LICENSING.md`). The mark does not expire and is only ever written higher than it
  was read. It is **not kept for test-key licences** (anyone can sign one with any revision, so a
  mark there would lock every tester out). KV is eventually consistent: two requests in the same
  moment can both pass, and a nonce or mark written in one location may take about a minute to be
  seen in another, so a replay inside that window is not guaranteed to be caught; the 2-minute
  proof window, the per-photo binding and the limits bound what it can cost.
- **A licence file is not a secret** (it is emailed and sits on every till), so it cannot authorise a
  paid online service by itself. Every request therefore carries a **device proof**
  (`createDeviceProof` / `verifyDeviceProof` in `@dawa/licensing`): an Ed25519 signature, made with
  the device key that never leaves the device, over the licence id, the purpose `cloud-read`, the
  device id, the time, **a random nonce and a SHA-256 of the kind and the exact photo bytes**. The
  Worker checks it against the device public key the vendor signed into `licence.devices` (so an
  unactivated computer or a copied licence file cannot read), accepts a clock error of at most **two
  minutes**, refuses a nonce it has seen, and refuses a proof made for other photos. A captured
  header is therefore useless: not with other photos, and not twice.
- **Paid tier:** `licence.features` includes **`cloud-reading`** ("DawaTill Plus"). The feature is
  added at issue time (`dawa-licence issue ... --cloud-reading`, or `--features a,b,c`). **It is not
  in `DEFAULT_FEATURES`, which is unchanged**: no existing or default licence gains it.
- **Free trial:** without the feature, a licence id gets an allowance per calendar month (UTC):
  `TRIAL_INVOICES_PER_MONTH` (default 20) and `TRIAL_PACKS_PER_MONTH` (default 100). **All pages of
  one invoice count once** (the app sends one `session` id per invoice; at most 12 pages a session).
  A read that fails at the model is handed back. Over the allowance the Worker answers
  **HTTP 402** with `allowance_exhausted` (or `not_entitled` when the allowance is 0) and the usage;
  the app turns it into the "Cloud reading is part of DawaTill Plus" prompt.
- Limits for every licence, paid or trial: `RATE_LIMIT_PER_MINUTE` (20) requests, and
  `DAILY_CEILING_PER_LICENCE` (600) **model calls (pages)**, and a `TRIAL_GLOBAL_DAILY_CAP` (300
  model calls, continuation pages included) on all free reads together; the invoice session limit
  is 12 pages. A free read is handed back only when the model never ran (error, timeout, refusal);
  an answer that could not be used was still paid for, so it stays counted,
  so a pile of trial licences cannot spend the model budget. Counters are in Workers KV (`USAGE`).
  **KV has no atomic increment**, so a burst of parallel requests can overshoot a limit by a few
  reads; the daily ceilings bound the cost, and the owner can add a Cloudflare rate-limiting rule in
  front (documented). With no KV bound the Worker refuses every read ("not set up") rather than
  serving an uncounted free trial.
- Staging and preview web builds call a **separate staging Worker** (`reader-staging.dawatill.app`,
  `ALLOW_TEST_LICENCE=true`, small allowances); production calls `reader.dawatill.app`. A test
  licence therefore never meets the production Worker.

### 3. The app: the "Reading" setting, prompts and fallback

- Setting `reading.mode` (`cloud` | `offline`, **default cloud for everyone**), an owner/admin
  ledger setting like every other (`settings.manage`, synced, rebuilt). One computer can override it
  for itself (`localStorage['dawa.reading.device']`, never in the ledger). User-facing names:
  **"Cloud reading — online, most accurate"** and **"Offline reading — on this computer"**. The
  control is in the Users screen's settings.
- Behaviour, all in one pure function (`readWithPolicy`, unit tested) wrapped by `useReadingFlow`:
  - Offline reading chosen: the offline reader, nothing is sent, nothing is asked.
  - Cloud chosen, **no internet**: "You're offline. Connect to the internet for cloud reading, or
    read on this computer now." with a button for the offline reader.
  - **First use** on a computer: a one-time notice that photos are sent to the DawaTill cloud reader
    (processed by Anthropic, not stored by us) with a link to switch this computer to offline.
  - **Not entitled or over the allowance** (402): "Cloud reading is part of DawaTill Plus", the
    contact details from the brand pack (never a hard-coded number; no payment flow yet), and
    "Read on this computer instead".
  - **Any other error or a timeout** (15 s for packs, 45 s for invoices, enforced in the client):
    the offline reader runs at once and the screen says so ("Cloud reading took too long, so this
    was read on this computer.").
- The same code runs in the PWA and in the Tauri shell (both use `fetch` over HTTPS with no
  cookies). **The desktop CSP's `connect-src` gains exactly `https://reader.dawatill.app`** (a test
  reads `tauri.conf.json`); the dist scan (`check:dist`) lists the reader hosts as allowed runtime
  hosts with the reason. The browser tests default to offline reading so they keep testing the
  offline reader.
- **Pack photos (scan-to-fill):** the GS1 DataMatrix is decoded first (exact, free, offline). When
  it carries both batch and expiry nothing is sent and nothing is asked. Otherwise the cloud reader
  gives suggestions; **nothing is ever filled in silently**: each value is a chip the clerk taps, an
  uncertain value is amber ("check this"), and a null is not offered. A partial code leads and the
  cloud fills the rest.
- **Invoices:** the cloud result becomes the same `DraftInvoice` the offline reader makes
  (`draftFromCloudInvoice`, tier `T3_CLOUD`), so the receiving grid, the product matcher
  (`matchInvoiceLine` with the catalogue, the learned supplier aliases and the NDA register
  suggestions), the arithmetic checks and the "digital tick" are unchanged. Uncertain cells and
  missing batch/expiry are amber until confirmed. A next page continues in the cloud (same session
  id) or, if the cloud fails then, is read on this computer and appended.

### 4. Receiving into a batch the product already has

- `decideBatchMerge` (core): same product, same batch number under `batchNoKey` (case, spaces and
  dashes ignored), same expiry, status `available` → the line reuses that batch id, so the receipt
  **adds to the batch's quantity** (the product's stock is still the sum over its batches). A
  different batch number creates a new batch as before. Automatic batch ids (`NB-...`) and empty
  numbers never merge.
- **A different expiry is never merged silently**: the line shows amber with three choices: *add to
  the existing batch* (the batch's expiry is kept and is what the line records), *correct this
  line's expiry* (focuses the field; nothing posts), or *receive as a different batch*. A batch that
  is quarantined, recalled, damaged or expired can only be left alone (a separate batch). Choices
  are tied to the line, number, expiry and product, so a changed line asks again. Posting waits for
  every answer.
- Two lines of one note for the same batch make one batch, under the **earlier line's expiry**: if
  the second line's expiry differs, the screen asks first (as for stock) and then says that the
  earlier expiry is used. The core guard also refuses a note whose lines share a batch id but differ
  in product, number or expiry.
- **The core refuses a wrong merge too** (`guardGrnBatchMerges`, in the command bus): an existing
  batch id must belong to the same product, carry the same number and expiry, be available and not
  be automatic. The browser logic and the guard agree, and a bug in the screen cannot post into the
  wrong batch.
- `normalizeBatchNo`, `batchNoKey` and `batchNosEqual` moved from `@dawa/ingest` to `@dawa/core`
  (same code; ingest re-exports them) because the guard needs them and core cannot import ingest.
- **Cost on a merge: the weighted average by base units** (`mergedCostPerBaseUnit`):
  `(old cost x units ever received into the batch + this receipt's cost x its units) / total`, rounded
  half up; a batch of unknown cost (0) takes the new cost. *Movement-level cost* was rejected: stock
  movements carry no cost, and a batch has one `cost_per_base_unit`, which sales and valuation use.
  The average is computed in the projection from the ledger (guarded by "this movement has not been
  applied yet"), so the live ledger and a rebuild give the same number (`grn.test.ts` rebuilds and
  compares batches, levels, movements and lines). Known limit: the rounding is applied at each merge,
  so the same receipts applied in a different order (late-arriving synced ops) could differ by under
  1 UGX a unit. **The price actually paid is never lost: each GRN line keeps its own unit cost and
  total**, and the supplier price report and price history now read receipts from the GRN lines
  (one row per receipt, at the price paid), not from the batch's averaged cost.

### 5. Records for the inspector (PLAN §1.3, §11)

Every received line keeps the following, stored on the GRN or its lines (not looked up later), and
all of it is in the full data export (`grns`, `grn_lines`, `suppliers`, `users` tables). It is
visible in the new **GRN record** (Receive screen, "Recent Posted GRNs", *Open the record*), with a
**Download CSV** (a test build puts its stamp on the first row and `TEST-` on the file name).

| Field | Stored in | Requirement it serves |
|---|---|---|
| Supplier | `grns.supplier_id` (name in `suppliers`) | 2014 licensing regulations: records of receipts with supplier (§1.3); supplier price history and claims (§5.1) |
| Invoice number and date | `grns.invoice_no`, `invoice_date` | §5.1 duplicate-invoice check; audit trail of what was bought on which document |
| Product with strength and pack | `grn_lines.product_id`, `description` (as the invoice names it), `pack_text`; strength and form from `products` | §1.3 (every drug identified, INN s.11); recalls by product |
| Batch number | `grn_lines.batch_no`, `batches.batch_no` | 2014 regulations: batch numbers (§1.3); recalls; FEFO |
| Expiry date | `grn_lines.expiry_date`, `batches.expiry_date` | 2014 regulations: expiry dates (§1.3); expired-stock records (kept 5 years, §11.3) |
| Quantity received and free quantity | `grn_lines.received_qty`, `free_qty`, `qty_base_received` | 2014 regulations: quantity (§1.3); stock reconciliation |
| Unit cost and line total | `grn_lines.unit_cost_ugx`, `line_total_ugx` | §5.1 price-change check; stock valuation; supplier payables (§11.4) |
| Received by | `grns.verified_by` (name from `users`) | §11 audit trail: who accepted the stock |
| Received at | `grns.posted_at` | §11.3 retention (5 years, configurable upward only) |
| Discrepancy (short, damaged, wrong item) | `grn_lines.discrepancy_reason` | §5.1 step 4: the supplier claim |

The audit found no missing field. The gaps filled were *visibility* (there was no way to read a
single GRN's lines, receiver and date in the app) and an *export of one GRN*.

### Invoice reply format (decided 2026-12-04)

The Worker reads invoices with `INVOICE_FORMAT = "compact"` (a four-line header and one
pipe-separated row per item; `src/prompts.ts`, parsed by `src/invoice-compact.ts` into the same
shape). The A/B exam (`scripts/reader-ab-eval.mjs`) was pre-registered on a private, held-out set of
57 real supplier invoices (80 pages), three arms, three repeats each, Batch API, Sonnet 5.5,
invoice-clustered bootstrap with one-sided alpha 0.025 and a +0.5 pp non-inferiority margin per field.
Aggregate results (error rates; no invoice content):

| | json + adaptive (old) | compact + adaptive (chosen) | compact + thinking off |
|---|---|---|---|
| all cells | 11.9% | 5.4% | 6.0% |
| pages fully correct | 20% | 40% | 38% |
| pack | 49.4% | 10.7% | 11.6% |
| unit price | 16.0% | 6.3% | 8.6% |
| description | 6.8% | 6.9% | 7.0% |
| expiry | 1.7% | 2.0% | 2.4% |
| extra lines | 0.14% | 0.37% | 0.28% |
| output tokens per page | 821 | 415 | 415 |
| cost per page | $0.0137 | $0.0099 | $0.0099 |

Under the pre-registered rule neither compact arm passed: the upper confidence bounds for
description (+0.73 pp), expiry (+0.84 pp) and extra lines (+0.95 pp) were above the +0.5 pp margin,
though each point difference was +0.1 to +0.3 pp and each interval included zero. The owner chose
compact anyway (a recorded deviation from the pre-registered decision), weighing about half the
total errors and 27% lower cost against a possible loss of up to about one percentage point on those
three fields. Thinking off was rejected: no extra saving, and its expiry error was significantly
higher (+0.77 pp, interval above zero). Rollback is one variable (`INVOICE_FORMAT = "json"`).

## Deviations from PLAN.md

- PLAN §5.2 T3 describes **our own hosted open-weight model, opt-in, with no third-party AI
  provider.** This ADR uses a third-party model (Anthropic) through our Worker, **on by default**
  with a one-time notice, by the owner's decision on the benchmark above. The privacy promise is
  kept in these ways: the pharmacy's sales, stock and customer data are never sent (only the photo
  and the licence); the photo is not stored or logged by us; the key never reaches a device; the
  offline reader remains and one setting turns cloud reading off for the shop or a computer. Whether
  Anthropic's own retention terms for the API are acceptable for a pharmacy's invoices is for the
  owner and the product pharmacist to confirm (open item below).
- PLAN §14.3 says "Own it needs no periodic check-in, which protects privacy." Cloud reading is an
  explicit, per-photo call the person starts; nothing is sent in the background.

## Alternatives Considered

- **Call the model from the app with a key in the app.** Rejected: a key in a public repository or
  an installer is a leaked key.
- **Use only the licence file as the credential.** Rejected: a licence file is not a secret; the
  device proof ties a request to an activated computer.
- **Durable Objects or D1 for exact counters.** Better atomicity, more setup and tests; the daily
  ceilings and the global cap already bound the cost. A follow-up if abuse appears.
- **Weighted average over on-hand quantity.** Rejected: it would depend on sales between receipts.
  The average is over what was received.
- **Keep the batch's first cost.** Rejected: later receipts at another price would be valued and
  sold at the wrong cost.

## Consequences

- A new Worker, a new KV namespace and two secrets or variables for the owner to set (steps in
  `docs/hosting/CLOUDFLARE.md`); until the Worker is deployed every cloud read fails and falls back
  to the offline reader with a notice (nothing breaks).
- New packages: `@dawa/cloud-reading` (wire types and constants; no secrets), `@dawa/cloud-reader`
  (the Worker). `@dawa/licensing` gains the device proof, `CLOUD_READING_FEATURE` and the issue
  options. `DEFAULT_FEATURES` is unchanged.
- The supplier price report and price history changed their source (GRN lines, one row per
  receipt) so merged batches do not distort them; old data gives the same numbers (tests unchanged).
- Because the default is cloud, a first use shows the notice before anything is sent, and a test
  build reads through the staging Worker.

Known carry-over: the Receive screen's "last cost" check reads `batches.cost_per_base_unit`, which
after a merge is the weighted average, not the last price paid. The price actually paid is on the
GRN lines; moving that check to them is a follow-up.

## Not verified here (to check at the first deploy)

1. Deploying from the dashboard's Git integration (Workers Builds) with the repository root as the
   build root; the guide also gives a `wrangler deploy` route for the maintainer.
2. That the `nodejs_compat` flag lets the SDK load on Cloudflare (the bundle check proves it
   bundles; the SDK documents Workers support).
3. A real read of a pack and an invoice with the real key (CI never calls the API). The owner or
   maintainer should read one of each after deploying and compare with the benchmark.
4. Cross-origin calls from the desktop webview (`http://tauri.localhost`) and the PWA to the Worker
   (the Worker answers the preflight with `x-dawa-device` allowed and `*` as the origin, since no
   cookie or credential is used).
5. Anthropic's data-retention terms for the API account used, and the owner's wish for a "zero
   retention" arrangement, if offered.

## Follow-ups, not done here

- A payment and upgrade flow for DawaTill Plus (the prompt shows contact details only).
- Per-month usage shown to the owner ("14 of 20 free invoice reads used").
- Exact counters (Durable Object) if the free trial is abused.
- Reading invoice PDFs and phone-count packs in the cloud (photos only here).
