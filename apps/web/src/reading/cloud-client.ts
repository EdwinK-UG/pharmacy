import {
  cloudReaderBaseUrl as kitCloudReaderBaseUrl,
  configureCloudReader,
  matchInvoiceInCloud as kitMatchInvoiceInCloud,
  readInvoiceInCloud as kitReadInvoiceInCloud,
  readPackInCloud as kitReadPackInCloud,
  readPrescriptionInCloud as kitReadPrescriptionInCloud,
  refreshCloudMaxAvailable as kitRefreshCloudMaxAvailable,
  type CloudClientOptions,
  type CloudIdentity,
  type CloudReaderConfig,
  type PrescriptionReadGate,
} from '@dawa/reader-kit';
import type { CloudMatchLine } from '@dawa/cloud-reading';

function appCloudConfig(overrides?: CloudReaderConfig): CloudReaderConfig {
  const configured = (import.meta.env as Record<string, string | undefined>)[
    'VITE_CLOUD_READER_URL'
  ];
  return {
    configuredUrl: overrides?.configuredUrl ?? configured,
    testMode: overrides?.testMode ?? __DAWA_TEST_MODE__,
  };
}

// Pass apps/web's Vite-defined build flags into @dawa/reader-kit on startup.
configureCloudReader(appCloudConfig());

export function cloudReaderBaseUrl(overrides?: CloudReaderConfig): string {
  return kitCloudReaderBaseUrl(appCloudConfig(overrides));
}

export function readPackInCloud(
  photos: readonly Blob[],
  identity: CloudIdentity,
  opts: CloudClientOptions = {},
) {
  return kitReadPackInCloud(photos, identity, {
    ...opts,
    baseUrl: opts.baseUrl ?? cloudReaderBaseUrl(),
  });
}

export function readInvoiceInCloud(
  pages: readonly Blob[],
  sessionId: string,
  identity: CloudIdentity,
  opts: CloudClientOptions = {},
) {
  return kitReadInvoiceInCloud(pages, sessionId, identity, {
    ...opts,
    baseUrl: opts.baseUrl ?? cloudReaderBaseUrl(),
  });
}

/** Cloud reading Max, step 3: the product match (text only; see @dawa/reader-kit). */
export function matchInvoiceInCloud(
  lines: readonly CloudMatchLine[],
  sessionId: string,
  identity: CloudIdentity,
  opts: CloudClientOptions = {},
) {
  return kitMatchInvoiceInCloud(lines, sessionId, identity, {
    ...opts,
    baseUrl: opts.baseUrl ?? cloudReaderBaseUrl(),
  });
}

/** Asks this app's reader server whether it offers cloud reading Max (see @dawa/reader-kit). */
export function refreshCloudMaxAvailable(opts: Pick<CloudClientOptions, 'fetch' | 'baseUrl'> = {}) {
  return kitRefreshCloudMaxAvailable({ ...opts, baseUrl: opts.baseUrl ?? cloudReaderBaseUrl() });
}

export function readPrescriptionInCloud(
  photos: readonly Blob[],
  sessionId: string,
  identity: CloudIdentity,
  gate: PrescriptionReadGate,
  opts: CloudClientOptions = {},
) {
  return kitReadPrescriptionInCloud(photos, sessionId, identity, gate, {
    ...opts,
    baseUrl: opts.baseUrl ?? cloudReaderBaseUrl(),
  });
}

export {
  type CloudClientOptions,
  type CloudIdentity,
  type CloudReaderConfig,
  type PrescriptionReadGate,
};
