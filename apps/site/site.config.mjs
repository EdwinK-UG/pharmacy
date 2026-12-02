/**
 * THE ONE PLACE for everything the owner supplies: contact details, links, company name.
 *
 * Every value marked  TODO(owner)  is a placeholder (an empty string). While a value is empty the
 * site hides the matching button or line and shows a friendly fallback ("use the request form"),
 * so nothing wrong is ever shown. `pnpm --filter @dawa/site build` prints which values are still
 * empty. Nothing here is a secret: it is all shown on the public site.
 *
 * Instead of editing this file you can set the same names as Cloudflare Pages build variables
 * (for example SITE_WHATSAPP_NUMBER). A variable that is set wins over the value written here.
 *
 * Not in this file, because they are secrets or bindings and live in the Cloudflare dashboard
 * (docs/hosting/CLOUDFLARE.md, "Marketing site and app.dawatill.app"): the D1 database binding
 * `DB`, the optional notifier service binding `NOTIFIER` (e-mail), and the optional Turnstile
 * secret `TURNSTILE_SECRET`.
 */
const env = (name, fallback) => (process.env[name] ?? '').trim() || fallback;

export const siteConfig = {
  /** Product name used in headings and the page title. */
  productName: 'DawaTill',

  /** The public address of this marketing site (used for links, the sitemap and canonical tags). */
  siteUrl: env('SITE_URL', 'https://dawatill.app'),

  /**
   * The public DEMO of the app (a separate Pages project, docs/hosting/CLOUDFLARE.md "Demo site"),
   * e.g. "https://demo.dawatill.app". While empty, the "Try the demo" buttons are hidden.
   */
  demoUrl: env('SITE_DEMO_URL', ''),

  /** Where the POS web app lives. */
  appUrl: env('SITE_APP_URL', 'https://app.dawatill.app'),

  /** TODO(owner): the registered company name for the footer and the privacy notice. Empty: the footer shows "DawaTill" alone. */
  companyName: env('SITE_COMPANY_NAME', ''),

  /** TODO(owner): town and country line for the footer, e.g. "Kampala, Uganda". Leave empty to hide. */
  companyLocation: env('SITE_COMPANY_LOCATION', ''),

  /** WhatsApp number in international form, digits only (wa.me/256755221543). */
  whatsappNumber: env('SITE_WHATSAPP_NUMBER', '256755221543'),

  /** The phone number as people read it (shown on the page). */
  phone: env('SITE_PHONE', '0755 221 543'),

  /** The same number in international form, for the tap-to-call link. */
  phoneTel: env('SITE_PHONE_TEL', '+256755221543'),

  /**
   * The public e-mail address. Cloudflare Email Routing forwards it to the owner's private inbox
   * (docs/hosting/CLOUDFLARE.md, M3); no personal address belongs in this repository. The page
   * never prints it as plain text: it is put together in the visitor's browser (scrapers do not
   * run scripts) and shown as "sales (at) dawatill.app" until then.
   */
  email: env('SITE_EMAIL', 'sales@dawatill.app'),

  /** TODO(owner): opening hours line, e.g. "Monday to Saturday, 8am to 6pm (East Africa Time)". */
  hours: env('SITE_HOURS', ''),

  /**
   * The Windows installer address: the file the "Publish public installer" workflow keeps in the
   * public R2 bucket behind downloads.dawatill.app (docs/hosting/CLOUDFLARE.md, "Public installer").
   * Set it to an empty value to show "coming soon" and the contact options instead.
   */
  downloadUrl: env('SITE_DOWNLOAD_URL', 'https://downloads.dawatill.app/DawaTill-Setup-latest.exe'),

  /**
   * The release manifest (latest.json: version, file, sha256, size, builtAt, commit) next to the
   * installer. The Download page reads it in the visitor's browser to show the version, size, date
   * and SHA-256. The bucket needs a CORS rule for this site (runbook). Empty: nothing is fetched.
   */
  downloadManifestUrl: env(
    'SITE_DOWNLOAD_MANIFEST_URL',
    'https://downloads.dawatill.app/latest.json',
  ),

  /** Optional fixed version text shown until (or instead of) the manifest; leave empty normally. */
  downloadVersion: env('SITE_DOWNLOAD_VERSION', ''),

  /** Optional fixed size text, e.g. "about 60 MB"; leave empty normally (the manifest has the size). */
  downloadSize: env('SITE_DOWNLOAD_SIZE', ''),

  /**
   * TODO(owner): the demo video. Either a self-hosted file ("/video/demo.mp4" after you add it to
   * apps/site/public/video/, or an R2 address ending .mp4 or .webm) or an embed address such as
   * "https://www.youtube-nocookie.com/embed/VIDEO_ID". While empty, a clearly marked
   * "video coming soon" panel is shown.
   */
  videoUrl: env('SITE_VIDEO_URL', ''),

  /** Optional poster image for a self-hosted video, e.g. "/video/demo-poster.webp". */
  videoPoster: env('SITE_VIDEO_POSTER', ''),

  /**
   * Optional Cloudflare Turnstile SITE key (public). When set, the form shows the check, and the
   * server verifies it if the TURNSTILE_SECRET secret exists. Leave empty to use only the hidden
   * trap field and size limits.
   */
  turnstileSiteKey: env('SITE_TURNSTILE_SITE_KEY', ''),
};

/** Names of the TODO(owner) values that are still empty (printed by the build). */
export function missingOwnerValues(cfg = siteConfig) {
  const wanted = ['companyName', 'whatsappNumber', 'phone', 'email', 'downloadUrl', 'videoUrl'];
  return wanted.filter((k) => !cfg[k]);
}
