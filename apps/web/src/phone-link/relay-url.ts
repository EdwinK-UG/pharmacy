import { CLOUD_READER_DEFAULT_URL, CLOUD_READER_STAGING_URL } from '@dawa/cloud-reading';

/**
 * Where the relay is: the same Worker as cloud reading (same origin, so the desktop CSP already
 * allows it). Test builds use the staging Worker. Overridable per build (`VITE_CLOUD_READER_URL`).
 */
export function relayBaseUrl(): string {
  const configured = (import.meta.env as Record<string, string | undefined>)[
    'VITE_CLOUD_READER_URL'
  ];
  const fallback = __DAWA_TEST_MODE__ ? CLOUD_READER_STAGING_URL : CLOUD_READER_DEFAULT_URL;
  return (configured?.trim() || fallback).replace(/\/+$/, '');
}
