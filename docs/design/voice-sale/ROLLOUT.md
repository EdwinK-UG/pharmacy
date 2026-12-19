# Voice Sale rollout checks

Voice Sale remains disabled by default. Keep it disabled for deployment until these checks pass.

## Before pairing, restoring or changing the switch

1. Inventory every till, including disconnected devices, older backups and any retained draft history. Make a consistent, access-controlled copy of each ledger. Do not work on a live database.
2. Build the core package and its dependencies with `pnpm -r --filter '@dawa/core...' build`. Use Node 22 with SQLite support. Run `node scripts/voice-preflight.mjs /path/to/copy.sqlite` against each closed SQLite copy. The tool opens the copy read-only and prints counts. It does not verify signatures, repair data or open encrypted backup archives.
3. Exit 1 means the copy could not be checked. Exit 2 means historical, unsupported, duplicate, unmatched or unknown-approver records need investigation. Check the application's normal ledger integrity report too. A missing reference may reflect pending replication. Resolve discrepancies privately before rollout. Never edit hashed operations to make them pass.
4. Update **every till before the first setting change**, including an explicit write of false. Older readers may reject the setting, operation or audit version. Restore on an isolated upgraded reader first. Check rebuild, both directions of sync, an offline peer returning and a disable while confirmation is open. Keep incompatible readers disconnected until upgraded.

## Historical privacy boundary

Current local writes use audit format 2. The compatibility reader accepts narrowly defined unversioned records during replication and replay. Earlier drafts can contain context flags and unit levels with spaces. Original bytes remain in history, retained backups and replicated copies. A hash chain alone cannot establish when a sender stopped using a draft format. Verify the provenance and privacy authorization for every retained history before pairing. An older record with unexpected keys still fails validation.

No voice audit creates a sale, authorizes a dispense or proves that a pharmacist was present. The audit view marks entries as unverified. Preflight checks relationships against the available projections. It cannot determine past staff permissions. New local audit writes require matching sold items and units. Edits, split allocations in a different unit, lock, handover or a failed write can omit all or part of the optional audit. Never repeat payment to obtain an audit.

## Counter behavior to validate

- Voice rechecks deferred catalogue changes. Fuzzy matches, competing variants, unresolved replacement searches and conflicting strengths require attention. Re-enter a mismatched order or use the usual Sell workflow. Check every selected product and its form, count and unit.
- Only supported, complete directions may populate the label. Check the printed instructions independently. No patient characteristic supplies a dose or count. A unit change in Sell must preserve base quantity and avoid merging requests. A cart with conflicting directions cannot be paid.
- A cart contains the product snapshot needed to detect a change. The approval and review state remain in memory. A change of cashier, restored cart, material change or elapsed review window requires another check. The ordinary pharmacist-on-duty setting remains separate.
- Edwin must approve the provisional 15-minute window, role eligibility, coverage of Class C and controlled or unclassified products, context vocabulary including brand names, accepted directions, default quantities, audit omissions and supervision rules. Application roles do not establish registration or legal authority.

## Desktop and speech

- Verify a licensed Windows installer and the bundled notices. Test signed-in owner authorization, lock during download, password expiry, removal, interrupted transfer and restart with no network. Verify that a failed transfer preserves the previous working model. An approved HTTPS model file and an independently shared hash are separate release inputs.
- Check local speech eligibility, permission denial, capture failure, pointer and keyboard cancellation and typing fallback. Verify that logs and crash reports exclude patient content. Use approved, consented scripts only. Follow the [recording guide](RECORDING-GUIDE.md).
- Test on the minimum Windows CPU with representative speakers, accents, background noise and stock variants. Record cold start, repeated ten-second inference, release to confirmation, and full-line results. Obtain sign-off on error thresholds and retention before enabling a pilot.
