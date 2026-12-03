# ADR-007: Alerts & Notifications Design (ops, dedupe, outbox, client-owned SMTP)

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** M08 (Alerts & notifications)
- **PLAN references:** §8.1, §8.2, §3.4; `docs/QUESTIONS.md` Q10, Q16, Q24–Q29

## Context

PLAN §8 asks for owner-set expiry and stock alerts, an in-app centre, e-mail through the client's
own SMTP account, per-user channel / digest / quiet-hour / severity preferences, "fire on a state
change, never spam", and an offline outbox. The non-negotiables apply: offline first, every
mutation a typed `CommandBus` op, integer UGX and base-unit quantities, no third-party runtime
service. A browser PWA cannot open SMTP sockets (Q10). No SMS provider is chosen (Q16), and
forecasting (§8.3) is a later milestone.

## Decision

1. **Everything that changes is an op.** New ops: `alert_rule.set` / `alert_rule.removed`,
   `alert.raised` / `alert.resolved` / `alert.read` / `alert.dismissed`, `notification_pref.set`
   (a `null` value removes an override), `outbox.queued` / `outbox.status_changed`. They project
   into `alert_rules`, `alerts`, `alert_reads`, `notification_prefs` and `notification_outbox`,
   all cleared and replayed by `rebuildProjections` (tested for identical results).
2. **Alerts are derived, then recorded on a state change.** `computeDesiredAlerts` is a pure read
   of the projections (batches with stock, sellable stock per product, rules). `planAlertChanges`
   compares it with the stored `alerts` rows (one row per `dedupe_key`, e.g. `expiry:<batchId>`,
   `low_stock:<productId>`) and `runAlertEvaluation` dispatches only the differences:
   - not open (or resolved earlier) -> `new`; a higher **tier** -> `escalated` (notifies again);
   - a lower tier -> `downgraded` (silent refresh, so it can escalate again later);
   - the same tier -> nothing, however often it runs; a dismissed alert stays dismissed until it
     escalates; an alert that no longer applies -> `alert.resolved`.
     The command layer (`alert-guards.ts`) rejects a duplicate raise or queue with
     `NotificationStateError`, so two tabs or a retry cannot double-alert; the evaluator ignores it.
     Concurrent raises from two devices converge in the projection (first wins, only a strictly
     higher tier changes an open alert); the next evaluation self-heals any difference.
3. **Rules.** Expiry: lead times in days with a severity each (UI: "6, 3, 1 months" = 180/90/30
   days); the tightest lead reached decides the tier and severity; an expired batch with stock is
   always critical. Stock: a fixed quantity in any unit (converted to base units per product),
   below it = warning, zero = critical. Scope resolution is product, then category, then global;
   a rule that exists but is inactive **mutes** that scope. With no expiry rule the built-in
   180/90/30 applies; there is no default stock minimum. Category = `products.therapeutic_class`
   (Q24).
4. **Forecast seam only.** `ReorderPointProvider.reorderPointBase(productId)` is combined with the
   owner's minimum as `max(userMin, forecast)` (PLAN §8.1). M08 passes none. `alert_rule.kind` is
   the extension point for a future `days_of_cover` rule.
5. **Preferences** are per user and per alert type (`*` default, `expiry`, `low_stock`): channels,
   immediate / daily / weekly, digest time and weekday, quiet hours (may wrap midnight, Africa/
   Kampala fixed UTC+3), minimum severity, optional "let critical through". Resolution lives in
   `@dawa/notify` as pure functions with tests. Nobody is e-mailed until they opt in.
6. **Outbox.** `outbox.queued` holds **references only** (user, address, kind, period, dedupe
   key, at most 100 alert ids); the subject and body are **rendered from the alert rows when the
   message is delivered** (or previewed in the Outbox tab). Embedding the rendered HTML would
   have put a copy of every digest (about 215 KB for 243 alerts) into the append-only,
   hash-chained ledger forever (review SHOULD 1); a test bounds each op below 5 KB. A message
   whose alerts were all resolved, dismissed or superseded by the time it is due is `cancelled`
   instead of sent stale.
   - **Immediate mail is derived from stored state**, not from the evaluator's in-memory list: an
     open alert (its current id, new or escalated) with no `alert` outbox row for that user is
     still owed, so a power cut or error between `alert.raised` and `outbox.queued` loses nothing
     (review SHOULD 2). Only alerts raised after the user's preferences were last set count
     (`alerts.raised_hlc` against `notification_prefs.updated_hlc`: both are op HLCs, one monotonic
     order, never the wall clock, so a wrong or later-corrected PC clock cannot suppress mail), so
     turning e-mail on does not mail the backlog. Alerts that are owed together reach a user as one message per release time
     and address (quiet hours, per-type addresses), in chunks of at most 100.
   - A digest is queued once per period (`digest:<user>:daily:<date>`), never when nothing is open,
     and lists the open alerts at delivery. Quiet hours set `not_before`; delivery retries with
     back-off (5 min doubling, cap 6 h) and gives up after 5 attempts (`failed`, retry button).
     Delivery is by the device that queued the row. Status changes are ops. While a device cannot
     send, rows are left alone (no op churn) and the UI says why; a message with nothing left to
     report is still cancelled there, since that sends nothing.
7. **E-mail transport.** `EmailTransport` (in `@dawa/notify`) has two implementations: the
   desktop app calls Rust commands (`smtp_save_config`, `smtp_status`, `smtp_clear_config`,
   `smtp_send`) built on **lettre 0.11** (`smtp-transport`, `rustls-tls` with `ring`,
   `webpki-roots`; MIT) using STARTTLS or implicit TLS; the browser PWA uses
   `UnavailableEmailTransport`, so messages stay `queued` with the visible reason "Desktop app
   required for direct SMTP delivery", an "Open in mail app" (`mailto:`) link and "Mark as sent".
   The SMTP **password is never in the ledger, the browser or a plain file**: it is stored with
   **keyring 3** (Windows Credential Manager; MIT/Apache-2.0); the other settings are a small
   JSON file in the app data folder. They are device-local on purpose (a synced ledger must not
   carry credentials).
8. **SMS.** Only the `SmsGateway` interface is defined (`id`, `displayName`, `maxLength`,
   `isConfigured`, `send`). The `sms` channel exists in the types; nothing queues SMS and the UI
   shows it disabled.
9. **Also in this PR (M07 review carry-overs).** Wholesale cash refunds carry `shiftId` and are
   netted from the Z-report's expected cash (`wholesale_cash_refunds`); `guardWholesaleInvoice`
   enforces the minimum shelf life (reason required) in the command layer; a cash refund must be
   paid from a shift that is **open on this device** (`shiftId` required, checked in the guard; the
   returns panel says so); the invoice credit
   applied by a return is computed in the guard and carried in the payload
   (`appliedToInvoiceUgx`), so it no longer depends on op order; a walk-in return must be
   refunded in full; a pack split at a batch boundary on a non-splittable pack is an error.

## Deviations from PLAN.md

Implements §8.1 and §8.2 for expiry and fixed-quantity stock alerts, the in-app centre and
e-mail. **Not built** (not in the HANDOFF M08 row): days-of-cover (seam only), SMS delivery
(interface only), desktop/PWA OS push, Excel/PDF attachments (M13 owns exports), supplier
return-window _tracking_ (the alert shows "return by" when the supplier has a return policy),
expiry dashboard and actions (M13), dead/slow stock and ABC/VED, recall handling, licence and
renewal reminders, cold-chain logs, cloud-evaluated alerts. WhatsApp is a "Share via WhatsApp"
link that opens the share sheet with the summary. See Q28.

## Alternatives Considered

- **Alerts as a plain table written by a timer.** Rejected: not rebuildable, not syncable, and the
  dedupe rules would live in UI code.
- **Evaluate alerts inside the projections.** Rejected: expiry depends on today's date, so a
  replay would give a different result than the original run.
- **SMTP in the WebView / a relay.** Rejected: browsers cannot open SMTP sockets, and a relay is a
  runtime third-party service.
- **Password in the SQLite settings or a JSON file.** Rejected: plain-text secret on disk.

## Consequences

- Schema: new tables only (`CREATE TABLE IF NOT EXISTS`).
- The evaluator runs at start-up, on catalogue changes and every stock-moving action at the counter
  (sale, void, refund, wholesale invoice or return), every 10 minutes and when the device comes
  back online; it is a cheap read (one query for expiry, one grouped query for stock).
- Multi-device: only the queueing device sends a row; if two devices queue the same logical
  message before they sync, both send. Sync (Phase 2) should elect one notifier.
- `CURRENT_USER_ID` (`usr-owner`) is a stand-in until M10 provides signed-in users; prefs and
  read state are already keyed by user id.
- Windows-only secret storage is exercised by the `windows-latest` build; the SMTP logic is unit
  tested (including a mock SMTP server) on every platform.
