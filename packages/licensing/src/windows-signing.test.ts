import { describe, expect, it } from 'vitest';
import { DEFAULT_TIMESTAMP_URL, windowsSigningConfig } from './windows-signing.js';

const THUMB = 'ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12';

describe('Windows code-signing hook (env-gated)', () => {
  it('does nothing without a certificate: the installer is built unsigned', () => {
    expect(windowsSigningConfig({})).toBeNull();
    expect(windowsSigningConfig({ DAWA_WINDOWS_CERT_THUMBPRINT: '' })).toBeNull();
    expect(windowsSigningConfig({ DAWA_WINDOWS_CERT_THUMBPRINT: '   ' })).toBeNull();
  });

  it('signs with sha256 and a timestamp when a thumbprint is given', () => {
    expect(windowsSigningConfig({ DAWA_WINDOWS_CERT_THUMBPRINT: THUMB })).toEqual({
      bundle: {
        windows: {
          certificateThumbprint: THUMB.toUpperCase(),
          digestAlgorithm: 'sha256',
          timestampUrl: DEFAULT_TIMESTAMP_URL,
        },
      },
    });
  });

  it('accepts a thumbprint pasted with spaces, and a custom timestamp server', () => {
    const spaced = THUMB.replace(/(.{4})/g, '$1 ').trim();
    const cfg = windowsSigningConfig({
      DAWA_WINDOWS_CERT_THUMBPRINT: spaced,
      DAWA_WINDOWS_TIMESTAMP_URL: 'http://timestamp.example.org/rfc3161',
    });
    expect(cfg?.bundle.windows.certificateThumbprint).toBe(THUMB.toUpperCase());
    expect(cfg?.bundle.windows.timestampUrl).toBe('http://timestamp.example.org/rfc3161');
  });

  it('refuses a malformed thumbprint or timestamp address instead of failing deep in the build', () => {
    expect(() => windowsSigningConfig({ DAWA_WINDOWS_CERT_THUMBPRINT: 'nothex' })).toThrow(
      /40 hexadecimal/,
    );
    expect(() =>
      windowsSigningConfig({
        DAWA_WINDOWS_CERT_THUMBPRINT: THUMB,
        DAWA_WINDOWS_TIMESTAMP_URL: 'ftp://x',
      }),
    ).toThrow(/http/);
  });
});
