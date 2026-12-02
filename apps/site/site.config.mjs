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

  /** Where the POS web app lives. */
  appUrl: env('SITE_APP_URL', 'https://app.dawatill.app'),

  /** TODO(owner): the registered company name shown in the footer and the privacy notice. */
  companyName: env('SITE_COMPANY_NAME', ''),

  /** TODO(owner): town and country line for the footer, e.g. "Kampala, Uganda". Leave empty to hide. */
  companyLocation: env('SITE_COMPANY_LOCATION', ''),

  /** TODO(owner): WhatsApp number in international form, digits only, e.g. "2567XXXXXXXX". */
  whatsappNumber: env('SITE_WHATSAPP_NUMBER', ''),

  /** TODO(owner): phone number to call, as people dial it, e.g. "+256 7XX XXX XXX". */
  phone: env('SITE_PHONE', ''),

  /** TODO(owner): e-mail address people can write to. Also shown in the privacy notice. */
  email: env('SITE_EMAIL', ''),

  /** TODO(owner): opening hours line, e.g. "Monday to Saturday, 8am to 6pm (East Africa Time)". */
  hours: env('SITE_HOURS', ''),

  /**
   * TODO(owner): the Windows installer address. It will be a file on Cloudflare R2 behind a public
   * custom domain, e.g. "https://downloads.dawatill.app/DawaTill-Setup.exe". While empty, the
   * Download page says the installer is coming soon and offers the contact options instead.
   */
  downloadUrl: env('SITE_DOWNLOAD_URL', ''),

  /** The version number shown next to the download button (leave empty to hide). */
  downloadVersion: env('SITE_DOWNLOAD_VERSION', ''),

  /** The installer size, e.g. "about 60 MB" (leave empty to hide). */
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
