# ADR-021: In-app updates (UPD1)

- Status: Accepted
- Milestone: UPD1

## Context

Before this change an update meant building an installer by hand and running it over the old one. The
owner asked for "an option to go into the desktop app, click update, and all the changes are reflected".

## Decision

- **Tauri updater plugin** (`tauri-plugin-updater` 2.14.1, minisign signatures, NSIS installer in passive mode).
  The plugin is registered **only** when the build carries an `updater` section (feed address and PUBLIC key,
  added by the brand overlay), so a build without the update key simply reports "not set up" and nothing breaks.
- **Own commands, no JS plugin.** `update_status`, `update_check`, `update_install`, `update_progress`
  (`apps/desktop/src-tauri/src/update.rs`). The web layer uses plain `invoke` (no new capability, no
  `@tauri-apps/api` dependency); progress is polled. The webview never talks to the update server (the CSP is unchanged).
- **Backup first.** The web app makes the encrypted backup (it owns the keys) and refuses to start the update
  if it fails. `update_install` also refuses unless `backup_confirmed` is true, which only guards against a
  caller that skips the web flow.
- **Per-brand feeds.** `updates/<brand>/latest.json` (channel = the brand file name). A brand's app only asks its own feed.
- **Signing in the upload job.** The PRIVATE key lives only in the `public-installer` environment (default branch only)
  and is used by the Linux job, never by the Windows build. A key mix-up is caught before upload by comparing the
  signature's key id with the public key in the repository.
- **No downgrade, and the brand is bound to the signature.** The plugin's default rule (the feed's version must be
  greater than the running one) is kept and repeated in `version_is_newer`; the publish step never moves a feed
  back. The feed's `version` field itself is not signed, but the signed trusted comment records the file name,
  and every update file is named `<brand>-<version>-x64-setup.exe`. `update_check` therefore requires the signed
  file name to equal `<this build's channel>-<offered version>-x64-setup.exe` (the channel is read from the compiled
  feed address). A feed that points a brand at another brand's file, or at an older signed file labelled with a
  newer version, is refused even though the signature is genuine; a tampered comment fails the plugin's own check.
  `requireSignedVersion` is not used: `tauri signer sign` (CLI 2.9.6) records only a timestamp and file name in the
  signature's trusted comment, not the version.
- **Data safety.** The database, licence and settings live in the user's data folder, outside the install folder,
  so an update leaves them alone; migrations run on next start as today; the existing "newer than this app" guard refuses
  data from a newer schema. `desktop-update-test.yml` proves N to N+1 keeps the data, on Windows, with throw-away keys.
- **Never automatic.** Only the owner pressing **Update now** installs. The optional quiet check (default on, can be
  turned off) runs once after sign-in for owner/pharmacist, only when online, and only lights a header button.

## Consequences

- A pharmacy must first receive one build that contains the updater (a manual install), then updates are one click.
- Losing the update private key means one manual installer per till (documented in RUNBOOK §15).
- Version numbers still live in four places (`scripts/check-version-sync.mjs`).
