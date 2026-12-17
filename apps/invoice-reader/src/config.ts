/**
 * Single configuration file for the standalone Invoice Reader app (ADR-036 §1.2, prompt §12).
 *
 * PLACEHOLDERS — Edwin has not yet finalised the product name or web address.
 * Changing them later is a single edit here; the manifest, CSP checks, and phone-link
 * URLs all read from this file.
 */
export const INVOICE_READER_CONFIG = {
  /** Placeholder app name (see ADR-036 Open Question 4). */
  appName: 'DawaTill Invoice Reader',
  shortName: 'Invoice Reader',
  description:
    'Read supplier invoice photos and export checked CSV or Excel files for your pharmacy system.',
  /** Placeholder web origin (see ADR-036 Open Question 4). */
  origin: 'https://invoice.dawatill.app',
  /**
   * Test address: the staging build of this app (built from dev/phase-1, TEST licence mode),
   * next to staging.dawatill.app. Set up as its own Cloudflare Pages project
   * (docs/hosting/CLOUDFLARE.md, "Invoice Reader test address").
   */
  stagingOrigin: 'https://invoice-staging.dawatill.app',
  themeColor: '#0f766e',
  backgroundColor: '#f8fafc',
  /** Support contact shown on HTTP 402 (populated from brand pack at build time when configured). */
  supportContact: 'your DawaTill supplier',
} as const;
