# ADR-009: Users, roles, credentials and the audit trail

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** M10 (Users, roles & audit)
- **PLAN references:** §2.1 (roles, 4-6 digit PIN switching), §3.4 (ops carry the actor and the
  approver), §4.4 (opt-in compliance), §13 (security); REVIEW_GUIDE §2;
  `docs/QUESTIONS.md` Q36-Q44

## Context

Until M10 every desk wrote ops as a hard-coded stand-in (`usr-cashier`, `usr-counter`) and used one
shared placeholder "manager PIN" (`1234`) compared in the UI. PLAN §13 asks for role checks in the
command layer (not only the UI), hashed PINs, a password for admin roles, an inactivity lock and an
audit trail. The reviewer rules still apply: business records (voids, refunds, discounts, price
changes) are kept; no *compliance* logging exists unless the owner asks; the pharmacist-on-duty rule
(`compliance.pharmacistOnDuty`) is an owner setting, default `off`.

## Decision

1. **Users, roles and per-role overrides are ledger state.** New ops `user.created`,
   `user.updated`, `user.credential_set`, `role.permissions_set` (and `duty.started`/`duty.ended`)
   project into `users`, `role_permissions`, `duty_sessions`. They sync, are hash-chained and are
   rebuilt like everything else. A leaver is switched off, never deleted, so history keeps names.
2. **One permission table (`permissions.ts`), pure data.** Every op type maps to the permission(s)
   it needs (`requiredPermissions`, an exhaustive record: a new op without a decision does not
   compile). A role either *allows* a permission or lets its holder *request* it: the op then needs
   a second user who has it outright, named as `approverUserId`. This single mechanism replaces
   every ad-hoc "manager PIN" (discounts, voids, refunds, negative stock, credit-limit override,
   quarantine write-off). The owner can override any other role with `role.permissions_set`; the
   owner role is fixed.
3. **Enforcement is in `CommandBus.dispatch`** (`authorizeOp`), inside the dispatch transaction and
   before every other guard. It throws `PermissionDeniedError` (`denied`, `approval_required`,
   `inactive_actor`, `unknown_actor`, `invalid_approver`) and writes nothing. The UI never decides;
   it asks the bus and, on `approval_required`, asks for an approver's PIN and retries.
4. **Bootstrap.** A ledger with no users at all is brand new (first-run, seeding, the existing
   test-suites): ops are allowed, but the first user must be the owner. As soon as one user exists
   the ledger is closed. First-run setup creates the owner (PIN + password).
5. **Credentials: scrypt with a random 16-byte salt, via `@noble/hashes` 2.2.0** (MIT, audited,
   pure JS: no WASM or CSP change, identical in browser, Node and Tauri). Stored as a
   self-describing string `scrypt$N$r$p$salt$key`, so the cost can be raised later
   (`needsRehash`). PINs use N=2^14 (16 MiB; measured about 60 ms per verify in Node on a development machine);
   passwords, used rarely, use N=2^16 (about 250 ms there). The browser on the 4 GB reference PC is
   slower and is still to be measured (RUNBOOK, M14). Verification is constant-time. Only the hash enters an op: never the
   PIN or password. The audit summary never prints it.
6. **A PIN has at most ~1.1M values, so the hash cannot make it strong.** The real defences are the
   attempt limiter (5 free wrong tries per user, then a 30 s lock that doubles to 15 min; device
   local, kept in the device-only table `local_sign_in_attempts`, never in the ledger) and the
   inactivity lock.
   The owner and pharmacists use a 6-digit PIN (Dec 2026): a new PIN for them must have 6 digits,
   and one who still signs in with a shorter PIN is asked to change it. Other roles keep 4 to 6.
   A lock counts down by the time the app is running, not by the computer's date and time.
   PINs are kept on each till (Dec 2026, device-only table `local_pins`): a new or changed PIN is
   saved on the till where it is typed, and its op records only that it changed (the PIN field
   holds the locked placeholder). On another till a person sets their PIN once, with their own
   password or the password of someone who may manage users (an owner's needs an owner). A PIN set
   before this change keeps working on a till until the person sets one there, and they are asked
   to choose a new one. Backups never hold device-only tables and starting over erases them, so
   after starting over each person sets their PIN again on that till.
7. **Sessions.** Who is signed in lives in the app (`AuthProvider`), not the ledger: a normal PIN
   switch writes no op (the actor is on every op already). The app stays mounted behind the lock
   screen so a cart in progress survives a switch; while locked there is *no* current user, so a
   stray key press or timer cannot post an op under someone's name (`requireUser()` throws). The
   till locks after `security.autoLockMinutes` (owner setting, default 5) of inactivity.
8. **Pharmacist on duty (`compliance.pharmacistOnDuty`, default `off`).** Rule logic is the rule
   pack `UG-pharmacist-on-duty-v1` in `@dawa/rules` (with its citation). Off: no prompt, nothing
   recorded, and `duty.started` is refused. Warn: the POS asks once; the override is recorded only
   if `compliance.logOverrides` is also on. Block: a sale (retail or wholesale) with a POM line
   needs a pharmacist acting, approving, or signed in on duty at this device.
9. **The audit viewer is generated from ops** (`listAuditEntries`): each row is one ledger op with
   its actor and approver, newest first, filterable by area, person, "approved only" and text. The
   integrity button runs the existing hash-chain and stock check over the same ops. Alert-engine
   chatter is hidden by default.
10. **Read permissions are UI-level.** Ops are the only writes, so the command layer enforces
    every *change*. Who may *see* costs or the audit page (`costs.view`, `audit.view`) is decided
    in the UI from the same table.

## Deviations from PLAN.md

Implements PLAN §2.1 and §13 as written, with these interpretations (details in QUESTIONS):
credentials travel in ops as salted hashes so users converge across tills (Q36); the command layer
trusts the actor named in the context, which the sign-in service produced (Q37); "owner password"
is asked again before the admin screen (step-up) (Q38). No PLAN change.

## Alternatives Considered

- **Argon2id (`hash-wasm`)** is stronger per unit time but needs WASM instantiation (CSP,
  bundling, an ADR for the dependency) and M12 already brings Argon2id for backups. scrypt gives
  the "proper slow salted hash" requirement now with no runtime asset; the encoded format allows
  moving PINs to Argon2id later without a data migration.
- **PBKDF2 via WebCrypto**: no dependency, but not memory-hard and slower for the same strength
  in JS-less hardware terms; rejected for credentials.
- **Per-device credential table outside the ledger**: simpler, but a second till (LAN hub, Phase 2)
  would have no users. Hashes in ops sync with the rest.
- **Sign-in as ledger ops**: a "who was at the till" log, but one op per PIN switch bloats a
  hash-chained, append-only ledger and is a compliance-style log nobody asked for.

## Consequences

### Positive
- Roles are enforced where data is written; the UI cannot forget a check.
- One approval mechanism and dialog for every override; the approver is recorded on the op.
- Nothing extra is logged for a rule that is off.

### Negative / Trade-offs
- Anything that can run code in the till can name any actor: the bus enforces the *role table*,
  not the authenticity of `actorUserId` (that is the sign-in service's job). This matches the
  rest of the local-first design; the hash chain and audit trail make misuse visible, not
  impossible.
- scrypt in JS is slower in the browser than in Node; a PIN switch on the pilot PC must be measured
  (M14) and the cost tuned if it is not near-instant.
- Clearing browser storage clears the attempt counters. That needs access to the till already.

### Follow-up / Validation
- **[VALIDATE]** which catalogue classes count as POM for the pharmacist-on-duty rule (reuses the
  Q17 mapping: Class A, B, C and Controlled).
- Measure PIN verification time on the pilot PC (RUNBOOK, M14).
- Re-hash PINs at next sign-in when the cost is raised (`needsRehash`).
- Phase 2 sync: user ops merge LWW per field; revisit "last owner" under concurrent edits.
