import { describe, expect, it } from 'vitest';
import { beginGoogleAuth, extractAuthCode, REDIRECT_URI } from './driveAuth.js';

describe('Google sign-in for Drive backup', () => {
  it('asks Google for the drive.file scope only, with PKCE and offline access', async () => {
    const { url, pending } = await beginGoogleAuth('abc.apps.googleusercontent.com', ' secret ');
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(u.searchParams.get('state')).toBe(pending.state);
    // the challenge is the hash of the verifier, never the verifier itself
    expect(u.searchParams.get('code_challenge')).not.toBe(pending.verifier);
    expect(url).not.toContain(pending.verifier);
    expect(pending.clientSecret).toBe('secret');
  });

  it('needs a client id', async () => {
    await expect(beginGoogleAuth('  ', '')).rejects.toThrow(/client ID/);
  });

  it('reads the code from the pasted address, a bare code, or an error', () => {
    expect(extractAuthCode(`${REDIRECT_URI}?state=s1&code=4%2Fabc&scope=x`, 's1')).toBe('4/abc');
    expect(extractAuthCode('4/plain-code', 's1')).toBe('4/plain-code');
    expect(() => extractAuthCode(`${REDIRECT_URI}?error=access_denied&state=s1`, 's1')).toThrow(
      /access_denied/,
    );
    expect(() => extractAuthCode(`${REDIRECT_URI}?state=other&code=x`, 's1')).toThrow(/different/);
    expect(() => extractAuthCode(`${REDIRECT_URI}?state=s1`, 's1')).toThrow(/No code/);
    expect(() => extractAuthCode('   ', 's1')).toThrow(/Paste/);
    expect(() => extractAuthCode(`${REDIRECT_URI}?code=4%2Fabc&scope=x`, 's1')).toThrow(/missing/);
    expect(() => extractAuthCode('code=4%2Fabc', 's1')).toThrow(/missing/);
  });
});
