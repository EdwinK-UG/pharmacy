/**
 * The marketing site's activation-request page. The request code goes in the URL FRAGMENT
 * (`#code=…`), so it is never sent to any server in the page request; the page reads it in the
 * browser and pre-fills its form. Changing the address of the marketing site is a one-line change here.
 */
export const ACTIVATION_REQUEST_PAGE = 'https://dawatill.app/activate/';

export function activationRequestUrl(requestCode: string): string {
  return `${ACTIVATION_REQUEST_PAGE}#code=${encodeURIComponent(requestCode.replace(/\s+/g, ''))}`;
}
