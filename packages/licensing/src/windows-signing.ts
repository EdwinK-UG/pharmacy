/**
 * The Windows code-signing hook for the branded installer (M14, Q12).
 *
 * Signing is OFF until the vendor buys a certificate: with no thumbprint in the environment the
 * installer is built unsigned (Windows SmartScreen then warns on first run, see
 * docs/pilot/RUNBOOK.md). When `DAWA_WINDOWS_CERT_THUMBPRINT` is set, the Tauri build is told to
 * sign the installer and its binaries with that certificate from the Windows certificate store
 * (the workflow imports it from the encrypted repository secrets, never from the repository).
 *
 * Pure function so it can be tested: it returns the Tauri config fragment to merge, or `null`.
 */
export interface WindowsSigningEnv {
  DAWA_WINDOWS_CERT_THUMBPRINT?: string | undefined;
  DAWA_WINDOWS_TIMESTAMP_URL?: string | undefined;
}

export interface WindowsSigningConfig {
  bundle: {
    windows: {
      certificateThumbprint: string;
      digestAlgorithm: 'sha256';
      timestampUrl: string;
    };
  };
}

/** A timestamp keeps the signature valid after the certificate expires. Used at BUILD time only. */
export const DEFAULT_TIMESTAMP_URL = 'http://timestamp.digicert.com';

export function windowsSigningConfig(env: WindowsSigningEnv): WindowsSigningConfig | null {
  const thumbprint = env.DAWA_WINDOWS_CERT_THUMBPRINT?.trim().replace(/\s+/g, '');
  if (!thumbprint) return null;
  // A SHA-1 certificate thumbprint is 40 hex characters; a wrong value would only fail deep inside
  // the Windows build, so say so here.
  if (!/^[0-9a-fA-F]{40}$/.test(thumbprint)) {
    throw new Error('DAWA_WINDOWS_CERT_THUMBPRINT must be 40 hexadecimal characters');
  }
  const timestampUrl = env.DAWA_WINDOWS_TIMESTAMP_URL?.trim() || DEFAULT_TIMESTAMP_URL;
  if (!/^https?:\/\/[^\s]+$/.test(timestampUrl)) {
    throw new Error('DAWA_WINDOWS_TIMESTAMP_URL must be an http(s) address');
  }
  return {
    bundle: {
      windows: {
        certificateThumbprint: thumbprint.toUpperCase(),
        digestAlgorithm: 'sha256',
        timestampUrl,
      },
    },
  };
}
