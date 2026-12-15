# ADR-035: People sign their own changes to users, roles and settings

- **Status:** Accepted
- **Date:** 2026-12-15
- **Milestone:** Phase 3
- **PLAN references:** §13 (the core enforces the rules); ADR-011 (backups carry no credentials);
  ADR-025 §2 (ops are validated on every device); ADR-033 (each device checks again who may make
  these changes)

## Context

ADR-033 has every device check again whether the person named on a change to users, roles or
settings may make it. The name on an op is written by the device that made it. For these few
changes, the person should also show that it was them, in a way every device can check from its
own copy of the ledger.

## Decision

1. **Signing keys.** A person with a password has a signing key (Ed25519). Its public half and its
   secret half, wrapped with their password (scrypt, then AES-GCM), are carried in the
   `signingKey` field of `user.created` or `user.credential_set` (kind `password`), and kept on
   the `users` row (`signing_public_key`, `signing_key_wrapped`; schema step 18, two empty
   columns, no rebuild). The first owner gets one at set-up. Anyone else with a password gets one
   the first time they type it on an updated device (the password is set again, unchanged, with
   the key). Schema step 18 also adds the device-local `local_restored_ops` table (item 5).
2. **Signed changes.** Once the person named on the op has a key, `user.created`, `user.updated`,
   `user.credential_set`, `role.permissions_set` and `setting.changed` (`SIGNED_OPS`) carry a
   `signature` over the op's id, HLC, device, type, people and payload. The device checks it
   before writing; every device checks it again while applying, after the ADR-033 check. An op
   that fails stays in the ledger and changes no projection; it is listed in Devices & sync
   (`sync_conflicts` kind `not_signed`).
3. **Changing a key.** A key is replaced only by an op signed by the person's current key (their
   own new password re-wraps the same key) or, for someone else's key, by the person making the
   change (an owner setting another person's password gives them a new key).
4. **After a restore.** A backup carries neither passwords nor the wrapped keys (ADR-011): both
   are replaced by placeholders, in the ops and in the `users` table. Right after a restore, the
   owner who sets their password on the restoring device gets a new key, signed by that new key.
   This is accepted once per restore and person, only while nobody but the device's own upkeep
   has written anything on that device since the restore, and every device lists it in Devices &
   sync (`sync_conflicts` kind `signing_key_restored`) and shows it to owners on every screen
   until they mark it seen on that device.
5. **Old ops.** Ops written before a person had a key are not checked. A credential op whose
   payload a backup replaced is accepted only on the device that restored it: the restore notes
   it, with the placeholder's digest, in `local_restored_ops` (device-local like `local_pins`:
   never in an op, a backup or a rebuild's reach). Only `user.created` and `user.credential_set`,
   and only the very placeholder the backup listed. A `ledger.restored` op vouches for nothing.
6. **On the device.** Typing the password for the owner's screens unlocks the key, kept in memory
   with that confirmation (15 minutes, cleared on sign-in, lock or switch of user). A change that
   needs it while it is locked asks for the password once. When the password was changed on a
   device that did not keep keys, the key still opens with the password from before: the prompt
   asks for it once and keeps the key under the current password, signed by the key itself.

## Consequences

- No new op type, no schema version change (`OP_SCHEMA_VERSION` stays 1): the new payload fields
  are optional. An older device stores the payload as received and ignores them.
- Until every device is updated, an older device writes these changes unsigned; updated devices
  list them as not applied once the person has a key. Update every device before people type
  their passwords on an updated one.
- The key is checked against the `users` row as it stands at that point of the ledger order.
  Every op that changes users is global in `opFootprint` (ADR-033 §4), so devices converge.
- A full rebuild reads one row more per signed op.
- Tests: `op-signing.test.ts` (keys, signatures, not applied and listed, key changes, after a
  restore, rebuild); `restore.test.ts` (no wrapped key in a backup, new key after a restore);
  `signing.test.ts` (the password prompt and key changes on the device); `conflict-text.test.ts`.
