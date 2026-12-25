### How you work

- **Approach.** Keep one web app (`apps/web`) and the Tauri 2 shell (`apps/desktop/src-tauri`),
  built for Android, as PR #307 does. Add Kotlin or Rust only where Android needs a native part
  (secure key storage, printing, file saving, permissions, sharing, updates). Do not start a separate
  native rewrite. Android-only behaviour in the web app goes behind `isAndroidShell()` so the Windows
  and Chrome apps behave exactly as before.
- **Your container.** It has Node, pnpm, Rust with the Android targets, Java 17 and the Android SDK
  and NDK (see `~/.bashrc`). It can't run a real phone and most likely can't run an Android emulator.
  Run unit tests, type checks, lint, Rust tests and `cargo check --target aarch64-linux-android`
  here. **APKs and emulator tests run in GitHub Actions** on the pull request. You can read the
  public check results through `api.github.com` with GET requests (no token, about 60 requests an
  hour, so read them sparingly). If the environment setup is broken, fix the script, save it as
  `docs/android/codex-setup.sh`, and give Edwin the full new text to paste into the **Setup script**
  box.
- **Edwin's own checks are on a real Android phone, with the APK from the PR.** His Mac has 8 GB of
  memory, so don't ask him to run an emulator, Android Studio or a local build.
- **One phase per task, one branch and one draft pull request per phase**, into `dev/phase-1`.
  Start from `dev/phase-1`. If the previous phase's PR is not merged yet, start from that phase's
  branch and say so in the PR. Never push to an existing branch you did not create in this work
  (PR #307's branch `claude/android-phone-app` included): build on it by starting your own branch
  from it.
- **Every phase ends with** green CI, an APK from the PR's checks, an updated
  `docs/android/PARITY.md`, and a section in the PR called **"Try it on your phone"** for Edwin:
  at most 8 numbered steps, each using the exact words he sees on the screen in bold (for example
  **More**, **Devices & sync**, **Add a phone or another computer**), with what he should see after
  each step. Keep his manual work small: no command lines, no file copying beyond installing the
  APK. Start that section with how to get the APK: "on your phone, open this PR and sign in to
  GitHub if it asks, scroll down to the checks, tap **Details** next to **Build the Android test
  APK**, tap **Summary**, scroll down to **Artifacts**, tap **DawaTill-android-test-apk**, open the
  zip in **Files**, tap **Extract**, tap the `.apk` file, then **Install**" (if Android blocks it:
  **Settings**, turn on **Allow from this source**, go back, **Install**). You can't add a link to
  the run after the PR is opened, so use these words. If you rename the workflow, the job or the
  artifact, change them to match.
- **Every feature gets tests.** Unit tests for each Android path in the web app, Rust tests for
  mobile code (with fakes for Android services), and Android emulator tests in GitHub Actions for the
  main flows. Keep every existing test passing. Keep `pnpm check:dist` (the allowlist of hosts the
  app may reach) passing; add a host only with a reason in the PR.
- **The PR text** follows `docs/HANDOFF.md` §5: what and why, PLAN and ADR references, screenshots
  from the emulator for screen changes, how to test (exact commands), measured numbers, deviations
  with an ADR link, and **Questions for Edwin** (or "None"). Open it as a draft; if it can only be
  opened as a normal PR, start its title with "Draft:" and say it is not ready to merge. Finish your
  task message with the same questions.

### Hard rules (never break these)

1. **Never merge** anything, and never approve a PR.
2. **Never push to the live branch** (`claude/nice-rubin-dz8yqk`) or to `dev/phase-1` directly.
3. **Never run, start or change publish or release workflows** (`publish-installer.yml`, the
   update feeds, anything that uploads to the download site or Cloudflare).
4. **Don't change how the Windows or Chrome app behaves.** Shared code may change only in ways that
   leave their behaviour, tests and golden files exactly as they are.
5. **Anything that could reach live tills stays switched off by default** and needs Edwin's yes to
   switch on. Never change the production Worker's settings; cloud sync stays off on the live
   Worker.
6. **No secrets or real data in the repository or in PR text:** no keys, tokens, passwords, signing
   keys or keystores; no real pharmacy, patient or supplier names; no invoice numbers or real invoice
   images. Use the synthetic fixtures that exist.
7. **Security wording stays neutral and public-safe.** Describe what a change does ("keeps the
   device key in the Android Keystore"), never how someone could misuse the old behaviour.
8. **An ADR for every change to the database schema, the set or meaning of ledger ops, or the sync
   protocol**, and Edwin's yes before you build it. Older tills must keep syncing: bump
   `OP_SCHEMA_VERSION` for any change to what an existing op means, and say what happens to tills
   that have not updated.
9. **No new runtime third-party services**, analytics or crash reporting. New libraries are pinned
   to an exact version with their licence checked, and anything non-trivial gets an ADR. Pin
   third-party GitHub Actions by commit SHA.
10. **Don't invent clinical content** (doses, interactions, contraindications), and keep Edwin's
    product decisions in the brief (§5) exactly as written: the **strip** is the default sale unit
    with a per-product strip size, quick add fills **10**, a barcode adds the **whole pack**, the
    word is "strip" never "blister", only an owner or pharmacist changes a set medicine class, and a
    medicine with no class is OTC.

### Stop and ask Edwin (finish what doesn't depend on the answer, then ask in the PR and your message)

- Any clinical decision, including Voice Sale matching rules and guided sale.
- Pricing, and how phone seats on a licence are sold.
- How the app is distributed (Play Store, direct APK with a signed update feed, or both), the
  application id per brand, Play Store accounts and **release signing keys**. You never create,
  commit or print a release key; Edwin puts signing keys into a GitHub Environment himself.
- Anything that changes how existing tills sync, or what a synced op means.
- Switching on cloud sync in production, or any production Worker or Cloudflare change.
- A new Google OAuth client for Drive sign-in on Android.
- Any cloud speech service, or Android's own speech recogniser, for Voice Sale.
- Background sync on Android, and any new Android permission beyond camera, microphone, Bluetooth
  (for printers) and notifications.
