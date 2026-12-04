import { LINK_PARAM } from '@dawa/cloud-reading';

/**
 * Is this page load the phone link mode (ADR-023)? Only `?link=<session>` (the address on the QR
 * code) says so. It is decided by the address alone, before anything else starts, so the phone
 * page never shares a code path with the licence screen, the ledger or the till.
 */
export function isPhoneLinkMode(search: string): boolean {
  return new URLSearchParams(search).has(LINK_PARAM);
}

/** The address a phone opens: the app's own origin, or the real app address from the desktop shell. */
/** A desktop TEST build's phones open the staging app, which joins the staging relay. */
export const STAGING_APP_ORIGIN = 'https://staging.dawatill.app';
export const PRODUCTION_APP_ORIGIN = 'https://app.dawatill.app';

export function phoneLinkBase(
  origin: string,
  desktopShell = false,
  fallbackOrigin = PRODUCTION_APP_ORIGIN,
): string {
  const base = !desktopShell && /^https?:\/\//.test(origin) ? origin : fallbackOrigin;
  return base.replace(/\/+$/, '');
}

/** Points the page at the link manifest before the browser reads it for "Add to Home screen". */
export const LINK_MANIFEST = '/link.webmanifest';
export function swapToLinkManifest(
  doc: Pick<Document, 'querySelector' | 'createElement' | 'head'>,
): void {
  let link = doc.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (!link) {
    link = doc.createElement('link');
    link.rel = 'manifest';
    doc.head.appendChild(link);
  }
  link.href = LINK_MANIFEST;
}
