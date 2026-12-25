import { PRODUCTION_APP_ORIGIN, STAGING_APP_ORIGIN } from '../phone-link/mode.js';
import { acceptJoinLink, parsePastedJoin, pendingJoin, type JoinRequest } from './sync-key.js';
import { flushDeviceSecrets } from './device-secrets.js';

export function readPhoneCode(text: string, test: boolean): JoinRequest {
  const invalid = 'Scan the code under Add a phone or another computer, or paste the whole link.';
  if (text.length > 8192) throw new Error(invalid);
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    throw new Error(invalid);
  }
  if (url.searchParams.has('lan')) {
    throw new Error(
      'This is a local network code. Join the pharmacy first, then scan it under Local network.',
    );
  }
  const local =
    test && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    (!local && url.origin !== (test ? STAGING_APP_ORIGIN : PRODUCTION_APP_ORIGIN))
  ) {
    throw new Error(
      test
        ? 'Use the code from a TEST desktop. A live pharmacy cannot join this test build.'
        : invalid,
    );
  }
  const join = parsePastedJoin(text);
  if (!join || !join.fromDevice) throw new Error(invalid);
  if (!join.pairing)
    throw new Error(
      'Connect the desktop to the internet, then close and reopen Add a phone or another computer for a fresh code.',
    );
  return join;
}

// The WebView never navigates to the scanned URL. Its fragment goes straight into
// the existing encrypted pending-join store before the first ledger open.
export async function keepPhoneJoin(join: JoinRequest): Promise<void> {
  if (pendingJoin(true) || !acceptJoinLink(join))
    throw new Error('This phone already has a pharmacy or a pending join.');
  await flushDeviceSecrets();
  const saved = pendingJoin(true);
  if (
    saved?.pairing !== join.pairing ||
    saved?.key !== join.key ||
    saved?.licenceId !== join.licenceId
  ) {
    throw new Error('Could not save the join code. Unlock this phone and try again.');
  }
}
