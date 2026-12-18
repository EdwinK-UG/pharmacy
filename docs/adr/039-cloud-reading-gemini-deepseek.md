# ADR-039: DawaTill's cloud reading uses Gemini or DeepSeek

- Status: Proposed
- Date: 2026-12-18
- Builds on: [ADR-022](022-cloud-reading-and-batch-merge.md), [ADR-036](036-invoice-reader-for-other-systems.md)

## Context

The free Invoice Reader (ADR-036) reads invoices in the cloud with Google's Gemini or DeepSeek,
through a Pages Function with its own limits. DawaTill's own cloud reader Worker (ADR-022) still
called Claude on Anthropic's API (or Amazon Bedrock on staging). The owner asked for DawaTill to
use the same two readers, and to be able to give different account types different readers later.

## Decision

- The Worker's providers are the free reader's: `gemini-provider.ts` and `deepseek-provider.ts`,
  built by one shared module (`providers.ts`) used by both the Worker and the Pages Function. The
  Anthropic and Bedrock providers, their secrets and the Anthropic SDK are removed from the
  Worker.
- Which reader reads an invoice or pack photo, in order: a licence feature
  `cloud-provider:gemini|deepseek` (account types), then the app's pick when `PROVIDER_CHOICE` is
  `on` (Settings → Reading, per computer), then `MODEL_PROVIDER` (default `gemini`). A reader
  whose key is not set is not offered.
- Invoices use the free reader's prompt (the shared prompt plus the "30's = 30 per pack" note) and
  its JSON reply, so an accuracy figure measured on one holds for the other.
- Prescriptions are **off** until the owner sets `RX_PROVIDER`: they carry patient details, and the
  patient's consent and the notice must name the service first.
- Licence and device proof, the trial allowance, the daily ceiling, the global trial cap and the
  on-device fallback are unchanged. The notice now names Google and DeepSeek, says Google may use
  photos on its free tier, and shows again once on every computer (`noticeSeen.v2`).
- The log line names the reader, its thinking setting and the tokens, never the photo or answer.

## Consequences

- Secrets to set on both Workers: `GEMINI_API_KEY`, `DEEPSEEK_API_KEY` (docs/hosting/CLOUDFLARE.md
  C3). The old `ANTHROPIC_API_KEY` and `AWS_BEARER_TOKEN_BEDROCK` secrets are no longer read.
- The old A/B evaluation script (`scripts/reader-ab-eval.mjs`) called Claude and is removed; the
  invoice eval for the cloud readers lives with the free reader's tests.
