import type { LicenceStatus, TenantIdentity } from '@dawa/licensing';
import { useSyncExternalStore } from 'react';

/**
 * The verified licence status, readable from plain code (print jobs, e-mail) and from React.
 * `LicenceProvider` is the only writer. The identity here is the ONLY source of the pharmacy's
 * legal name, premises licence number, address and TIN anywhere in the app (PLAN §16 rule 10);
 * it is non-null only when the licence's Ed25519 signature verified.
 */
let current: LicenceStatus | null = null;
const listeners = new Set<() => void>();

export function setLicenceStatus(status: LicenceStatus | null): void {
  current = status;
  for (const l of listeners) l();
}

export function getLicenceStatus(): LicenceStatus | null {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * What a document prints when there is no verified licence. Deliberately unmistakable: a copy
 * whose licence is missing or edited cannot print a real-looking pharmacy identity.
 */
export const UNLICENSED_IDENTITY: TenantIdentity = {
  legalName: 'UNLICENSED COPY',
  tradingName: 'Unlicensed copy',
  premisesLicenceNo: 'NO VALID LICENCE',
  address: 'Install a valid licence to print documents',
  tin: null,
};

export function getActiveTenantIdentity(): TenantIdentity {
  return current?.identity ?? UNLICENSED_IDENTITY;
}

export function useLicenceStatus(): LicenceStatus | null {
  return useSyncExternalStore(subscribe, getLicenceStatus, getLicenceStatus);
}

/** React hook form of `getActiveTenantIdentity`: re-renders when the licence status changes. */
export function useTenantIdentity(): TenantIdentity {
  const status = useLicenceStatus();
  return status?.identity ?? UNLICENSED_IDENTITY;
}

/**
 * Whether "Powered by DawaTill" is shown (Q14, owner decision 2026-12-02): always, unless the vendor
 * deliberately issued THIS pharmacy's licence with `showAttribution: false`. No licence, a licence
 * that fails verification, and every test or demo build show it.
 */
export function attributionVisible(status: LicenceStatus | null, testMode: boolean): boolean {
  if (testMode) return true;
  return status?.showAttribution !== false;
}

export function showPoweredBy(): boolean {
  return attributionVisible(getLicenceStatus(), __DAWA_TEST_MODE__);
}
