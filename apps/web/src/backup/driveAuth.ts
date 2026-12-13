import {
  DRIVE_SCOPE,
  DriveAuthError,
  DriveNetworkError,
  type AccessTokenProvider,
} from '@dawa/backup';
import { loadDriveLink, saveDriveLink, type DriveLink } from './keystore.js';

/**
 * Google sign-in for Drive backup: OAuth 2.0 authorization code with PKCE and a loopback redirect
 * (the "installed app" flow), so it works the same in the browser and in the desktop shell with no
 * server of ours. The owner approves in their own browser; Google then redirects to an address
 * that nothing listens on, and the owner pastes that address back here (the code is in it). The
 * app asks for the `drive.file` scope ONLY: it can see just the files it created itself.
 * Tokens are kept on this PC (keystore.ts), never in the ledger or in a backup.
 */
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** Loopback redirect: Google allows any port for installed-app clients; nothing needs to listen. */
export const REDIRECT_URI = 'http://127.0.0.1:1/dawa-oauth';

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

export interface PendingAuth {
  clientId: string;
  clientSecret: string;
  verifier: string;
  state: string;
}

/** Step 1: the address the owner opens in their browser to approve. */
export async function beginGoogleAuth(
  clientId: string,
  clientSecret: string,
): Promise<{ url: string; pending: PendingAuth }> {
  const id = clientId.trim();
  if (!id) throw new Error('Enter the Google OAuth client ID first');
  const verifier = randomString(48);
  const state = randomString(16);
  const params = new URLSearchParams({
    client_id: id,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: DRIVE_SCOPE,
    code_challenge: await challengeOf(verifier),
    code_challenge_method: 'S256',
    state,
    access_type: 'offline',
    prompt: 'consent',
  });
  return {
    url: `${AUTH_URL}?${params.toString()}`,
    pending: { clientId: id, clientSecret: clientSecret.trim(), verifier, state },
  };
}

/** Pulls the code out of whatever was pasted: the whole address, or just the code. */
export function extractAuthCode(pasted: string, expectedState: string): string {
  const text = pasted.trim();
  if (!text) throw new Error('Paste the address from your browser');
  if (!text.includes('=') && !text.includes('?')) return text; // a bare code
  let params: URLSearchParams;
  try {
    params = new URL(text).searchParams;
  } catch {
    params = new URLSearchParams(text.replace(/^.*\?/, ''));
  }
  if (params.get('error')) {
    throw new Error(`Google said: ${params.get('error') ?? 'access denied'}. Try connecting again`);
  }
  const state = params.get('state');
  // A whole address must carry this attempt's state; only a bare code is taken without it.
  if (state === null && params.get('code')) {
    throw new Error('That address is missing part of the sign-in. Copy the whole address again');
  }
  if (state !== null && state !== expectedState) {
    throw new Error('That address belongs to a different sign-in attempt. Start again');
  }
  const code = params.get('code');
  if (!code)
    throw new Error('No code found in that address. Copy the whole address after approving');
  return code;
}

async function tokenRequest(body: Record<string, string>): Promise<{
  access_token: string;
  expires_in: number;
  refresh_token?: string;
}> {
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
  } catch {
    throw new DriveNetworkError();
  }
  const json = (await res.json().catch(() => ({}))) as {
    error?: string;
    error_description?: string;
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
  };
  if (!res.ok || !json.access_token) {
    if (json.error === 'invalid_grant' || json.error === 'invalid_client' || res.status === 400) {
      throw new DriveAuthError(
        json.error_description ?? 'Google refused the sign-in. Connect again',
      );
    }
    throw new Error(`Google sign-in failed (${String(res.status)})`);
  }
  return {
    access_token: json.access_token,
    expires_in: json.expires_in ?? 3600,
    ...(json.refresh_token ? { refresh_token: json.refresh_token } : {}),
  };
}

/** Step 2: exchange the pasted code for a long-lived refresh token and remember it here. */
export async function finishGoogleAuth(pending: PendingAuth, pasted: string): Promise<DriveLink> {
  const code = extractAuthCode(pasted, pending.state);
  const tok = await tokenRequest({
    client_id: pending.clientId,
    ...(pending.clientSecret ? { client_secret: pending.clientSecret } : {}),
    code,
    code_verifier: pending.verifier,
    grant_type: 'authorization_code',
    redirect_uri: REDIRECT_URI,
  });
  if (!tok.refresh_token) {
    throw new Error(
      'Google did not allow unattended backups. Remove this app from your Google account permissions and connect again',
    );
  }
  const link: DriveLink = {
    clientId: pending.clientId,
    clientSecret: pending.clientSecret,
    refreshToken: tok.refresh_token,
    connectedAt: new Date().toISOString(),
  };
  saveDriveLink(link);
  return link;
}

/** Access tokens for the REST adapter: refreshed from the stored refresh token, kept in memory. */
export class GoogleTokenProvider implements AccessTokenProvider {
  private token: { value: string; expiresAtMs: number } | null = null;

  async getAccessToken(): Promise<string> {
    if (this.token && this.token.expiresAtMs - 60_000 > Date.now()) return this.token.value;
    const link = loadDriveLink();
    if (!link) throw new DriveAuthError('Google Drive is not connected');
    const tok = await tokenRequest({
      client_id: link.clientId,
      ...(link.clientSecret ? { client_secret: link.clientSecret } : {}),
      refresh_token: link.refreshToken,
      grant_type: 'refresh_token',
    });
    this.token = { value: tok.access_token, expiresAtMs: Date.now() + tok.expires_in * 1000 };
    return tok.access_token;
  }

  invalidate(): void {
    this.token = null;
  }
}
