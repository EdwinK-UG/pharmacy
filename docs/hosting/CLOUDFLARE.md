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
| **Production** | `claude/nice-rubin-dz8yqk` | **`https://app.dawatill.app`** once the move below is done (it was `https://dawatill.app` from 2026-12-03; also `https://<project>.pages.dev`). `https://dawatill.app` becomes the marketing site | The real app. Accepts only **real licences** (the vendor key). Looks and behaves exactly like the app you install. |
| **Staging** | `dev/phase-1` | `https://dev-phase-1.<project>.pages.dev`, later `staging.dawatill.app` | A **TEST BUILD**: sells at once with a built-in test licence. |
| **Preview** | every other branch and pull request | a new link per branch or PR (GitHub shows it on the PR) | Also a **TEST BUILD**, so you can try a change before it is merged. |

A **TEST BUILD** has a red banner on every screen, the licence "DawaTill Test Pharmacy", and
`TEST — NOT FOR SALE` on every receipt, label, invoice, report, export and backup. It has a
**Load sample data** button (every NDA-register product, about 5,100, with made-up prices, stock and 60
days of sales on a subset; it takes about a minute) so there is something to sell and report on, and an **Erase practice data and start again** button (type `ERASE`) that empties this browser's copy and returns to the first screen. **Production never has any of this.**
Each browser keeps its own data; nothing is shared or sent anywhere.

> Which build is which is decided from the branch name, and **the build refuses to finish if the
> two ways of deciding disagree** (steps 3 and 5), so a test build can never end up on the live
> address by mistake. If you ever change the production branch, also change
> `DAWA_PRODUCTION_BRANCH` (step 5).

---

## Step 0: what you need

- Your Cloudflare account (you have it).
- Your GitHub account, with access to the private repository `EdwinK-UG/pharmacy`.
- The vendor **public** key (64 letters and digits), the same one you put in the GitHub variable
  `LICENCE_PUBLIC_KEYS` for the installer ([RUNBOOK §1.2](../pilot/RUNBOOK.md)). It is public;
  the secret signing key is never needed here.
- The domain `dawatill.app` (step 9; done 2026-12-03).

## Quick path (Cloudflare dashboard as of December 2026)

The dashboard changed after this guide was first written. This is the route that worked on
1 Dec 2026. The numbered steps below still explain each setting.

1. **Workers & Pages** → **Create application**. Ignore the big Workers box. At the
   **bottom**, click **"Need to use the legacy Pages workflow? Continue to Pages"**.
   "Legacy" here is only a label: Pages is fully supported and is what DawaTill uses.
2. **Import an existing Git repository** → connect GitHub (**Only select repositories** →
   `EdwinK-UG/pharmacy`) → select it → **Begin setup**.
3. Build settings as in **Step 2**. Under **Environment variables (advanced)**, add **only**
   `NODE_VERSION` = `22` and `PNPM_VERSION` = `12.21.0`. On this setup screen, variables
   apply to Production **and** Preview, so do **not** add `DAWA_ENV` or `LICENCE_PUBLIC_KEYS`
   here.
4. **Save and Deploy**. The production address is `<project>.pages.dev`. It shows
   "This computer is not activated yet" and asks to activate, with no TEST banner. That is correct.
5. Open the project → **Settings**. The box at the **top right** says **Production**: that is
   the environment switch, and everything on the page then applies to the live site only.
   Under **Variables and secrets** → **+ Add**: Type **Text**, Name `DAWA_ENV`, Value
   `production`, then **Save**. Add `LICENCE_PUBLIC_KEYS` the same way once you have created
   your vendor key (RUNBOOK §1). Never add either one with the switch on **Preview**.
6. **Staging = the preview of `dev/phase-1`.** You don't need a second project. Every push to
   `dev/phase-1` builds a preview at `dev-phase-1.<project>.pages.dev` (Cloudflare lists it
   under **Deployments**, with a "Branch alias"). It uses the test licence: red TEST BUILD
   banner, "Load sample data". Other branches and pull requests get their own preview
   addresses the same way. Step 9's separate staging project is only needed if you want
   `staging.dawatill.app`.
7. Check both with **Step 10**.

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

Add these to the **Production** list **only** (not Preview):

| Variable | Value | Why |
|---|---|---|
| `DAWA_ENV` | `production` | Says "this is the live site" out loud. If the branch name ever disagrees (for example the production branch was renamed), the build **stops** instead of publishing a test build on the live address. |
| `LICENCE_PUBLIC_KEYS` | the vendor public key (several, separated by commas, are fine) | The only licences production will accept. Without it the production site builds but **cannot sell** (the build log says so). |

Do **not** put `DAWA_ENV` or `LICENCE_PUBLIC_KEYS` in the **Preview** list. Staging and previews
use the built-in test licence, and a Preview build that finds `LICENCE_PUBLIC_KEYS` **stops with
an error** on purpose. Never paste the secret signing key anywhere in Cloudflare.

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
| `DAWA_PRODUCTION_BRANCH` | Only if the production branch is **not** `claude/nice-rubin-dz8yqk` (for example `main` after the final merge). Set it to the same name as the production branch in step 2, in **both** lists. |
| `DAWA_STAGING_BRANCH` | Only if staging is not `dev/phase-1`. |

> **If the production branch changes** (for example to `main` after the final merge), do both in
> the same sitting: change **Production branch** in **Settings → Builds → Branch control**, and set
> `DAWA_PRODUCTION_BRANCH` to the same name in the Production **and** Preview lists. If you only do
> the first, the next production build **fails** with a message naming the branch ("belong to
> PRODUCTION only" or "contradicts the branch"). That is the safety net working: the live site
> stays as it was until you fix the variable.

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

## Step 9: your own addresses

**Done (2026-12-03): production went live at `https://dawatill.app`; it moves to `https://app.dawatill.app` when the owner follows "Marketing site and app.dawatill.app" (M7), and `dawatill.app` then serves the marketing site.** The domain was registered at
Name.com (GitHub Student Pack offer), added to Cloudflare (Free plan, name servers
`leland.ns.cloudflare.com` and `love.ns.cloudflare.com`), and attached to the `pharmacy` project
as a custom domain. Cloudflare issues and renews the SSL certificate free: **never buy the
registrar's SSL add-on.** `.app` domains only work over HTTPS, so the site is unreachable until
the certificate exists (minutes after the custom domain turns Active).

**Required zone setting:** **dawatill.app → Caching → Configuration → Browser Cache TTL → Respect
Existing Headers.** A new zone defaults to 4 hours. That overrides the app's `no-cache` on
`/sw.js` (and `index.html`), which delays updates, and the step-10 check fails with
"/sw.js is never long-cached".

To add another domain later: register it, or add an existing one with **Add a domain** and change
its name servers as Cloudflare says. Then go to project → **Custom domains** → **Set up a custom
domain** → the domain → **Activate**, set the Browser Cache TTL as above, and run the step-10 check.

**Staging → `staging.dawatill.app` (optional, not set up):** a custom domain always points at a project's **production
branch**, so staging needs its own small project:

1. Repeat steps 1 and 2 with project name `dawatill-staging` and **Production branch =
   `dev/phase-1`**. For the variables, add **only** `NODE_VERSION` and `PNPM_VERSION` (and the
   optional OCR token), in both lists, as in step 3.

   > **Do NOT copy the rest of step 3 here.** In this project do **not** add `DAWA_ENV`,
   > `LICENCE_PUBLIC_KEYS` or `DAWA_PRODUCTION_BRANCH`, **not even to its Production list**
   > (Cloudflare calls `dev/phase-1` its "production" branch, but this is the staging site and
   > must never hold the real key). It builds as **staging** from the branch name alone. If you
   > add one by mistake the build stops with a message saying so: delete the variable.
2. In its **Settings → Builds → Branch control**, set **Preview branches: None**, so each push
   builds once, not twice.
3. **Custom domains** → `staging.dawatill.app`.
4. To limit it to invited people, use **Zero Trust → Access → Applications → Add an application →
   Self-hosted**, domain `staging.dawatill.app`, policy **Allow → Emails**.

(The marketing site and the download page are a **separate** project, `dawatill-site`: see "Marketing site and app.dawatill.app" below. Nothing in steps 1 to 10 touches it.)

## Step 10 (last): check each environment, once

Do this after the first deploy of **production** and of **staging**, and again after changing the
production branch or any variable in steps 3 to 5.

**Without a terminal (by eye, 5 minutes).** Open each address in Chrome or Edge:

| Check | Production (`app.dawatill.app`, or `dawatill.app` before the move, or `<project>.pages.dev`) | Staging / preview |
|---|---|---|
| Add `/dawa-build.json` to the address and read it | `"env": "production"` and `"testMode": false` | `"env": "staging"` (or `"preview"`) and `"testMode": true` |
| Red **TEST BUILD** banner at the very top of every screen | **None** | Yes, on every screen |
| First screen | Asks for a **licence** (activation) | Goes straight to the licence agreement |
| **Load sample data** card (with **Erase practice data and start again**) at the bottom of the Products screen | **Not there** | There |
| A sale's receipt | No `TEST` anywhere | `TEST — NOT FOR SALE` at top and bottom |

If **production** shows a red banner, says `"testMode": true`, or has a "Load sample data" card:
**stop and tell the maintainer at once**; do not let a customer use it.

Then, on a computer with Node 22 and the repository (or ask your maintainer to run it), the
automatic version of the same check, which also tests caching and file types:

```bash
node scripts/verify-deployed-headers.mjs https://app.dawatill.app --expect production
node scripts/verify-deployed-headers.mjs https://staging.dawatill.app --expect staging
node scripts/verify-deployed-headers.mjs https://dawatill.app --site     # the marketing site
```

(Before the domain exists, use the `pages.dev` addresses from step 6 and step 7.) It prints PASS or
FAIL for: the page and the service worker are never long-cached, built files are cached for a
year, `.wasm` and `.mjs` files have the right type, a missing file is a real 404, and which
environment the site really is. Send the output to the maintainer if anything says FAIL; it goes
in the [RUNBOOK](../pilot/RUNBOOK.md) as the record of the first deploy.

Finally, by hand:

1. Staging or preview: sell something, check the receipt, press **Load sample data** (wait for the
   green line).
2. Reload with the internet off. The app must still open (it works offline once loaded).

## Marketing site and app.dawatill.app

**What this is.** From now on there are **two** Cloudflare Pages projects for the real product (a third, for the public demo, is described in "Demo site" below):

| Project | Code | Address (after this section is done) | What it is |
|---|---|---|---|
| `pharmacy` (the one built in steps 1 to 10 above; yours may be named `dawatill`) | `apps/web` | **`https://app.dawatill.app`** | The POS web app (PWA). Unchanged. |
| `dawatill-site` (new) | `apps/site` | **`https://dawatill.app`** and `https://www.dawatill.app` | The marketing website: what DawaTill does, a demo-video slot, Download, "Use it in your browser" (links to `app.dawatill.app`), and the **Activate / request installation** form. |

Everything in steps 1 to 10 above still describes the **app** project. Where it says
`dawatill.app` for the app, read `app.dawatill.app` once step M7 below is done. Until then the
app stays at `dawatill.app` and nothing breaks.

The **desktop (Windows) app is not affected**: it carries its own copy of the screens inside the
installer (`frontendDist` in `apps/desktop/src-tauri/tauri.conf.json`) and never loads a web page.
**Licences are not tied to a web address.** A licence is signed for a pharmacy and, once
activated, for a device key; neither contains an address (`packages/licensing`). The one thing
that *does* depend on the address is data kept **in a browser** (see M9).

**How the request form works.** The app's activation screen has a **Send activation request**
button that opens `https://dawatill.app/activate/#code=DAWA-REQ-…` in the system browser. The code
is in the part after `#`, which a browser never sends to a server in the page request. The form
posts to the Pages Function `/api/activation-request` (`apps/site/functions`), which:

1. rejects anything over 16 KB, wrong content types and a filled-in hidden trap field;
2. validates every field and **verifies the signature of the request code** (`@dawa/licensing`);
3. checks Cloudflare Turnstile **only if** the secret `TURNSTILE_SECRET` exists;
4. checks the optional **logo** (PNG, JPEG or WebP only, at most 2 MB, judged by the file's real
   first bytes, never by its name; SVG and everything else is refused);
5. **stores the request in D1 first** (table `activation_requests`, binding `DB`,
   `apps/site/migrations/0001_activation_requests.sql`), and returns a reference like `DT-261202-K7QH`;
6. saves the logo in a **private R2 bucket** (binding `LOGOS`, object key = the reference);
7. then asks the notifier Worker (service binding `NOTIFIER`) to e-mail the owner; a logo of up to
   1 MiB is attached, a bigger one is only named by its reference. If the e-mail or the logo save
   fails the request is **still in D1** (columns `notified`, `notify_error`, `logo_stored` say what happened).

Only business contact details are stored: no patient or customer data.

**Why a second Worker for the e-mail.** Cloudflare's current docs (read on 2026-12-02) describe
the `send_email` binding for **Workers** ([Email Sending, Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/),
[send bindings](https://developers.cloudflare.com/email-service/configuration/send-bindings/)).
The list of bindings that **Pages Functions** support
([Pages bindings](https://developers.cloudflare.com/pages/functions/bindings/)) has no `send_email`.
So the smallest working design is a tiny Worker (`apps/site/notifier/worker.js`, about 40 lines, no
build step) that holds the `send_email` binding, and the Pages Function calls it through a
private **service binding**. On the Workers Free plan Email Sending can only deliver to
**verified destination addresses** (the owner's own address is one), which is exactly this use.
The Cloudflare dashboard may call this product "Email Service" or "Email Routing": the
`send_email` binding is the same.

### Runbook for the desktop assistant (do the steps in order; stop and report if a screen differs)

You are doing this for the owner in the Cloudflare dashboard at <https://dash.cloudflare.com>,
already signed in by the owner. **Never ask for a password, API token or the vendor signing key,
and never paste secrets into chat.** Where a step needs a value from the owner (marked 🟡), ask
the owner and type it into the dashboard field yourself. Cloudflare's labels move around: if a
label differs slightly, pick the closest one and mention it in your report.

> **RELEASE GATE.** The app's **Send activation request** button opens `https://dawatill.app/activate/`.
> Until M1 to M7 are finished and that address shows the request form (not the POS app), do **not**
> release any installer or production web build that contains this button; pilot RUNBOOK §3 repeats this.
> Check by opening `https://dawatill.app/activate/` in a private window.

**M1. Create the `dawatill-site` Pages project**

1. Left menu **Workers & Pages** → **Create application**. At the bottom click **"Need to use the
   legacy Pages workflow? Continue to Pages"** (see the Quick path above).
2. **Import an existing Git repository** → choose the GitHub account → repository
   **`EdwinK-UG/pharmacy`** → **Begin setup**. (If the repository is not listed, GitHub →
   Settings → Applications → Cloudflare Pages → Configure → add the repository.)
3. Fill in:

   | Field | Value |
   |---|---|
   | Project name | `dawatill-site` |
   | Production branch | the repository's **default branch** (the same one the `pharmacy` project uses; GitHub → Settings → Branches shows it) |
   | Framework preset | **None** |
   | Build command | `pnpm install --frozen-lockfile --filter @dawa/site... && pnpm --filter @dawa/site... build` |
   | Build output directory | `dist` |
   | Root directory (advanced) | `apps/site` |

   The root directory **must** be `apps/site`: Pages looks for the `functions` folder there, and
   `dist` is relative to it (so the output is `apps/site/dist`).
4. Under **Environment variables (advanced)** add `NODE_VERSION` = `22` and `PNPM_VERSION` =
   `12.21.0`. Add nothing else yet. (Optional text variables, all *public* site details, come later: M5, M6.)
5. **Save and Deploy**. The build log must end with `[site:check] OK`. The site is then at
   `https://dawatill-site.pages.dev`. The home page, `/download/`, `/activate/` and `/privacy/` all
   open. The form cannot save yet (M2), and the contact lines say "being added" until the owner's details are set (M8).
6. Project → **Settings** → **Builds** → **Branch control**: leave **All non-production branches**
   on (previews of the site are harmless) or set **None**.

**M2. Create the D1 database and bind it**

1. Left menu **Storage & databases** → **D1 SQL database** → **Create database**. Name
   `dawatill-site-db`. Location: automatic. **Create**.
2. Open the database → **Console**. Open the file `apps/site/migrations/0001_activation_requests.sql`
   from the repository (GitHub → the file → **Raw** → copy all), paste it into the console and
   click **Execute**. Then run `SELECT name FROM sqlite_master WHERE type='table';` and confirm
   `activation_requests` is listed.
3. Pages project `dawatill-site` → **Settings** → **Bindings** (older dashboards: **Functions** →
   **D1 database bindings**) → **Add** → **D1 database**. Variable name **`DB`** (exactly, capitals).
   Database `dawatill-site-db`. **Save**. Add it for **Production**; repeat for **Preview** only if
   you want to test from preview deployments.
4. **Deployments** → on the latest production deployment **⋯** → **Retry deployment** (bindings
   apply to the next deployment).

**M3. E-mail the owner (Email Routing, verified address, notifier Worker)**

1. Left menu → **Domains** (or **Websites**) → **`dawatill.app`** → **Email** → **Email Routing**
   (may appear as **Email Service**). Click **Get started / Enable Email Routing** and accept the
   DNS records it offers to add (MX and TXT records). They coexist with the website.
2. **Destination addresses** → **Add destination address** → 🟡 `<owner's inbox>`: the owner's own
   private e-mail address (ask the owner; **never write it into the repository**). Cloudflare sends a
   verification e-mail: ask the owner to open it and click **Verify email address**. The status must
   show **Verified**.
   **Public address:** **Routing rules** → **Create address** → custom address `sales` (that is
   `sales@dawatill.app`, the address shown on the website) → action **Send to an email** →
   `<owner's inbox>` → **Save**. Visitors write to `sales@dawatill.app`; Cloudflare forwards it to the
   owner's inbox. The website itself never prints the address as plain text (scraper protection).
3. **Workers & Pages** → **Create application** → **Create Worker** (Hello World template). Name
   **`dawatill-notify`** → **Deploy** → **Edit code**. Select all, delete, and paste the whole of
   `apps/site/notifier/worker.js` from the repository. **Deploy**.
4. Worker `dawatill-notify` → **Settings** → **Bindings** → **Add** → **Email** (the `send_email`
   binding). Name **`EMAIL`**. Choose **Allowed destination addresses / destination address** and
   pick the verified `<owner's inbox>` (this makes it impossible for the Worker to mail anyone else).
   **Save/Deploy**. (If the dashboard's Email binding offers **no** destination restriction, skip that choice: the
   Worker then relies on `NOTIFY_TO` in step 5 plus the rule that Cloudflare only delivers to **verified**
   destination addresses, and on `workers.dev` and preview URLs being switched off.)
5. Same Worker → **Settings** → **Variables and Secrets** → **Add** → type **Text**:
   `NOTIFY_TO` = `<owner's inbox>` (the verified destination; this is where form submissions go);
   `NOTIFY_FROM` = `requests@dawatill.app`, the sender address on the domain (Email Sending requires
   the sender's domain to be onboarded in the same account: it is, from step 1; if the dashboard asks
   for the sender address to be created or verified, do it for `requests@dawatill.app`). **Deploy**.
6. Pages project `dawatill-site` → **Settings** → **Bindings** → **Add** → **Service binding**.
   Variable name **`NOTIFIER`**, Service **`dawatill-notify`**, Environment **production**. **Save**.
   Then **Retry deployment** as in M2 step 4.
7. Test (M10 step 4). If no e-mail arrives, the request is still in D1: see "Read the requests" below.

**M3b. Private R2 bucket for the pharmacy logos (the optional logo upload)**

1. **R2 object storage** → **Create bucket**. Name `dawatill-request-logos`. **Create bucket**.
2. **Leave it private**: do **not** add a custom domain, do **not** turn on the `r2.dev` public URL.
   (Logos are pharmacy branding supplied for a licence: the owner reads them in the dashboard.)
3. Pages project `dawatill-site` → **Settings** → **Bindings** → **Add** → **R2 bucket**. Variable
   name **`LOGOS`** (exactly), bucket `dawatill-request-logos`. **Save** (Production, and Preview if
   used), then **Retry deployment**.
4. Without this binding the form still works: the request is stored and the visitor is told their
   logo could not be kept and to send it on WhatsApp.
5. To fetch a logo later: R2 → `dawatill-request-logos` → **Objects** → the object whose name is the
   request reference (for example `DT-261202-K7QH`) → **Download**. (Small logos also arrive attached to the e-mail.)

**M4. Optional: Cloudflare Turnstile (spam check)**

Skip this at first: the hidden trap field and size limits already stop simple bots. Turn it on
if spam appears.

1. Left menu **Turnstile** → **Add widget**. Name `dawatill-site`. Hostnames: `dawatill.app`,
   `www.dawatill.app`, `dawatill-site.pages.dev`. Widget mode **Managed**. **Create**.
2. Copy the **Site key** (public) and the **Secret key**. Do **not** paste the secret anywhere except step 3.
3. Pages project `dawatill-site` → **Settings** → **Variables and Secrets** → **Add**:
   - Type **Text**, name `SITE_TURNSTILE_SITE_KEY`, value the **Site key** (this is baked into the page at build time);
   - Type **Secret**, name `TURNSTILE_SECRET`, value the **Secret key**.
   Add both to **Production** (and Preview if used). **Retry deployment** (the build adds the
   Turnstile script host to the page's Content-Security-Policy by itself).

**M5. The Windows installer download**

The installer is published **automatically** by the GitHub workflow "Publish public installer" into a
public R2 bucket behind `downloads.dawatill.app`; the website's Download button already points there.
Set it up once with the runbook "Public installer (downloads.dawatill.app)" below (P1 to P7), then come back.
(No manual upload is needed. The variables `SITE_DOWNLOAD_URL`, `SITE_DOWNLOAD_MANIFEST_URL`,
`SITE_DOWNLOAD_VERSION` and `SITE_DOWNLOAD_SIZE` exist only to override the defaults.)

**M6. Optional: the demo video**

Host the video file in the same R2 bucket (for example `https://downloads.dawatill.app/demo.mp4`)
or use a YouTube "no-cookie" embed. A poster picture must come from the site itself (put it under `apps/site/public/video/` and use `SITE_VIDEO_POSTER=/video/demo-poster.webp`): the page policy only allows pictures from its own address. Add `SITE_VIDEO_URL` (and for a file, optionally
`SITE_VIDEO_POSTER`) the same way as M5 step 5, then **Retry deployment**. A file plays directly
on the page; an embed loads only when a visitor presses play (nothing from YouTube is requested before that).
A file in the `apps/site/public/video/` folder of the repository works too (small files only).

**M7. Move the custom domains (order matters)**

A custom domain can belong to only one Pages project, so the old project must let go before the
new one takes it. Do these in order and **do not skip the checks**:

1. **Add `app.dawatill.app` to the `pharmacy` project first.** Project `pharmacy` → **Custom
   domains** → **Set up a custom domain** → `app.dawatill.app` → **Continue** → **Activate domain**.
   Wait until it shows **Active** (a few minutes; the certificate is issued free).
2. **Verify the app on the new address** (M10, "App checks"). Do not go on until they all pass.
   Also open `https://app.dawatill.app` and confirm it asks for a licence and has no red banner.
3. **Free the old name.** Project `pharmacy` → **Custom domains** → `dawatill.app` → **⋯ → Remove
   domain**. Do the same for `www.dawatill.app` if it is listed. Then **DNS** → **Records** for
   `dawatill.app` and delete the leftover `CNAME` records for `@` (`dawatill.app`) and `www` that
   point to `pharmacy.pages.dev` (or `dawatill.pages.dev`) if Cloudflare did not remove them. **Leave
   the `app` record and any MX/TXT records alone.** From here until step 4 finishes, `dawatill.app`
   shows nothing: do steps 3 and 4 in one sitting, a few minutes.
4. **Give the names to `dawatill-site`.** Project `dawatill-site` → **Custom domains** → **Set up a
   custom domain** → `dawatill.app` → **Continue** → **Activate domain**; then again for
   `www.dawatill.app`. Wait until both are **Active**.
5. **Send `www` to the main address.** Domain `dawatill.app` → **Rules** → **Redirect Rules** →
   **Create rule** (the "Redirect from WWW to root" template if offered). If
   Hostname **equals** `www.dawatill.app` then **Dynamic** redirect to
   `concat("https://dawatill.app", http.request.uri.path)`, status **301**, **Preserve query string**
   on. **Deploy**. (`_redirects` cannot match on host names, which is why this is done here.)
6. Check the zone setting from step 9 still reads **Caching → Configuration → Browser Cache TTL →
   Respect Existing Headers** (it applies to both names).
7. Run the **site checks** (M10). Open `https://dawatill.app` on a phone: it must show the
   marketing site, not an activation screen.

**M8. The owner's details on the site (already in the code; change them without a code change)**

`apps/site/site.config.mjs` already holds the owner's public contact details: WhatsApp
`wa.me/256755221543`, phone `0755 221 543`, e-mail `sales@dawatill.app` (forwarded by Email Routing,
M3). The footer shows "DawaTill" alone. To change any of them, or to add what is still empty (company
name, town, opening hours), add **Text** variables on `dawatill-site` (Production) and **Retry
deployment**: `SITE_COMPANY_NAME`, `SITE_COMPANY_LOCATION`, `SITE_WHATSAPP_NUMBER`, `SITE_PHONE`,
`SITE_PHONE_TEL`, `SITE_EMAIL`, `SITE_HOURS`. They are public details, not secrets. A value that is
empty hides its button or line and shows a friendly fallback: nothing wrong is ever shown.

**M9. Tell the owner: browser data does not move**

Anything saved in a browser at the **old** `dawatill.app` address (the web app's database, an
installed web app, a licence activated in that browser) **stays on that old address and does not
appear at `app.dawatill.app`**, because browsers keep data per address. Before step M7.3, anyone
who has used the web app at `dawatill.app` for real work should open **Backup** and save a backup,
then restore it at `app.dawatill.app`, and re-install the web app icon. The web copy at the new
address needs **its own activation** (a browser copy has its own device key). The Windows
installer is unaffected. Test or practice data at the old address can be discarded.

**M10. Verify**

From a computer with Node 22 and this repository (or ask the maintainer):

```bash
# App checks (both pass only once app.dawatill.app is Active)
node scripts/verify-deployed-headers.mjs https://app.dawatill.app --expect production
# Marketing site checks (pages, headers, immutable assets, real 404, form endpoint refuses bad requests)
node scripts/verify-deployed-headers.mjs https://dawatill.app --site
```

By eye:

1. `https://dawatill.app` shows the marketing site; the **Use it in your browser** button opens `https://app.dawatill.app`.
2. `https://www.dawatill.app/download/` redirects to `https://dawatill.app/download/`.
3. `https://dawatill.app/download/` shows the Windows button (or "coming soon" until M5 is done).
4. **Form test:** open `https://dawatill.app/activate/`, paste a real activation request code from
   a test copy of the app (activation screen → **Copy code**), fill in the details with the
   owner's own name and phone, tick the box, **Send**. A confirmation with a reference like
   `DT-YYMMDD-XXXX` must appear, and the owner receives an e-mail with that reference in the subject.
   A made-up code is refused with "damaged": that is correct.
   Repeat once with a small PNG picked as the logo: the e-mail has the picture attached and the object
   named like the reference is in the `dawatill-request-logos` bucket. A file renamed to `.png` that is
   not really a picture, or an SVG, is refused.
5. In a copy of the desktop app (or the browser app), on the activation screen press **Send
   activation request**: the system browser opens `https://dawatill.app/activate/` with the code already filled in.

**Read the requests** (D1 has no inbox; the owner reads them in the dashboard): **Storage &
databases → D1 → `dawatill-site-db` → Console**, run

```sql
SELECT reference, created_at, status, pharmacy_name, town, contact_name, phone, email, computers, notified
FROM activation_requests ORDER BY id DESC LIMIT 50;
```

and `SELECT request_code FROM activation_requests WHERE reference = 'DT-…';` to copy the code
for `dawa-licence sign-activation`. After issuing a licence, mark it:
`UPDATE activation_requests SET status = 'licensed' WHERE reference = 'DT-…';`.
Rows with `notified = 0` and a `notify_error` did not e-mail: check M3.

**"Powered by DawaTill".** Every build of the app (web, desktop, every pharmacy's branded installer)
shows "Powered by DawaTill · dawatill.app" on the sign-in and lock screens and in the footer, and
prints "Powered by DawaTill - dawatill.app" as the last line of the customer's receipt, by default.
Only a licence the vendor deliberately issued with `--no-attribution` hides it (QUESTIONS Q14); test and
demo builds always show it. (Nothing to do in Cloudflare.)

**Limits and costs.** The site is static files plus one small Function. D1, Pages Functions,
R2 (10 GB free, no egress fees) and e-mail to a verified address are on free plans at this
volume; check [Pages Functions pricing](https://developers.cloudflare.com/pages/functions/pricing/),
[D1](https://developers.cloudflare.com/d1/platform/pricing/), [R2](https://developers.cloudflare.com/r2/pricing/)
and [Email Service](https://developers.cloudflare.com/email-service/platform/pricing/) before relying on a number.
Sending to anyone other than a verified address needs the Workers Paid plan.

**If something goes wrong**

| What you see | Do this |
|---|---|
| Build log: `pnpm: command not found` / Node too old | Add `PNPM_VERSION` / `NODE_VERSION` (M1 step 4), retry. |
| Build log: `ERR_PNPM_OUTDATED_LOCKFILE` | Tell the maintainer; do not remove `--frozen-lockfile`. |
| `[site:check] FAILED` | The message names the problem (budget, inline script, missing file). Tell the maintainer; the previous site stays live. |
| Form says "Our form is not available right now" (503) | The `DB` binding is missing or its name is not exactly `DB`: M2 step 3, then retry deployment. |
| Form works but no e-mail, `notify_error` is set | M3: verify the destination address, the `EMAIL` binding on `dawatill-notify`, the `NOTIFY_TO` / `NOTIFY_FROM` variables, and the `NOTIFIER` service binding (then retry deployment). |
| Form says the logo "could not be kept" | The `LOGOS` binding is missing or misnamed (M3b), or R2 is unavailable. The request itself is saved; ask the visitor to send the logo on WhatsApp. |
| Form says "security check did not pass" | Turnstile secret and site key do not belong to the same widget, or the hostname is not listed on the widget (M4). |
| `dawatill.app` says the domain is already in use | It is still attached to `pharmacy` (M7 step 3). |
| `dawatill.app` still shows the app after M7 | Old CNAME record left in DNS, or the browser cached it: M7 step 3, then try a private window. |
| Browser blocks the video | The video host must be https; the build adds exactly that host to the page policy. Retry deployment after changing `SITE_VIDEO_URL`. |

## Public installer (downloads.dawatill.app)

> **RELEASE GATE.** Finish **P1 to P6 below BEFORE** the first merge to the default branch: that merge
> publishes the site (whose Download button points at `downloads.dawatill.app`) and also starts this workflow
> for the first time. With the bucket, domain, CORS and secrets in place, the first run (P7) fills the bucket.
> Until a release has been published the Download page hides its button and says the installer is not
> available (it never shows a dead link), but do not rely on that for a launch.

**What this is.** The workflow **Publish public installer** (`.github/workflows/publish-installer.yml`)
runs on every push to the default branch (`claude/nice-rubin-dz8yqk`) and on **Run workflow**. It builds
the **generic** (default brand) Windows installer that trusts the **real** licence public keys (the
repository variable `LICENCE_PUBLIC_KEYS`), so it can be activated with real licences, and uploads to the
R2 bucket `dawatill-downloads`:

| File | Cache | What it is |
|---|---|---|
| `DawaTill-Setup-<version>.exe` | 1 hour | that version of the installer |
| `DawaTill-Setup-latest.exe` | never cached | the same file; **the website's Download button** |
| `latest.json` | never cached | `{version, file, sha256, size, builtAt, commit}`; the Download page reads it to show the version, size, date and SHA-256 |

`latest.json` is uploaded **last**, so it never points at a file that is not there yet.

- **Only the default branch publishes.** The upload is a separate job that runs only for the default branch,
  inside the GitHub Environment `public-installer` (P6), whose secrets only that branch can read. A manual run
  from any other branch builds the installer and keeps it as a run artifact, but publishes **nothing**.
- **A published version is never silently replaced.** If `latest.json` on the download address already has this
  app version, the upload is skipped with a notice. To publish a new build, bump the version in all four places
  ([RUNBOOK §1.3](../pilot/RUNBOOK.md)) or start the run with **republish** ticked.
- The upload uses a **pinned** wrangler (a root devDependency, `pnpm-lock.yaml`) and runs in a job with no
  third-party actions and no code-signing certificate.
- It is **never** the throw-away-key smoke build: the job **fails** if `LICENCE_PUBLIC_KEYS` is empty
  or contains the test key. (The existing "Windows Desktop Build" workflow and its smoke test are unchanged.)
- Until the two secrets below exist, the job builds the installer, keeps it as a run artifact for 14 days,
  and **skips the upload with a warning** (the run stays green).
- **Branding model.** The public installer is **generic**: the pharmacy's name on screens and documents comes
  from its **licence**. A client-branded installer (with the client's logo and name in the window) is still built
  per client with the brand-pack flow of the other workflow ([RUNBOOK §1.3](../pilot/RUNBOOK.md)). Every build
  says "Powered by DawaTill".
- The installer is **unsigned** until the `WINDOWS_CERTIFICATE` secret exists; the Download page explains
  the SmartScreen "More info → Run anyway" step.

**Runbook for the desktop assistant** (the owner is signed in to Cloudflare and GitHub; **never ask the owner to
paste a token into chat, and never read or repeat a token's value**: it goes only from the Cloudflare screen into the GitHub secret box).

P1. **Create the bucket.** Cloudflare dashboard → **R2 object storage** → **Create bucket** → name
    `dawatill-downloads` → location automatic → **Create bucket**. (If the bucket was made earlier for M5, reuse it.)
P2. **Public address.** Bucket → **Settings** → **Custom Domains** → **Add** → `downloads.dawatill.app` →
    **Continue** → **Connect domain**; wait for **Active**. **Do not** switch on the `r2.dev` public URL.
P3. **CORS (so the Download page can read `latest.json`).** Bucket → **Settings** → **CORS Policy** → **Add CORS
    policy** → **JSON** tab → replace the contents with:

    ```json
    [
      {
        "AllowedOrigins": ["https://dawatill.app", "https://www.dawatill.app"],
        "AllowedMethods": ["GET", "HEAD"],
        "AllowedHeaders": ["*"],
        "MaxAgeSeconds": 3600
      }
    ]
    ```

    **Save**. (Without it the Download page cannot read `latest.json`: it then hides the Download button and says the installer is not available just now.)
P4. **Create the API token for wrangler.** Cloudflare dashboard → **Manage account**
    → **Account API tokens** (or profile → **API Tokens**) → **Create token** → **Create Custom Token**:
    - Token name: `github-publish-installer`;
    - Permissions: **Account** → **Workers R2 Storage** → **Edit**. **Nothing else.**
    - Account resources: **Include** → **only this account**. Add an expiry (for example 1 year) and set a reminder.
    - **Continue to summary** → **Create Token**. The value is shown **once**: leave the page open for P6.
    - *Be aware:* **Workers R2 Storage: Edit** is **broader than this job needs**: it can create and delete buckets,
      change bucket settings and read, write and list objects in **every** bucket of the account. Cloudflare's
      one-bucket "Object Read & Write" tokens (R2 → Manage API tokens) work with the S3-compatible API only. If a
      narrower token is wanted later, try the API permission group **Workers R2 Storage Bucket Item Write**
      (read, write and list objects) created through the API, and check that wrangler's `r2 object put` accepts it
      (not documented), or switch the upload step to the S3 API with a bucket-scoped token. The token is therefore
      kept in a GitHub Environment limited to the default branch (P6), expires after a year, and lives in no other place.
P5. **Find the account ID.** Cloudflare dashboard → **Workers & Pages** (overview) → **Account ID** is shown on the
    right (or the 32-character code in the dashboard address after `dash.cloudflare.com/`). Copy it (it is an identifier, not a secret).
P6. **Add both as secrets of a GitHub Environment limited to the default branch.**
    **Prerequisite:** GitHub only offers Environments for a **private** repository on a paid plan (GitHub Pro or an
    organisation plan); on GitHub Free the Environments page is not available for it. Without it the upload job finds no
    secrets, warns and publishes nothing (it fails safe). Choose: (a) upgrade to GitHub Pro (recommended), or (b) as a fallback
    add the two as ordinary **repository** secrets (Settings → Secrets and variables → Actions → New repository secret), knowing
    that a workflow edited on any branch could then read them; the default-branch rule in the workflow still stops an accidental
    publish, and the `public-installer` environment reference is harmless.
    GitHub → `EdwinK-UG/pharmacy` → **Settings** → **Environments** → if **`public-installer`** is already listed (GitHub creates it,
    empty, the first time the workflow runs) open it; otherwise **New environment** → name exactly **`public-installer`** → **Configure environment**:
    1. **Deployment branches and tags** → **Selected branches and tags** → **Add deployment branch or tag rule** →
       the default branch name (`claude/nice-rubin-dz8yqk`) → **Add rule**. (This is what stops a workflow edited on any
       other branch from reading the token.)
    2. **Environment secrets** → **Add environment secret**: Name `CLOUDFLARE_API_TOKEN`, Value = the token from P4
       (paste it **directly** from the Cloudflare page into this box) → **Add secret**.
    3. **Add environment secret**: Name `CLOUDFLARE_ACCOUNT_ID`, Value = the account ID from P5 → **Add secret**.
    Then close the Cloudflare token page. Do **not** add these two as ordinary repository secrets. Also check
    **Settings → Secrets and variables → Actions → Variables** has `LICENCE_PUBLIC_KEYS` (the vendor *public* key,
    RUNBOOK §1.2); without it the workflow refuses to build.
P7. **Run it once and verify.** GitHub → **Actions** → **Publish public installer** → **Run workflow** (branch: **the default
    branch**; any other branch only builds and publishes nothing) → wait (about 15 to 30 minutes). The run summary shows the published version and `latest.json`. Then:
    1. `https://downloads.dawatill.app/latest.json` opens in a browser and shows version, sha256, size.
    2. `https://downloads.dawatill.app/DawaTill-Setup-latest.exe` starts a download of about the size in `latest.json`.
    3. `https://dawatill.app/download/` shows **This release** (version, size, date, SHA-256) under the Download button.
       If the button is missing and it says "The installer is not available just now", recheck P3 (CORS), P2 (domain Active) and that the run really uploaded (`latest.json` opens in a browser).
    4. In PowerShell: `Get-FileHash DawaTill-Setup-latest.exe` equals the `sha256` in `latest.json`.
    5. Install it on a test PC: the first screen says "This computer is not activated yet" and a **real** licence activates it.

**If something goes wrong (installer)**

| What you see | Do this |
|---|---|
| Run fails at "Resolve the REAL licence public keys": `LICENCE_PUBLIC_KEYS is empty` | Set the repository variable (RUNBOOK §1.2). The workflow will not publish a build nobody can activate. |
| Run is green but the summary says "NOT published" (warning) | The two secrets are missing from the Environment `public-installer` (P6). Then **Run workflow** again. |
| Run is green, the upload job says "Not uploaded. Version ... is already published" | By design: bump the app version in all four places (RUNBOOK §1.3), or **Run workflow** with **republish** ticked. |
| The upload job is not there / skipped | The run is not on the default branch (by design), or the build job failed first. |
| Upload job waits or fails with "Branch ... is not allowed to deploy to public-installer" | The Environment's deployment branch rule (P6 step 1) names a different branch than the one running; fix the rule. |
| Upload step fails with 10000 / "Authentication error" | The token lacks **Workers R2 Storage: Edit**, expired, or is for another account: redo P4 and P6. |
| Upload step fails "bucket not found" | The bucket name must be exactly `dawatill-downloads` (P1), in the same account as the account ID. |
| `Installer ... does not carry the app version` | The version numbers disagree (`pnpm test:scripts` / `scripts/check-version-sync.mjs`); fix them together. |

## In-app updates (downloads.dawatill.app/updates)

**What this is.** From version 0.3.0 the desktop app can update itself (RUNBOOK §15): **More → Licence → Updates →
Check for updates → Update now**. It makes a backup first, downloads the new installer from the brand's own feed on
`downloads.dawatill.app`, **verifies its signature** against the update **public** key built into the app, installs it
and restarts. The owner's data, licence and settings are kept.

The workflow **Publish public installer** (the same one as above) now also builds **every brand pack** in `brand/`
(`default`, `titanium`, ...) and publishes each brand's update to its **own** feed in the same R2 bucket:

| File | Cache | What it is |
|---|---|---|
| `updates/<brand>/<version>/<brand>-<version>-x64-setup.exe` | never cached (so a republish can never pair a new signature with an old cached file) | the signed installer the feed points to |
| `updates/<brand>/latest.json` | never cached | the feed the app checks (Tauri static JSON: version, notes, signature, address) |

- **Per brand.** An installed Titanium app only asks `updates/titanium/latest.json`, so it only ever receives Titanium-branded
  builds that trust the real licence keys. The generic public installer asks `updates/default/latest.json`.
- **Signing happens in the Linux upload job only**, inside the Environment `public-installer`, with the **private** update key
  (`TAURI_SIGNING_PRIVATE_KEY`, password `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`). The Windows build job never sees it. Before
  anything is uploaded the job checks that the signature matches the **public** key in the repository
  (`apps/desktop/updater/pubkey.txt`); a wrong key is refused.
- **A published version is never replaced** unless the run is started with **republish**, and a feed **never moves back** to an older version.
- Until the secrets exist (U4), the update files are built and kept as run artifacts and the upload is **skipped with a warning**
  (the run stays green, the public installer upload is unaffected). Once releases are live, set the repository variable
  `RELEASES_LIVE=true`: a missing secret or public key then **fails** the run instead (docs/pilot/RUNBOOK.md §15.2).
- **Release gate.** The upload job needs the update and start-up test of the same commit (`desktop-update-test.yml`, called
  from this workflow) and a start-up check of each exact installer (matched by SHA-256). Without both, nothing is uploaded.
- Optional repository variable `UPDATE_BRANDS` (comma separated, for example `default,titanium`) limits which brands are built and published.
- A throw-away-key test (`.github/workflows/desktop-update-test.yml`, label `run-update-test` or **Run workflow**) installs version N,
  updates it to N+1 from a local feed and checks that the data survived and that an older version is refused. It uses no real keys.

**One-time steps for the owner** (U1 to U3 on your Mac, U4 to U6 with the desktop assistant; **never paste the private key
or its password into chat**).

U1. **Make the update key (once, on your Mac).** Open **Terminal**, go to the DawaTill repository folder, then run:

    pnpm install
    mkdir -p ~/dawa-vendor-keys
    pnpm --filter @dawa/desktop exec tauri signer generate -w ~/dawa-vendor-keys/update-signing.key

    It asks for a **password**: choose a long one and **do not leave it empty** (the publishing job refuses an empty password).
    Two files appear in the `dawa-vendor-keys` folder in your home folder:
    `update-signing.key` is the **PRIVATE** key (secret, never share) and `update-signing.key.pub` is the **PUBLIC** key (safe to share).
U2. **Back both up, with the licence key.** Copy the whole `dawa-vendor-keys` folder to the USB stick you keep with the licence signing
    key, and write the password with it (on paper, not in a file next to the key). If the private key or password is lost, installed apps
    can no longer be updated from inside; you would make a new key and carry one more installer to each till.
U3. **Put the PUBLIC key in the repository.** Open `update-signing.key.pub` in TextEdit and copy the single line. Give that line to your
    computer helper (it is public, so sharing it is fine) to save as `apps/desktop/updater/pubkey.txt` and merge. The build refuses
    anything that looks like a private key. Builds made after this carry the updater; builds before it do not.
U4. **Add the two secrets (desktop assistant).** GitHub → `EdwinK-UG/pharmacy` → **Settings** → **Environments** → **`public-installer`**
    (the same Environment as P6) → **Add environment secret**:
    1. Name `TAURI_SIGNING_PRIVATE_KEY`, Value = the **whole content** of `update-signing.key` (open it in TextEdit, select all, copy,
       paste straight into the box) → **Add secret**.
    2. Name `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, Value = the password from U1 → **Add secret**.
U5. **Run it and check.** GitHub → **Actions** → **Publish public installer** → **Run workflow** (default branch; tick **republish** only if
    this app version is already published). When it is green, open
    `https://downloads.dawatill.app/updates/default/latest.json` and `https://downloads.dawatill.app/updates/titanium/latest.json`:
    each shows a version, notes and a long `signature`.
U6. **First time at each pharmacy.** Install one build that contains the updater by hand (RUNBOOK §15.2). After that, updates come from
    inside the app.

| What you see | Do this |
|---|---|
| Run is green but the summary says "In-app updates: not published (no TAURI_SIGNING_PRIVATE_KEY yet)" | Do U4, then **Run workflow** again |
| "...pubkey.txt is empty" warning | Do U3 first: the apps built in that run have no updater |
| Error: "The update signing key in the GitHub environment is NOT the key whose public half is in ... pubkey.txt" | The secret in U4 is from a different key pair than the public key in U3. Paste the right private key, or replace `pubkey.txt` with the matching `.pub` |
| Error: "TAURI_SIGNING_PRIVATE_KEY_PASSWORD is empty" | Add the password secret (U4 step 2). The key must have a password |
| "`<brand>` `<version>` not uploaded. ... already published" | By design. Raise the version, or run with **republish** ticked |
| "...is already published and is NEWER than this build; a feed never goes back" | By design: a feed never moves back. Raise the version above the published one |
| In the app: "The update did not pass the safety check" | The app's public key differs from the key that signed the file. Rebuild and install one installer with the right `pubkey.txt` (U3, U6) |

## Invoice Reader test address (invoice-staging.dawatill.app)

**What it is.** A **separate** Pages project that serves the standalone Invoice Reader
(`apps/invoice-reader`, ADR-036) at a test address, built from `dev/phase-1` as a **staging** (TEST)
build, next to `staging.dawatill.app`. It is the only place the Invoice Reader is published for now:
the planned live address (`invoice.dawatill.app`) is not set up, and the build **refuses** to make a
production build. Both addresses live in one file, `apps/invoice-reader/src/config.ts`.

**Until this project exists nothing is built or deployed**: there is no GitHub workflow for it, and
the main `pharmacy` and `dawatill-staging` projects are not touched.

**What to create (names only; no value here is secret):**

1. **Workers & Pages → Create → Pages → Connect to Git**, repository `EdwinK-UG/pharmacy` (as in
   step 1), with:

   | Field | Value |
   |---|---|
   | **Project name** | `dawatill-invoice-staging` |
   | **Production branch** | `dev/phase-1` |
   | **Framework preset** | **None** |
   | **Build command** | `pnpm install --frozen-lockfile && pnpm cf:build:reader` |
   | **Build output directory** | `apps/invoice-reader/dist` |
   | **Root directory** | leave **empty** |

2. **Variables**, in **both** lists: `NODE_VERSION` = `22` and `PNPM_VERSION` = `12.21.0`. Optional:
   the encrypted `DAWA_OCR_RELEASE_TOKEN` from step 4. **Nothing else.** Do **not** add `DAWA_ENV`,
   `DAWA_PRODUCTION_BRANCH` or `LICENCE_PUBLIC_KEYS` (the build stops if it finds them).
3. **Settings → Builds → Branch control → Preview branches: None**, so each push builds once.
4. **Custom domains** → `invoice-staging.dawatill.app` (Cloudflare adds the DNS record itself when
   `dawatill.app` is on the same account).
5. Optional: keep it private with **Zero Trust → Access → Applications → Self-hosted**, domain
   `invoice-staging.dawatill.app`, policy **Allow → Emails**, as for staging.

Nothing more is needed for the reader to work: without a licence it reads photos on the device;
with a TEST licence it sends cloud reads to the staging cloud reader (C5), which already accepts any
web address. The free cloud reader below is optional and **off** until it is set up.

### Free cloud reader (Gemini, DeepSeek), off by default

The build also puts a small server part on the site (`_worker.js`, from
`apps/cloud-reader/src/free-reader/`, with a `_routes.json` that sends only `/api/cloud-read/*` to it;
every other file is served as before). When it is turned on, the Photos screen shows **Read in the
cloud** with a notice saying who the photos go to. When both Gemini and DeepSeek are set up, the
person picks one (**Read with: Gemini / DeepSeek**); the pick is remembered on that device, and the
notice follows it. Nothing is sent until the person presses the button. The
answer goes through the same checks as a read on the device (an unknown pack size still blocks the
export). Reading on the device stays free and is always offered. The reader inside DawaTill before
activation never shows the button.

Until **all three** of the flag, at least one key and the D1 database are set, it answers "not
available" and the app shows no button. Each reader is offered only while its own key is set.

**What to create** (in the `dawatill-invoice-staging` project; names only, no value goes in the repo):

1. **Storage & Databases → D1 → Create database**, name `dawatill-invoice-reader-usage`. Then in the
   Pages project **Settings → Bindings → Add → D1 database**: variable name `READER_DB`, that
   database. Nothing needs to be typed into it: the reader makes its one table
   (`free_reader_usage`) itself on first use. It holds page counts only (per day for the site, per
   day for each visitor, per minute for the site), each removed after 2 days at most. A visitor is
   counted under a keyed one-way hash of the day and the address, never the address itself; an IPv6
   visitor by the /64 block of the address (one home or office network). Each limit is checked and
   counted in one step, so reads sent at the same moment cannot pass a limit between them.
2. **Settings → Variables and Secrets**, production list:

   | Type | Name | Value |
   |---|---|---|
   | **Secret** | `GEMINI_API_KEY` | the Gemini API key from Google AI Studio. **Type Secret** (encrypted, cannot be read back). Never in the repo, a chat or a build variable. |
   | Plain | `FREE_CLOUD_READER` | `on` to turn it on. Remove it (or anything else) to turn it off. |
   | Plain | `GEMINI_MODEL` | optional; default `gemini-4-hydrogen`. Must be a model the key can use. |
   | Plain | `GEMINI_TIER` | optional; default `free`. Set `paid` with a key on a billed project: the notice then no longer says Google may use the photos. |
   | Plain | `GEMINI_THINKING_LEVEL` | optional; default `LOW`. How long the model thinks before it answers: `MINIMAL`, `LOW`, `MEDIUM`, `HIGH`, or `default` to leave it to the model. A long think is slow and uses the output budget, and reading a table needs little of it. Not every model takes every level: Google then answers 400 and the log shows it. |
   | **Secret** | `DEEPSEEK_API_KEY` | optional; the DeepSeek API key (platform.deepseek.com → API keys). **Type Secret**. Set it to offer DeepSeek beside Gemini; remove it to stop offering DeepSeek. DeepSeek is paid from the account's balance: when it runs out, the person sees "its account has no credit left". |
   | Plain | `DEEPSEEK_MODEL` | optional; default `deepseek-flash` (DeepSeek's model that reads images). |
   | Plain | `DEEPSEEK_REASONING` | optional; default `none` (thinking off: DeepSeek thinks hard by default, and reading a table needs little of it). `low`, `high`, `max`, or `default` to leave it to DeepSeek. |
   | Plain | `FREE_CLOUD_DAILY_PAGES` | optional; pages per day for the whole site. Default `50`, kept under the free tier's daily limit. |
   | Plain | `FREE_CLOUD_VISITOR_DAILY_PAGES` | optional; pages per day for one visitor. Default `5`. |
   | Plain | `FREE_CLOUD_VISITOR_DAILY_TRIES` | optional; pages one visitor may send to the model per day, whether they worked or not. Default twice `FREE_CLOUD_VISITOR_DAILY_PAGES` (`10`). |
   | Plain | `FREE_CLOUD_PAGES_PER_MINUTE` | optional; pages per minute for the whole site. Default `4`, under the free tier's per-minute limit. |

   The most pages in one read is the smallest of the per-visitor limits, the per-minute limit and
   8, so a read the app offers is never larger than a limit allows (with the defaults: 4 pages).
   Every limit counts Gemini and DeepSeek pages together: a visitor's 5 pages a day are 5 pages in
   all, whichever reader they pick.

3. **Deployments → Retry deployment** (variables and bindings take effect on the next build).

**DeepSeek.** The notice says only that the photos go to DeepSeek to be read: DeepSeek's API
documents say nothing either way about what it does with them, so the app claims nothing. Each image
is billed as up to 1024 tokens of input, with the text.

**Free tier.** On Google's free tier, Google may use what is sent to improve its products, so the
notice says so. The free tier allows only a few requests a minute and a day: the reader reads one page
at a time, never retries, and when Google says "too many requests" it tells the person to try later or
read on the device. A page that gave the visitor nothing is not counted against the visitor's pages
read. It still counts against the visitor's pages tried and the whole site when the model ran on it (a
cut-off, empty or late answer may have used the key's allowance at Google), so one visitor whose pages
keep failing stops at their pages tried. A page Google refused does not count anywhere.

**Moving to a paid key** is a settings change only. **First**, in Google Cloud Console, open the
billed project's **APIs & Services → Generative Language API → Quotas** and set a daily limit on
requests per day (for example a little above `FREE_CLOUD_DAILY_PAGES`). That is a second limit,
on Google's side, so a mistake in these settings can never run up a large bill. Then replace the
`GEMINI_API_KEY` secret with a key from that project, set `GEMINI_TIER` = `paid`, raise the page
limits if wanted, and retry the deployment. Changing the key also starts every visitor's count for
the day again (the key is part of the visitor hash; the DeepSeek key is used instead only when there
is no Gemini key).

**Logs** (Pages project → Functions → Real-time logs, or `npx wrangler pages deployment tail
--project-name dawatill-invoice-staging`) show one line per read: pages, pages read, seconds, reader (`gemini` or `deepseek`), model,
thinking level, tokens in and out, and for each failed page why (`failed`). Never a photo, a word of
the invoice, an address or the key.

| `failed[].reason` | What it means | What to do |
|---|---|---|
| `api_400` with `apiError.code` `API_KEY_INVALID`, `api_401`, `api_403` | The service did not accept the key (the person sees "its key was not accepted"). | Make a new key (Google AI Studio, or DeepSeek's platform) and replace `GEMINI_API_KEY` or `DEEPSEEK_API_KEY`, then retry the deployment. |
| `api_402` (DeepSeek) | The DeepSeek account has no balance left (the person sees "its account has no credit left"). | Top up the balance on DeepSeek's platform, or remove `DEEPSEEK_API_KEY`. |
| `api_404`, or `api_400` with `apiError.message` "Model Not Exist" | The service does not know the model (the person sees "the model it asked for is not known"). | Check `GEMINI_MODEL` or `DEEPSEEK_MODEL` against the service's model list. |
| `api_400` otherwise | Google refused the request; `apiError.message` says why (for example a thinking level the model does not take, or a country Google does not serve). | Act on the message; for a thinking level, set `GEMINI_THINKING_LEVEL` to `default`. |
| `api_429` | Google's own per-minute or per-day limit for the key. | Wait, or lower the page limits. |
| `timeout` | No answer within about 42 seconds. | Lower `GEMINI_THINKING_LEVEL` or `DEEPSEEK_REASONING`, or try a faster model. |
| `max_tokens` (`finish` `MAX_TOKENS`, or `length` for DeepSeek) | The answer was cut off; `outputTokens` shows how many were used, thinking included. | Lower `GEMINI_THINKING_LEVEL`, or raise `FREE_CLOUD_MAX_TOKENS`. |
| `no_text`, `unparsable` (`chars` = length of the answer) | The service answered, but not with an invoice the reader can use. | Try once more; if it repeats, note the model and the `finish` word. |

**Check it:** open `https://invoice-staging.dawatill.app/api/cloud-read/status`. Off: `"enabled":false`.
On: `"enabled":true`, then the Photos screen shows **Read in the cloud**. `"providers"` lists the
readers that are set up, for example `[{"id":"gemini","tier":"free"},{"id":"deepseek"}]`.

**Check it, once, in Chrome (computer or Android phone):**

1. Open `https://invoice-staging.dawatill.app`. The title says **TEST**.
2. Chrome offers **Install** (the install icon in the address bar, or **⋮ → Install app**).
3. While online, read one invoice photo. This keeps the photo-reading files on the device.
4. Turn the internet off, open the installed app: it opens, and reading a photo still works.

**How much a first visit downloads** is printed by `pnpm --filter @dawa/invoice-reader check:dist`
(and in the Pages build log): the app itself on the first visit, then the photo-reading files the
first time an invoice is read on that device.

## Demo site (demo.dawatill.app)

**What it is.** A **third** Pages project, `dawatill-demo`, serving a **DEMO build** of the app at
`https://demo.dawatill.app`. It is for the public "Try the demo" button on the marketing site and for
recording the marketing video. Visitors get a working pharmacy with sample data and nothing to install.

| Project | Address | Build | Licences it accepts |
|---|---|---|---|
| `pharmacy` | `app.dawatill.app` | production | real vendor licences only |
| `dawatill-site` | `dawatill.app` | the marketing site | n/a |
| `dawatill-demo` (new) | `demo.dawatill.app` | **DEMO** (`DAWA_ENV=demo`) | the built-in test licence only, named **"Demo Pharmacy, Kampala"** |

**What a demo build is (and is not).**

- It reuses the test-licence path (ADR-016) but says **DEMO**, not TEST: a calm amber strip on **every
  screen** ("DEMO · Sample data, not for real use", with a **Reset demo** button), and **every printed
  document, label, invoice, report and export** carries `DEMO, NOT A REAL RECEIPT`.
- The sample data (real NDA product names, practice prices, stock and sales) **loads by itself** the
  first time a visitor signs in. The owner sign-in form and the agreement name are pre-filled so a
  visitor is in the app in two clicks.
- **All data stays in the visitor's browser.** **Reset demo** erases that browser's data for the demo
  address and starts again. Nothing is sent to us.
- It can **never** become the real app:
  1. **Build-time refusals** (`scripts/build-env.mjs`, mirrors the production/staging ones): the demo is
     chosen **only** by `DAWA_ENV=demo` (never from a branch name); the build **stops** if any real
     licence key (`LICENCE_PUBLIC_KEYS`, `VITE_LICENCE_PUBKEYS`) is set, and on Cloudflare also if
     `DAWA_PRODUCTION_BRANCH` is set. It trusts only the built-in test key.
  2. **Run-time guard** (`apps/web/src/demo/host-guard.ts`): a demo build **refuses to start** on
     `dawatill.app`, `www.dawatill.app` or `app.dawatill.app`, and every other build (production,
     staging, preview) refuses to start on `demo.dawatill.app`. So even a wrongly deployed file cannot work as the other one.
  3. **Deploy-time check** (`node scripts/check-dist-no-external-urls.mjs --deploy --expect demo`,
     run by `pnpm cf:build`): a **production** build must contain none of the demo code (banner, stamp,
     "Demo Pharmacy, Kampala", the reset machinery); a demo build must say `"env": "demo"`.

**Runbook for the desktop assistant** (same style as the marketing-site runbook above).

D1. **Create the `dawatill-demo` Pages project.** Workers & Pages → **Create application** → "Continue to
    Pages" → **Import an existing Git repository** → `EdwinK-UG/pharmacy` → **Begin setup**:

    | Field | Value |
    |---|---|
    | Project name | `dawatill-demo` |
    | Production branch | the repository's **default branch** (the same one `pharmacy` uses) |
    | Framework preset | **None** |
    | Build command | `pnpm install --frozen-lockfile && pnpm cf:build` |
    | Build output directory | `apps/web/dist` |
    | Root directory | leave **empty** (the repository root) |

D2. **Variables** (Settings → Variables and secrets; **Production and Preview**): add **only**
    `NODE_VERSION` = `22`, `PNPM_VERSION` = `12.21.0` and **`DAWA_ENV` = `demo`**.
    **Do NOT add** `LICENCE_PUBLIC_KEYS`, `VITE_LICENCE_PUBKEYS` or `DAWA_PRODUCTION_BRANCH` to this
    project, not even to its Production list: the demo never holds the real key, and the build refuses to run if it does.
D3. **Save and Deploy.** The log must show a line like `[dawa-build] environment: demo (demo · <branch> · <sha>), TEST licence mode, DEMO`
    and `[check-dist] deployment OK: environment demo`. If it says `environment: production` (with the warning "No LICENCE_PUBLIC_KEYS"),
    `DAWA_ENV=demo` is missing (D2): the build quietly made a PRODUCTION build, which then refuses to run on `demo.dawatill.app`. Fix D2 and retry.
D4. Settings → **Builds → Branch control** → Preview branches: **None** (one build per push).
D5. **Custom domain:** project `dawatill-demo` → **Custom domains** → **Set up a custom domain** →
    `demo.dawatill.app` → **Activate domain**; wait for **Active**. The zone's **Browser Cache TTL** stays
    **Respect Existing Headers** (step 9). Never attach `dawatill.app` or `app.dawatill.app` to this project.
D6. **Verify:**

    ```bash
    node scripts/verify-deployed-headers.mjs https://demo.dawatill.app --expect demo
    ```

    By eye: open `https://demo.dawatill.app/dawa-build.json` (`"env": "demo"`, `"demo": true`); the amber
    DEMO strip is at the top of every screen; after "I agree" and the pre-filled owner form the sample data
    loads by itself; a sale's receipt says `DEMO, NOT A REAL RECEIPT`; **Reset demo** returns to the first screen.
    Opening the **same file** on `app.dawatill.app` or `dawatill.app` is impossible (the page says it cannot run there).
D7. **Show it on the website:** project `dawatill-site` → Settings → Variables and secrets → add (Text,
    Production) `SITE_DEMO_URL` = `https://demo.dawatill.app` → **Retry deployment**. The **Try the demo**
    buttons then appear (they are hidden while the variable is unset).
D8. Optional, to record the marketing video: use a desktop browser at `https://demo.dawatill.app` in a
    private window (a fresh, empty demo every time); press **Reset demo** between takes.

**If something goes wrong (demo)**

| What you see | Do this |
|---|---|
| Build log: `A DEMO build must never hold real licence keys` | Delete `LICENCE_PUBLIC_KEYS` / `VITE_LICENCE_PUBKEYS` from `dawatill-demo` (both lists). If this is the real `pharmacy` project, delete `DAWA_ENV=demo` from it instead. |
| Build log: `DAWA_ENV=demo but DAWA_PRODUCTION_BRANCH is set` | Delete `DAWA_PRODUCTION_BRANCH` from `dawatill-demo`; it belongs to the real app project only. |
| The page says "This page cannot run here" | A build is on the wrong address. A demo build must only be on `demo.dawatill.app`; the real app never on it. Check which project the custom domain is attached to. |
| Build log says `environment: production`, and `demo.dawatill.app` says "This page cannot run here" | `DAWA_ENV=demo` is missing (or misspelt) in `dawatill-demo`, so a production build was made: add it (D2), in **both** lists, then **Retry deployment**. |
| "The demo data could not be loaded" | Press **Try again**; if it repeats, **Reset demo** and reload. The browser may be in a private window with storage blocked. |

## Cloud reader (reader.dawatill.app)

**What this is.** A small Cloudflare **Worker** (`apps/cloud-reader`) that reads a photo of an
invoice or of a medicine pack for the app (cloud reading, [ADR-022](../adr/022-cloud-reading-and-batch-merge.md)).
It checks the pharmacy's licence, calls the AI model with **your** model key, and sends back the
batch, expiry, lines and prices. **The model key lives only in this Worker, as a secret you type into
the dashboard.** It is never in GitHub, never in an installer, never in the web app, and nobody
(including Claude) needs to see it. Until the Worker is deployed the app still works: every cloud
read falls back to reading on the computer, and says so.

There are **two** Workers, like the two kinds of app build: **production**
(`reader.dawatill.app`, accepts only real licences) and **staging**
(`reader-staging.dawatill.app`, for the test builds; it accepts the public test licence, so it must
be small and never hold anything but a low-limit key). Do production first.

You need an **Anthropic API key** (from <https://console.anthropic.com>, **API keys** → **Create
key**; set a monthly **spend limit** on the account first). The price is per photo read: pack photos
use the small, cheap model and invoices the larger one, so cost scales with how many photos are read.
The free trial allowance and the limits below keep a mistake from running up a bill.

### C1. Create the usage counter (KV)

1. **Workers & Pages** → **KV** → **Create a namespace** → name it `dawatill-reader-usage`
   (staging: `dawatill-reader-usage-staging`).
2. The production namespace's **ID** (not a secret) is written in `apps/cloud-reader/wrangler.toml`
   (`[[kv_namespaces]]`). If you ever create a new namespace, put its ID there: a deploy replaces the
   Worker's bindings with what that file declares.

### C2. Create the Worker from GitHub (production)

1. **Workers & Pages** → **Create application** → **Import a repository** (Workers, not Pages) →
   `EdwinK-UG/pharmacy` → **Next**.
2. **Project name:** `dawatill-cloud-reader`. **Production branch:** `claude/nice-rubin-dz8yqk`.
   **Root directory:** leave empty (the repository root: the Worker uses the licence code in
   `packages/`).
3. **Build command:** `pnpm install --frozen-lockfile && pnpm cloud-reader:build`
   **Deploy command:** `npx wrangler deploy --config apps/cloud-reader/wrangler.toml`
   Keep the build command: it must run **before** `wrangler deploy`, because it checks the bundle
   and the settings in `wrangler.toml` (the bindings and limits) and stops a deploy that is
   missing one. A bare `wrangler deploy` skips those checks.
4. **Build variables** (this screen): `NODE_VERSION` = `22`, `PNPM_VERSION` = `12.21.0`.
5. **Save and deploy.** The first build may need a **Retry** after step C3.
6. **Settings** → **Build** → **Branch control**: turn **off** builds for non-production branches
   (pull requests do not need a reader of their own; without `--config` those builds fail).

> If the dashboard's Workers Git integration differs from this (it changes often), the maintainer
> can deploy from a computer logged in to your Cloudflare account instead:
> `pnpm install --frozen-lockfile && pnpm cloud-reader:build && pnpm exec wrangler deploy --config apps/cloud-reader/wrangler.toml`.

### C3. Set the variables and the secret (dashboard only)

Open the Worker → **Settings** → **Variables and Secrets** → **Add**:

| Type | Name | Value |
|---|---|---|
| **Secret** | `ANTHROPIC_API_KEY` | your Anthropic API key. **Type Secret**, so it is encrypted and cannot be read back. Used when `MODEL_PROVIDER` is `anthropic`. |
| **Secret** | `AWS_BEARER_TOKEN_BEDROCK` | only when `MODEL_PROVIDER` is `bedrock`: an Amazon Bedrock API key (C3a). **Type Secret**. |
| (in `wrangler.toml`) | `MODEL_PROVIDER`, `BEDROCK_REGION`, `BEDROCK_MODEL_PREFIX` | who runs the model: `anthropic` (Anthropic's API) or `bedrock` (Claude on Amazon Bedrock, C3a). Production is `anthropic`; staging is `bedrock` in `eu-west-1` with the `global.anthropic.` inference profiles. |
| **Secret** | `GEMINI_API_KEY` | only when `MODEL_PROVIDER` is `gemini` (Google's Gemini API; the model variables must then name Gemini models). **Type Secret**. Not used by production or staging today. |
| **Secret** (or Text) | `LICENCE_PUBLIC_KEYS` | the vendor **public** key (the same 64 characters as the GitHub variable `LICENCE_PUBLIC_KEYS`; several separated by commas). Never the secret signing key. It is not secret, but adding it as Secret guarantees a deploy never removes it. |
| (in `wrangler.toml`) | `PACK_MODEL`, `INVOICE_MODEL`, `RX_MODEL` | leave unset: the defaults are `claude-haiku-5-5` for packs and `claude-sonnet-5-5` for invoices and prescriptions (ADR-024). Never use an older model. |
| (in `wrangler.toml`) | `INVOICE_FORMAT`, `INVOICE_THINKING` | `compact` and `adaptive` (chosen after the A/B exam, ADR-022 "Invoice reply format"). `json` is the old reply and can be set back at any time. Leave `INVOICE_THINKING` at `adaptive`: `disabled` saved nothing and read expiry dates worse. Re-run `node scripts/reader-ab-eval.mjs` (header: usage) before changing either. |
| (in `wrangler.toml`) | `TRIAL_INVOICES_PER_MONTH`, `TRIAL_PACKS_PER_MONTH` | free reads per licence per month for licences **without** DawaTill Plus. Default 20 and 100. `0` turns the free trial off. |
| (in `wrangler.toml`) | `RATE_LIMIT_PER_MINUTE`, `DAILY_CEILING_PER_LICENCE`, `TRIAL_GLOBAL_DAILY_CAP` | defaults 20, 600, 300. |

The limits and models in the last three rows are declared under `[vars]` in
`apps/cloud-reader/wrangler.toml`, and **every deploy resets them to those values**: change them
there, not in the dashboard.

The **`USAGE`** KV binding to `dawatill-reader-usage` comes from `wrangler.toml` (C1), so a deploy
adds it; check it under **Settings** → **Bindings**. **Without it every read fails with "not set up"** (on purpose: an uncounted
free trial would be unlimited). Do not set `ALLOW_TEST_LICENCE` on this Worker.

### C3a. Claude on Amazon Bedrock instead of Anthropic's API (optional)

The same models (Sonnet 5.5 for invoices and prescriptions, Haiku 5.5 for packs) can run on
Amazon Bedrock, billed to your AWS account (AWS Activate credits can pay for it). The Worker calls
Bedrock's Anthropic endpoint (`https://bedrock-runtime.<region>.amazonaws.com/anthropic`) with the
same request as before, so reads, limits and the logs work the same. Set it up once:

1. **AWS console → Amazon Bedrock**, region **Europe (Ireland) eu-west-1**. Open the playground and
   run one short test prompt with **Claude Sonnet 5.5**, then one with **Claude Haiku 5.5**, signed
   in as an administrator. The first use may ask you to fill in Anthropic's use-case form and
   subscribes your account to the model in AWS Marketplace: accepting those terms is yours to do.
2. **Bedrock → API keys → Long-term API keys → Generate**. Give it an expiry (for example 90 days)
   and copy it straight into step 4, never into a chat or a file. AWS creates an IAM user for it
   with the broad `AmazonBedrockLimitedAccess` policy.
3. **Narrow that user**: open it in IAM (the key's page links to it) → **Permissions**: remove
   `AmazonBedrockLimitedAccess` and add this inline policy, with your 12-digit account id in place
   of `ACCOUNT_ID`:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Sid": "UseApiKey", "Effect": "Allow", "Action": "bedrock:CallWithBearerToken", "Resource": "*" },
       {
         "Sid": "ReaderProfiles",
         "Effect": "Allow",
         "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
         "Resource": [
           "arn:aws:bedrock:eu-west-1:ACCOUNT_ID:inference-profile/global.anthropic.claude-sonnet-5-5",
           "arn:aws:bedrock:eu-west-1:ACCOUNT_ID:inference-profile/global.anthropic.claude-haiku-5-5"
         ]
       },
       {
         "Sid": "ModelsBehindTheProfiles",
         "Effect": "Allow",
         "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
         "Resource": [
           "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5-5",
           "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-5-5",
           "arn:aws:bedrock:::foundation-model/anthropic.claude-sonnet-5-5",
           "arn:aws:bedrock:::foundation-model/anthropic.claude-haiku-5-5"
         ],
         "Condition": {
           "StringLike": {
             "bedrock:InferenceProfileArn": "arn:aws:bedrock:eu-west-1:ACCOUNT_ID:inference-profile/global.anthropic.*"
           }
         }
       }
     ]
   }
   ```

4. **Cloudflare → the Worker → Settings → Variables and Secrets → Add → Secret** named
   `AWS_BEARER_TOKEN_BEDROCK`, value: the key from step 2. (Not under the build settings.)
5. `MODEL_PROVIDER = "bedrock"` in that Worker's `[vars]` section of `wrangler.toml` (staging
   already has it), then deploy and read one invoice. If it fails, the Worker log line shows
   `provider: "bedrock"` and the service's own error type (for example `AccessDeniedException`).
6. Optional but wise: **AWS Billing → Budgets** with an email alert at a small monthly amount.

Without the secret, or with a malformed `BEDROCK_REGION` or `BEDROCK_MODEL_PREFIX`, every read
fails with "not set up"; the Worker never falls back to the Anthropic key. When the key expires,
generate a new one and replace the secret. `BEDROCK_MODEL_PREFIX = "eu.anthropic."` keeps the work
inside the EU (10% dearer; use an EU region and change the policy's profile names to match).

### C4. Give it its address

`reader.dawatill.app` is declared in `wrangler.toml` (`[[routes]]`, `custom_domain = true`), so a
deploy attaches it; if it is missing, add it in Worker → **Settings** → **Domains & Routes** →
**Add** → **Custom domain**. Cloudflare creates the DNS record and the certificate. Open
`https://reader.dawatill.app/health` in a browser: it answers `{"ok":true,...}`.

### C5. Staging Worker (for TEST builds)

Repeat C1 to C3 (C4 is automatic: the staging domain comes from `[env.staging]`) with: Worker name
`dawatill-cloud-reader-staging`, branch `dev/phase-1`, the same **build command** (it runs before
the deploy, as in C2), and the
**deploy command** `npx wrangler deploy --config apps/cloud-reader/wrangler.toml --env staging`.
The `[env.staging]` section of `wrangler.toml` sets the name, the domain
`reader-staging.dawatill.app` and the staging limits; it never touches the production namespace or
address. Put the ID of `dawatill-reader-usage-staging` in its `kv_namespaces` line (until then,
staging reads fail with "not set up"). Differences in C3:

- `ALLOW_TEST_LICENCE` = `true` is already set by `[env.staging.vars]` (only there);
- `LICENCE_PUBLIC_KEYS`: the same real key is fine (the test key is built into the code);
- staging runs on **Amazon Bedrock** (`MODEL_PROVIDER = "bedrock"` in `[env.staging.vars]`): set
  the secret `AWS_BEARER_TOKEN_BEDROCK` as in C3a, and an AWS budget alert. To go back to
  Anthropic's API there, set `MODEL_PROVIDER = "anthropic"` and use the key below;
- **use a separate key with a small spend limit.** The test licence's signing key is
  public, so assume anyone could try this Worker. It accepts a test-key licence only if its id is
  the one fixed test licence id (`lic_TESTBUILD0001`), and that licence **never counts as paid**: it
  always takes the free allowance, shared by every test build, under the global daily cap. A licence
  with any other id, signed with the test key, is refused. The allowance, the global cap and the
  spend limit together are the brake;
- `TRIAL_INVOICES_PER_MONTH` = `10`, `TRIAL_PACKS_PER_MONTH` = `30` (set in `[env.staging.vars]`).

TEST builds (staging and preview) already call `reader-staging.dawatill.app`; production and the
desktop installer call `reader.dawatill.app`. To point a web build somewhere else (for example a
Worker preview address) set `VITE_CLOUD_READER_URL` in that Pages project.

### C5a. The phone link's Durable Object (nothing to do)

The **phone link** ([ADR-023](../adr/023-phone-link.md)) is part of the same Worker. It uses one
**Durable Object** class, `LinkSession`, to hold a photo or barcode for a moment between a phone and
the computer. **You do not create it.** The Durable Object binding (`LINKS`) and its migration
(`new_sqlite_classes = ["LinkSession"]`) are declared in `apps/cloud-reader/wrangler.toml`, for
production **and** under `[env.staging]`, so the normal deploy (C2 and C5) creates the class. There is
no dashboard step, no extra variable and no extra secret. SQLite-backed Durable Objects are available
on the free plan.

- After the first deploy, **Workers & Pages → your Worker → Bindings** shows `LINKS` as a Durable
  Object. If it is missing the deploy used an old `wrangler.toml`: redeploy from the branch.
- **Staging** has its own, separate Durable Objects (a link made on a TEST build never reaches
  production). Staging needs no new Durable Object step: the `[env.staging]` section already declares
  the same binding and migration. A link on staging works only with the public test licence (the same
  rule as reading). **It also needs the staging usage counter (C5):** until the ID of
  `dawatill-reader-usage-staging` is filled in (`kv_namespaces = []`), creating a link on staging fails
  closed, exactly like a cloud read ("not set up"), because the licence check counts proofs in KV.
- Never edit the migration tag (`v1-phone-link`) once it has been deployed; a later change to the
  class needs a new migration entry (a new tag).
- Photos and barcodes are scrambled on the phone and only opened on the computer; the Worker cannot
  read them, deletes each one when the computer has taken it, and in any case after 15 minutes. A
  link ends after 12 hours or when the computer chooses **Disconnect phone**.
- Free-plan allowances (check Cloudflare's pricing pages before relying on a number): 100,000 Worker
  requests a day, and for Durable Objects 100,000 requests and 13,000 GB-seconds of duration a day and
  5 GB of storage. **These are shared by every pharmacy and by cloud reading.** What a link costs:
  - the computer listens on a WebSocket that sleeps while nothing happens: an idle linked computer
    costs almost nothing, and an item is a few requests;
  - a phone with the link page open and visible checks its status every 30 seconds (every 4 seconds
    while an item waits to be acknowledged), and not at all while the page is hidden: about 1,440
    requests per phone per 12 hours when left open and visible, each one a Worker request and a Durable
    Object request;
  - only if a network blocks the WebSocket, the computer polls instead: every 3 seconds while things
    happen or the panel was just opened, every 10 seconds when idle: up to about 4,300 requests per 12
    hours.
  So a worst case is roughly 7,000 requests per pharmacy per day, and about 15 such pharmacies would
  use the whole free allowance. Keep an eye on **Workers & Pages → Metrics**; the Workers Paid plan
  removes the limit.
- Limits in the code: 12 links per licence per hour, 120 items a minute and 40 items (32 MB) waiting
  per link, 8 MB per item.

### C5b. Cloud sync (off in production; on in staging)

**Cloud sync** ([ADR-026](../adr/026-cloud-sync-transport.md)) is part of the same Worker, under
`/v1/sync/`. It keeps one **Durable Object** per pharmacy (per licence id), class `TenantSync`, holding
that pharmacy's synced ledger changes and snapshots, **encrypted on the tills with a key the Worker
never sees**.

**Production keeps it switched off.** `SYNC_ENABLED = "false"` in `wrangler.toml` makes every
`/v1/sync/` request answer "not switched on" before anything is stored, and the build refuses a
`wrangler.toml` where production says anything else. The relay can now purge erased patient data,
wipe a pharmacy and rotate keys (ADR-026, "Relay lifecycle"); it stays off until its own, separately
labelled switch commit is merged. **Do not change it in
the dashboard.** Staging has it on (`"true"`) for testing with the test licence.

What the deploy does by itself (no dashboard step):

- the class: the binding `SYNC` and its migration (tag `v2-tenant-sync`,
  `new_sqlite_classes = ["TenantSync"]`), for production **and** under `[env.staging]` (C2 and C5);
- the per-IP limit for sync calls that carry no licence: the rate-limiting binding
  `SYNC_UNAUTH_LIMIT` (20 a minute per IP), also in both.

After the deploy, **Workers & Pages → your Worker → Bindings** shows `SYNC` next to `LINKS`, and
`SYNC_UNAUTH_LIMIT` as a rate limit.

One optional secret, **staging only for now**: `SYNC_TICKET_SECRET`, 64 random hex characters (for
example the output of `openssl rand -hex 32`), set under **Settings → Variables and Secrets → Add →
Secret** on the staging Worker. It lets tills hear about changes at once over a WebSocket. Without it
they ask about once a minute instead; nothing breaks. Never put it in `wrangler.toml` or in git.

- **Staging** has its own, separate objects: a TEST build's data never reaches production, and
  production's never reaches staging. On staging only the public test licence is accepted (the same
  rule as reading), and each separately paired group of test tills gets its own object; production
  never accepts it (`ALLOW_TEST_LICENCE = "false"`, which the build checks). Unlike the phone link,
  sync does **not** need the staging usage counter: its single-use checks live in the pharmacy's own
  Durable Object.
- Never edit the migration tag `v2-tenant-sync` once deployed; a later change needs a new tag.
- **Keeping the relay clean is done from the tills, not here** (ADR-026, "Relay lifecycle"): after a
  patient's data is erased, a till compacts the relay (within minutes the old copy is no longer
  served and is deleted from current storage); when a till is removed, the vendor hands the new
  licence revision to the relay and a till re-keys; an owner can wipe the pharmacy's cloud copy
  (it runs 24 hours after it is asked for; every till shows it and an owner can cancel it there).
  Nothing to set up in the dashboard for these.
- **What Cloudflare still keeps after a purge** (for the DPPA record): SQLite-backed Durable Objects
  have **point-in-time recovery for 30 days**, so the old ciphertext can be restored for 30 days
  after a compaction or wipe; deleted rows may also linger in free pages of the object's storage
  until reused (the platform compacts it; there is no `VACUUM` to call). Both are ciphertext under
  the pharmacy's key, which Cloudflare and we do not have. Do not restore a pharmacy's object to a
  point before a compaction: that would bring erased data back into service.
- **If a till turns hostile** (it can wipe the cloud copy, re-key the others out, or commit a forged
  base that makes every till stop with a signature error; ADR-026 threat model): the data is safe on
  the tills and in their backups. Recovery: the vendor issues a licence revision without that till
  and hands it to the relay (`POST /v1/sync/revision`: refused at once); on a remaining till, wipe
  the cloud copy with "forget the key" (it runs 24 hours later, unless a till cancels it); then
  re-pair the other tills with a new key (pairing QR); each till then pushes its ledger again. Ops of a till that no longer exists return to the cloud only if
  a till that holds them compacts afterwards.
- A pharmacy will need the licence feature `cloud-sync` (C7). A lapsed subscription can still **read
  back** its data, but not add to it.
- Quotas per pharmacy, set as plain variables in `wrangler.toml` (production / staging):
  `SYNC_TENANT_MAX_MB` (256 / 64) stored, `SYNC_DAILY_UPLOAD_MB` (128 / 32) uploaded per day,
  `SYNC_RATE_PER_DEVICE_MINUTE` (60) and `SYNC_RATE_PER_TENANT_MINUTE` (240) requests. A batch is at
  most 1 MB, a snapshot at most 32 MB, 64 files (snapshots and beacons) per pharmacy. A compaction
  has its own budget: a base of at most what the pharmacy stores plus a quarter plus 16 MB, three
  bases and 8 compactions (3 of them key changes) a day. The reference pharmacy (20,000 products, 2 years, 98,163 ops) is
  about 66 MB: its first full upload and a compaction each fit in one day.
- **Free-plan cost (once switched on).** Every sync request is one Worker request and one Durable
  Object request, and writes about two storage rows (the single-use check, and later its clean-up; a
  push writes a few more). The free plan allows 100,000 rows written a day, 13,000 GB-seconds of
  Durable Object duration a day and 5 GB of storage **for the whole account**. A connected till
  listens on a WebSocket that sleeps while nothing happens (no duration billed); without the ticket
  secret, or if a network blocks WebSockets, it asks once a minute (about 1,440 requests a day), and
  no request is ever held open. A busy three-till pharmacy is a few thousand requests a day, so expect
  roughly 15 to 30 pharmacies on the free plan, fewer if they use the phone link heavily. Watch
  **Workers & Pages → Metrics** and **Durable Objects** usage; the Workers Paid plan removes these
  limits.
- The Worker's logs show the operation, the status, the time and the size only: never a pharmacy, a
  device, a licence or a byte of the data. A WebSocket's address carries a short-lived ticket that
  names the pharmacy's licence id; Cloudflare's own request logs may record it.

### C6. Optional: a rate-limit rule in front

**dawatill.app → Security → WAF → Rate limiting rules → Create**: if the URI path starts with
`/v1/` (this covers reading, the phone link **and** cloud sync), more than 30 requests per 10 seconds from one IP
→ **Block** for 10 minutes. (The free plan allows one rule.) It protects against floods, including
floods of `/v1/link/<made-up id>/status`, each of which would otherwise wake a Durable Object; the
Worker already limits each licence. One shop's computer and phones behind one connection stay far
below 30 requests in 10 seconds.

### C7. Give a pharmacy DawaTill Plus

Issue the licence with the feature: `dawa-licence issue ... --cloud-reading` (or renew a licence
with `--features pos,receiving,wholesale,alerts,cloud-reading`). No Worker change is needed: the
Worker reads the feature from the licence. A licence without it gets the free monthly allowance, then
the app shows "Cloud reading is part of DawaTill Plus" with your contact details.

**Do not issue the `cloud-sync` feature yet.** Cloud sync is switched off in production (C5b) until
the relay can purge erased patient data, wipe a pharmacy and rotate keys (ADR-026, "Before
production"). Test it on staging with the test licence. When it is switched on, the feature will be
issued with `--features pos,receiving,wholesale,alerts,cloud-sync`; every till that syncs must be
listed in the licence, and when a till is removed the new revision is handed to the relay
(`POST /v1/sync/revision`) so the removed till is cut off at once.

### C8. Check it, once

1. Production Worker: `https://reader.dawatill.app/health` shows `ok`.
2. On a computer with a real activated licence that has the feature (or within the free allowance),
   in the app: **Receive** → **Read invoice photo** → the first-time notice appears → OK → the lines
   arrive in a few seconds and the status line says "Cloud reading found N line(s)".
3. In the Worker → **Logs**: one line per read with counts and times only (no photo, no text, no
   name). If you see anything else, tell the maintainer.
4. Turn the computer's internet off and read again: "You're offline ... read on this computer now."
5. **Settings → Variables**: the secret shows as hidden. If it ever appears in a log, a message or a
   file, **delete the key in the Anthropic console and make a new one** (Worker → Settings →
   Variables and Secrets → Edit).

The Worker's code and the safety reasoning are in
[ADR-022](../adr/022-cloud-reading-and-batch-merge.md).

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
- **Google Drive backups from a test build** have `-TEST` in their file name (for example
  `dawa-snapshot-20261201T090000Z-AB12CD34-TEST.dawabak`). If you use the same Google account for a
  test build and a real pharmacy, those are the test ones; do not restore them into a real install.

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
| `DAWA_ENV=... contradicts the branch ...` | In the **main** project: the branch is not the one the build thinks is production (or is, and `DAWA_ENV` says otherwise). If it **is** the production branch, set `DAWA_PRODUCTION_BRANCH` to its name (step 5); if not, remove `DAWA_ENV` from that environment's list. In the **staging** project (the message says "STAGING branch"): **delete** `DAWA_ENV`, `LICENCE_PUBLIC_KEYS` and `DAWA_PRODUCTION_BRANCH` from it; never set `DAWA_PRODUCTION_BRANCH` there. |
| `Real licence keys (LICENCE_PUBLIC_KEYS) are set` (the main project's version continues "... and they belong to PRODUCTION only") | In the **main** project: either this is the production branch and `DAWA_PRODUCTION_BRANCH` is missing (set it), or `LICENCE_PUBLIC_KEYS` was put in the Preview list (delete it there). In the **staging** project (the message says "STAGING branch"): delete `LICENCE_PUBLIC_KEYS` (and `DAWA_ENV`). The build refuses to run so a test build cannot reach the live address, and a real-key build cannot reach staging. |
| `DAWA_PRODUCTION_BRANCH and DAWA_STAGING_BRANCH are both ...` | In the **staging** project, delete `DAWA_PRODUCTION_BRANCH` (it must never be set there). In the main project, `DAWA_PRODUCTION_BRANCH` must be your production branch, not `dev/phase-1`. |
| `a PRODUCTION build contains ...` | Stop. A test feature leaked into production: do not deploy; tell the maintainer. (Cloudflare keeps the previous good site.) |
| `No LICENCE_PUBLIC_KEYS` warning on production | Add the key (step 3), retry. The site builds without it but cannot sell. |
| Production site asks for a licence code that your licence "does not trust" | The key in `LICENCE_PUBLIC_KEYS` is not the one that signed the licence. |
| A staging or preview page shows production's behaviour (no banner) | It was built as production: check the branch name and `DAWA_ENV` against steps 3 and 5, and tell the maintainer. |
| A page is stuck on an old version | Close every tab of the app, open it again; the update applies when idle. |

For the installer on a pharmacy PC, see the [pilot RUNBOOK](../pilot/RUNBOOK.md). The design and
the safety reasoning are in [ADR-016](../adr/016-cloudflare-hosting-and-test-licence.md).
