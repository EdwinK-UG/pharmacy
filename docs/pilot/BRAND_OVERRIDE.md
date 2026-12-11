# The pilot brand's own name and update channel (build settings)

This repository is public, so it names no client pharmacy. The pilot's brand pack is
`brand/pilot.json`, with a neutral app name ("DawaTill Pilot"). The pilot's **real** app name and
**real** update channel are kept outside the repository, as GitHub Actions secrets. The release
builds read them at build time (`scripts/brand-identity.mjs`).

The pharmacy's legal name, trading name, premises licence number and address are not build
settings at all: they come only from the signed licence file, which the owner keeps.

## The secrets

Create them once: GitHub → the repository → **Settings → Secrets and variables → Actions →
Secrets → New repository secret**. Use **secrets**, not variables: the build logs then mask them.

| Secret | Needed | What to put in it |
|---|---|---|
| `PILOT_UPDATE_CHANNEL` | yes | The update channel the pilot's installed tills already check: the folder name in their feed address `https://downloads.dawatill.app/updates/<channel>/latest.json`, which is the brand name the pilot was built with before this change. Lower-case letters, digits and `-` only. It cannot be `pilot`. |
| `PILOT_APP_NAME` | yes | The app name the pilot's installer and Windows shortcut have always had, exactly as before. A different name makes Windows install the next version as a separate program. 1 to 64 characters, none of `< > : " / \ \| ? *`. |
| `PILOT_SHORT_NAME` | no | The short name in the app's side bar. Empty: "DawaTill". To keep the side bar as the pilot had it, set it to the short name the pilot showed before. |

## Where they are used

- **Windows Desktop Build** (push to `dev/phase-1`, manual runs) and **Publish public installer**
  (push to the default branch, manual runs) give them to the `pilot` brand build only. The app,
  the installer name, the window title and the in-app update feed then carry the pilot's own name
  and channel. `prepare` publishes the update to that same channel.
- **Pull request checks** never use them: they build the neutral pilot brand ("DawaTill Pilot",
  channel `pilot`), which is never published.
- **Fail closed.** A release build of the `pilot` brand without both required secrets **stops**,
  with "A release build of the "pilot" brand needs its real update channel and app name". It never
  falls back to the neutral `pilot` channel, because the installed tills would never be offered
  that build. A half-set pair (one empty) also stops.

## Steps (once)

0. Releases are already live for the pilot channel: also set the repository **variable**
   `RELEASES_LIVE` to `true` (docs/pilot/RUNBOOK.md §15.2), so a lost secret fails the release run
   instead of silently publishing nothing.

1. Create `PILOT_UPDATE_CHANNEL` and `PILOT_APP_NAME` (and `PILOT_SHORT_NAME` if you want one)
   **before** this change reaches `dev/phase-1`. Until they exist, the pilot leg of the Windows
   Desktop Build fails on every push (the default and other brands still build).
2. If the repository variable `UPDATE_BRANDS` is set and lists the pilot's old brand name, change
   that entry to `pilot`.
3. Check: **Actions → Windows Desktop Build (Tauri 2) → Run workflow**, brand `pilot`. The step
   "Check the installer carries the brand's app name" passes, and the artifact
   `dawa-pos-windows-installer-pilot` holds an installer named after the pilot's app name.
4. After the next published release, open the pilot's feed address (above) in a browser. It shows
   the new version. A pilot till finds it under **Licence → Updates**.

## What stays public anyway

Only the repository is neutral. The built pilot installers carry the real app name by design.
They are kept as workflow artifacts for one day and published on the download host under the
real channel. Commits made before this change still hold the earlier names in git history.

## The name guard

CI checks every change (`scripts/check-names.mjs`) and the built app (`pnpm check:dist`) for the
pilot's names, using hashes of them kept in the repository. It also finds a name with accents, with
invisible characters in it, joined to other letters, or split by punctuation, and the licence
number's class and number without the regulator's prefix. It reads text files and file names, not
images: screenshots are checked by eye.

It stops a name from being added again **by accident**. It does not hide the name from someone who
looks for it: git history still holds it, and a guessed word can be checked against its hash. If
that matters later, the hashes can move into a CI secret.
