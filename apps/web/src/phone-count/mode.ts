/**
 * Is this page load the phone counting mode? Only `?count=phone` (the link on the QR code) says so.
 * It is decided by the address alone, before anything else starts, so the counting mode never shares
 * a code path with the licence screen, the ledger or the till.
 */
export const PHONE_COUNT_PARAM = 'count';
export const PHONE_COUNT_VALUE = 'phone';

export function isPhoneCountMode(search: string): boolean {
  return new URLSearchParams(search).get(PHONE_COUNT_PARAM) === PHONE_COUNT_VALUE;
}

/** The address a phone opens: the app's own origin, or the real app address when this runs in the desktop shell. */
export function phoneCountUrl(
  origin: string,
  desktopShell = false,
  fallbackOrigin = 'https://app.dawatill.app',
): string {
  // The desktop app's own address (tauri://localhost, http://tauri.localhost) means nothing to a phone.
  const base = !desktopShell && /^https?:\/\//.test(origin) ? origin : fallbackOrigin;
  return `${base.replace(/\/+$/, '')}/?${PHONE_COUNT_PARAM}=${PHONE_COUNT_VALUE}`;
}

/**
 * Points the page at the counting manifest before the browser reads it for "Add to Home screen", so
 * the icon opens `/?count=phone` and not the whole app.
 */
export const COUNT_MANIFEST = '/count.webmanifest';
export function swapToCountManifest(
  doc: Pick<Document, 'querySelector' | 'createElement' | 'head'>,
): void {
  let link = doc.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (!link) {
    link = doc.createElement('link');
    link.rel = 'manifest';
    doc.head.appendChild(link);
  }
  link.href = COUNT_MANIFEST;
}
