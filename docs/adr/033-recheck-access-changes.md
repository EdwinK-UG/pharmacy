# ADR-033: Each device checks again who may change users, roles and settings

- **Status:** Accepted
- **Date:** 2026-12-13
- **Milestone:** Phase 3
- **PLAN references:** §13 (the core enforces the rules); ADR-025 §2 (ops are validated on every
  device); ADR-026 (removing a device)

## Context

The command layer checks who may make a change before it writes the op (`authorizeOp`). Ops that
arrive from another device were checked for shape, order and chain, but the role check ran only on
the device that wrote them. For the few changes that decide who may do what, every device should
reach that answer itself, from its own copy of the ledger.

## Decision

1. While applying an op to the projections, a device checks these types again with
   `authorizeOp`, using the op's own actor, approver and device: `user.created`, `user.updated`,
   `user.credential_set`, `role.permissions_set`, `setting.changed`, `patient.erased`,
   `sync.device_removed`, `price_list.upserted` and `price_list_item.set`
   (`PERMISSION_CHECKED_OPS`). The last three were added in Dec 2026; their checks also read only
   users and role permissions.
2. The check runs on the projections as they stand at that point of the ledger order (HLC, id;
   ADR-025). It is the same on every device and on a rebuild, so devices converge.
3. An op that fails the check stays in the ledger (the chain is unchanged) but changes no
   projection. It is recorded in `sync_conflicts` with kind `not_permitted`, the op type as
   `code` and the author as `winner_id`. Devices & sync lists it, in plain words, until the owner
   makes the change again if it was meant. Like other clashes it is a projection, rebuilt with the
   ledger.
4. The check reads only users and role permissions, and every op that changes them is global in
   `opFootprint`. So a re-checked op that arrives late is either decided on the same users and
   roles as a rebuild would use, or the device replays from that point.
5. Ops written before any user exists (first set-up) pass, as `authorizeOp` already allows.
6. Prices and stock are not re-checked here: their refinement depends on order in other ways and is
   left to their own guards.
   Catalogue changes (products, pack prices, barcodes) and the licence are not re-checked either:
   checking every catalogue op would add a statement per op to a full rebuild, and a joining
   device installs its licence before it has any users.

## Consequences

- No new op type, no schema version change (`OP_SCHEMA_VERSION` stays 1); `sync_conflicts.kind`
  gains one value in a TEXT column.
- A rebuild applies the check to old history too. Ops made by the owner, or by a role that holds
  the permission, are unaffected.
- Tests: `op-permission-check.test.ts` (not applied and listed, owner's change applied, devices
  converge after a rebuild); `conflict-text.test.ts` (the sentence shown).
