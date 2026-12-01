# Putting DawaTill on Cloudflare (step by step, for the owner)

This puts the **real app** on the internet at addresses you control, so you can open it in a
browser, try every change before it goes live, and show it to a customer. Cloudflare builds it
from GitHub by itself, so it costs nothing on GitHub and nothing extra on Cloudflare's free plan
(limits are at the end).

**You only click in the Cloudflare dashboard.** You never give anyone your Cloudflare password,
and nobody (including Claude) needs a Cloudflare key. The only thing you type that is "secret" is
an optional GitHub token (step 4).

## What you will get

| What | Which branch | Where you open it | What it is |
|---|---|---|---|
| **Production** | `claude/nice-rubin-dz8yqk` | `https://<project>.pages.dev`, later `app.dawatill.com` | The real app. Accepts only **real licences** (the vendor key). Looks and behaves exactly like the app you install. |
| **Staging** | `dev/phase-1` | `https://dev-phase-1.<project>.pages.dev`, later `staging.dawatill.com` | A **TEST BUILD**: sells at once with a built-in test licence. |
| **Preview** | every other branch and pull request | a new link per branch or PR (GitHub shows it on the PR) | Also a **TEST BUILD**, so you can try a change before it is merged. |

A **TEST BUILD** has a red banner on every screen, the licence "DawaTill Test Pharmacy", and
`TEST — NOT FOR SALE` on every receipt, label, invoice, report, export and backup. It has a
**Load sample data** button (500 products and 60 days of sales, or the big 2,000-product /
2-year set) so there is something to sell and report on. **Production never has any of this.**
Each browser keeps its own data; nothing is shared or sent anywhere.

> Which build is which is decided automatically from the branch name. You do not set it.
> If you ever change the production branch, also set the variable `DAWA_PRODUCTION_BRANCH` (step 5).

---

## Step 0: what you need

- Your Cloudflare account (you have it).
- Your GitHub account, with access to the private repository `EdwinK-UG/pharmacy`.
- The vendor **public** key (64 letters and digits), the same one you put in the GitHub variable
  `LICENCE_PUBLIC_KEYS` for the installer ([RUNBOOK §1.2](../pilot/RUNBOOK.md)). It is public;
  the secret signing key is never needed here.
- Optional: the domain `dawatill.com` (step 9).

## Step 1: create the project

1. Sign in at <https://dash.cloudflare.com>.
2. Left menu: **Workers & Pages**.
3. Click **Create** → choose the **Pages** tab → **Connect to Git**.
4. Click **Connect GitHub** and sign in. When GitHub asks which repositories Cloudflare may see,
   choose **Only select repositories** and pick **`EdwinK-UG/pharmacy`**. Save.
5. Back in Cloudflare, select `EdwinK-UG/pharmacy` and click **Begin setup**.

## Step 2: build settings

Fill the form exactly like this:

| Field | Value |
|---|---|
| **Project name** | `dawatill` (this becomes `dawatill.pages.dev`; any name works) |
| **Production branch** | `claude/nice-rubin-dz8yqk` |
| **Framework preset** | **None** |
| **Build command** | `pnpm install --frozen-lockfile && pnpm cf:build` |
| **Build output directory** | `apps/web/dist` |
| **Root directory** (advanced) | leave **empty** (the repository root) |

Do **not** click Save and Deploy yet: set the variables first (step 3), or the first build will
fail or warn.

## Step 3: environment variables

Open **Environment variables** (on the same form, or later under the project's **Settings** →
**Variables and Secrets**). Cloudflare keeps separate lists for **Production** and **Preview**.
Add the same two to **both**:

| Variable | Value | Why |
|---|---|---|
| `NODE_VERSION` | `22` | The app needs Node 22. |
| `PNPM_VERSION` | `12.21.0` | The version in `package.json`. Cloudflare does not pick pnpm up from the lock file, so name it. |

Add this to **Production only**:

| Variable | Value | Why |
|---|---|---|
| `LICENCE_PUBLIC_KEYS` | the vendor public key (several, separated by commas, are fine) | The only licences production will accept. Without it the production site builds but **cannot sell** (the build log says so). |

You do **not** set `LICENCE_PUBLIC_KEYS` for **Preview**: staging and previews ignore it and use
the built-in test licence. Never paste the secret signing key anywhere in Cloudflare.

## Step 4: optional token for the OCR models (can be skipped)

The photo-reading (OCR) models are downloaded while building, and checked against a fixed
SHA-256 fingerprint, so a wrong or tampered file is never used. The build tries this repository's
release `ocr-models-v1` first (it is a private repository, so that needs a token) and **falls back
to the original PaddleOCR download**, so the build works without a token. A token only makes
builds independent of that third-party host.

If you want it: GitHub → **Settings** → **Developer settings** → **Fine-grained tokens** →
**Generate new token**: repository access **Only select repositories → EdwinK-UG/pharmacy**,
permission **Contents: Read-only**, 1 year. In Cloudflare add it as an **encrypted** variable
(**Add variable** → type **Secret**) named `DAWA_OCR_RELEASE_TOKEN`, in **both** Production and
Preview. Nothing else is needed.

## Step 5: other variables (normally none)

| Variable | When |
|---|---|
| `DAWA_PRODUCTION_BRANCH` | Only if the production branch is **not** `claude/nice-rubin-dz8yqk` (for example `main` after the final merge). Set it to the same name as the production branch in step 2. |
| `DAWA_STAGING_BRANCH` | Only if staging is not `dev/phase-1`. |
| `DAWA_ENV` | **Do not set.** It is derived from the branch. A wrong value stops the build on purpose. |

> After the final merge of the program into the default branch, change **Production branch** in
> **Settings → Builds → Branch control** and set `DAWA_PRODUCTION_BRANCH` to match, in the same
> sitting.

## Step 6: first deploy

Click **Save and Deploy**. The first build takes several minutes (it downloads the OCR models and
builds the app). Open the build log. The lines to look for:

```
[dawa-build] environment: production
[cf:build] OK. Deploy the folder apps/web/dist
```

If it says `[cf:build] FAILED`, copy the last 30 lines of the log to whoever maintains the code.
A failed build **never replaces** the site that is already live.

When it is done, Cloudflare shows `https://dawatill.pages.dev` (your project name). Open it: a real
pharmacy screen for a licence. A **production** page has no red banner and no "Load sample data".

## Step 7: previews and staging (turn them on)

1. Project → **Settings** → **Builds** → **Branch control**.
2. **Production branch:** `claude/nice-rubin-dz8yqk`.
3. **Preview branches:** choose **All non-production branches**. (Optional: **Custom branches**,
   include `*`, exclude `dependabot/*`, so automatic dependency branches do not use up builds.)
4. Push a branch, or open a pull request, and Cloudflare builds it. A PR from the repository
   itself gets its own link, which GitHub shows on the PR. Pushes to `dev/phase-1` update
   **staging** at `https://dev-phase-1.<project>.pages.dev`.

Every build counts toward the 500 free builds a month, so do not leave a busy automatic branch on.

## Step 8: keep staging and previews private (optional, free)

By default preview links are public. They hold only practice data and are marked TEST, but you
can limit them to invited e-mail addresses:

1. Project → **Settings** → **General** → **Enable access policy**.
2. Cloudflare creates an Access application for `*.<project>.pages.dev` previews. Choose
   **Edit policy**, add a rule **Allow → Emails** with the addresses you invite (yours, the
   reviewer's, a customer's for a demo), and save.
3. Visitors now type their e-mail and get a one-time code by e-mail.

This protects previews and the staging branch link, **not the production site**. Cloudflare Zero
Trust's free plan covers a small team (see the plans page, below).

## Step 9: your own addresses (later, when you own `dawatill.com`)

You need the domain on Cloudflare first (register it with **Domains → Registrar**, or add an
existing one with **Add a domain** and change its name servers as Cloudflare tells you).

**Production → `app.dawatill.com`:** project → **Custom domains** → **Set up a custom domain** →
`app.dawatill.com` → **Activate**. Cloudflare adds the DNS record for you when the domain is in
the same account.

**Staging → `staging.dawatill.com`:** a custom domain always points at a project's **production
branch**, so staging needs its own small project:

1. Repeat steps 1 to 3 with project name `dawatill-staging` and **Production branch =
   `dev/phase-1`**. Variables: only `NODE_VERSION` and `PNPM_VERSION` (and the optional OCR token).
   It will build as **staging** because of the branch name, not the project.
2. In its **Settings → Builds → Branch control**, set **Preview branches: None**, so each push
   builds once, not twice.
3. **Custom domains** → `staging.dawatill.com`.
4. To limit it to invited people, use **Zero Trust → Access → Applications → Add an application →
   Self-hosted**, domain `staging.dawatill.com`, policy **Allow → Emails**.

(`dawatill.com` itself and `dawatill.com/download` are a separate marketing site; nothing here
touches them.)

## Step 10: check it works (5 minutes, once per environment)

On any computer with Node 22 and the repository:

```bash
node scripts/verify-deployed-headers.mjs https://dawatill.pages.dev --expect production
node scripts/verify-deployed-headers.mjs https://dev-phase-1.dawatill.pages.dev --expect staging
```

It prints PASS or FAIL for: the page and the service worker are never long-cached, built files are
cached for a year, `.wasm` and `.mjs` files have the right type, a missing file is a real 404, and
which environment the site really is. Send the output to the maintainer if anything says FAIL.

Then, by hand:

1. Open the site in Chrome or Edge. Production: it asks for a licence. Staging or preview: a red
   banner, then the licence agreement, then the owner screen. Sell something. The receipt says
   `TEST — NOT FOR SALE`.
2. In a TEST build press **Load sample data** (bottom of the home screen). Wait for the green line.
3. Reload with the internet off. The app must still open (it works offline once loaded).

## Things to know (and not to switch on)

- **One tab only.** The app keeps its data in the browser and allows one open tab at a time. A
  second tab says so. This is the same on every hosting.
- **Updates wait for a quiet moment.** A new version is found when the page is next opened, and is
  applied only when nobody is mid-sale ("Update Ready" appears). Nothing changes under a cashier.
- **Do not turn on** Cloudflare **Web Analytics**, **Rocket Loader**, **Auto Minify**, **Zaraz** or
  any "add a script automatically" setting for this project or for a domain in front of it. They
  inject third-party code into the page, which the app deliberately never has (and can break its
  service worker).
- **Data stays in the browser.** Clearing the site's data in the browser erases it (back up first:
  the **Backup** screen). A staging or preview address has its own, separate data.
- **Do not use staging or previews for real customers.** They are stamped TEST on purpose.

## Free-plan limits to expect

From Cloudflare's own pages, read on 2026-12-01 (check them again before relying on a number):

| Limit (Free plan) | Value | Source |
|---|---|---|
| Builds per month | 500 | [Pages limits](https://developers.cloudflare.com/pages/platform/limits/) |
| Builds at the same time | 1 (builds queue) | [Pages limits](https://developers.cloudflare.com/pages/platform/limits/) |
| One build may run | 20 minutes | [Pages limits](https://developers.cloudflare.com/pages/platform/limits/) |
| Files per site | 20,000 (this app: about 40) | [Pages limits](https://developers.cloudflare.com/pages/platform/limits/) |
| Largest single file | 25 MiB (the build checks this; the largest here is 14.8 MB) | [Pages limits](https://developers.cloudflare.com/pages/platform/limits/) |
| Custom domains per project | 100 | [Pages limits](https://developers.cloudflare.com/pages/platform/limits/) |
| Projects per account | 100 | [Pages limits](https://developers.cloudflare.com/pages/platform/limits/) |
| `_headers` rules | 100 (this app: 12) | [Headers](https://developers.cloudflare.com/pages/configuration/headers/) |
| Deployment history kept | the 100 most recent, plus production, for 30 days | [Pages limits](https://developers.cloudflare.com/pages/platform/limits/) |
| Bandwidth for static files | not metered on the page above | [Pages limits](https://developers.cloudflare.com/pages/platform/limits/) |
| Access (Zero Trust) free users | see the plans page | [Zero Trust plans](https://www.cloudflare.com/plans/zero-trust-services/) |

Defaults used here: Node 22 and pnpm via `NODE_VERSION` and `PNPM_VERSION`
([build image](https://developers.cloudflare.com/pages/configuration/build-image/)); the built-in
variables `CF_PAGES`, `CF_PAGES_BRANCH`, `CF_PAGES_COMMIT_SHA`
([build configuration](https://developers.cloudflare.com/pages/configuration/build-configuration/));
previews and branch control
([preview deployments](https://developers.cloudflare.com/pages/configuration/preview-deployments/),
[branch build controls](https://developers.cloudflare.com/pages/configuration/branch-build-controls/));
custom domains ([custom domains](https://developers.cloudflare.com/pages/configuration/custom-domains/));
why there is no catch-all redirect ([serving Pages](https://developers.cloudflare.com/pages/configuration/serving-pages/)).

## If something goes wrong

| What you see | Do this |
|---|---|
| Build log: `Node ... is too old` | Add `NODE_VERSION` = `22` (step 3), then **Retry deployment**. |
| `pnpm: command not found` or a pnpm version error | Add `PNPM_VERSION` = `12.21.0`, retry. |
| `ERR_PNPM_OUTDATED_LOCKFILE` | The lock file and code disagree: tell the maintainer; do not remove `--frozen-lockfile`. |
| `Failed to fetch verified PP-OCRv6...` | A temporary download problem: **Retry deployment**. For good, add the token (step 4). |
| `DAWA_ENV=... contradicts the branch` | Delete the `DAWA_ENV` variable (step 5). |
| `a PRODUCTION build contains ...` | Stop. A test feature leaked into production: do not deploy; tell the maintainer. (Cloudflare keeps the previous good site.) |
| `No LICENCE_PUBLIC_KEYS` warning on production | Add the key (step 3), retry. The site builds without it but cannot sell. |
| Production site asks for a licence code that your licence "does not trust" | The key in `LICENCE_PUBLIC_KEYS` is not the one that signed the licence. |
| A staging or preview page shows production's behaviour (no banner) | It was built as production: check the branch name against step 5, and tell the maintainer. |
| A page is stuck on an old version | Close every tab of the app, open it again; the update applies when idle. |

For the installer on a pharmacy PC, see the [pilot RUNBOOK](../pilot/RUNBOOK.md). The design and
the safety reasoning are in [ADR-016](../adr/016-cloudflare-hosting-and-test-licence.md).
