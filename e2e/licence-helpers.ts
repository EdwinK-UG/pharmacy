import { goTo } from './nav-helpers.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import {
  activateDevice,
  encodeLicenceCode,
  issueLicence,
  parseActivationRequestCode,
  publicKeyFromSecret,
  reissue,
  type Licence,
} from '../packages/licensing/src/index.js';

/**
 * E2E licensing helpers. The E2E web build trusts an EPHEMERAL public key (scripts/e2e-licence-
 * keys.mjs writes e2e/.keys, git-ignored) and these helpers sign with its secret half, playing
 * the vendor's offline `sign-activation` step. No real key exists anywhere in the repository.
 */
const KEYS = join(dirname(fileURLToPath(import.meta.url)), '.keys');
const secretKeyHex = readFileSync(join(KEYS, 'secret.hex'), 'utf8').trim();

/** A made-up pharmacy shaped like the pilot (HANDOFF §7): no TIN. Not a real name, licence or address. */
export const PILOT_TENANT = {
  legalName: 'SAMPLE RIDGE PHARMACY LIMITED',
  tradingName: 'Sample Ridge Pharmacy',
  premisesLicenceNo: 'NDA/PRE/TEST/0007',
  address: 'Plot 7, Sample Road, Kampala',
  tin: null,
} as const;

export interface TestLicenceOptions {
  type?: 'perpetual' | 'subscription';
  maintenanceUntil?: string;
  validUntil?: string;
  tenant?: typeof PILOT_TENANT | (Omit<typeof PILOT_TENANT, 'tin'> & { tin: string | null });
  seats?: number;
  licenceId?: string;
  /** Vendor-issued `--no-attribution` (Q14): hides "Powered by DawaTill" for this pharmacy only. */
  showAttribution?: boolean;
  /** Licence features (default: the issuer's defaults). */
  features?: string[];
}

export function vendorPublicKey(): string {
  return publicKeyFromSecret(secretKeyHex);
}

/** The vendor's view: issue a licence, then activate the device named in the request code. */
export function issueForRequest(requestCode: string, opts: TestLicenceOptions = {}): Licence {
  const type = opts.type ?? 'perpetual';
  const base = issueLicence(
    {
      type,
      tenant: { ...(opts.tenant ?? PILOT_TENANT) },
      licenceProfile: 'wholesale_and_retail',
      seats: opts.seats ?? 3,
      ...(opts.showAttribution === undefined ? {} : { showAttribution: opts.showAttribution }),
      ...(opts.licenceId ? { licenceId: opts.licenceId } : {}),
      ...(opts.features ? { features: opts.features } : {}),
      ...(type === 'perpetual'
        ? { maintenanceUntil: opts.maintenanceUntil ?? '2099-12-31' }
        : { validUntil: opts.validUntil ?? '2099-12-31' }),
      nowMs: Date.now(),
    },
    secretKeyHex,
  );
  return activateDevice(base, parseActivationRequestCode(requestCode), secretKeyHex, {
    nowMs: Date.now(),
    signerPublicKeyHex: vendorPublicKey(),
  });
}

/** The vendor re-issues an existing licence (renewal / lapse), keeping its devices. */
export function reissueLicence(licence: Licence, changes: Parameters<typeof reissue>[1]): Licence {
  return reissue(licence, changes, secretKeyHex, Date.now());
}

/** Walks the activation screen like a person: request code out, licence in, agreement accepted. */
export async function activateThroughScreen(
  page: Page,
  opts: TestLicenceOptions = {},
): Promise<Licence> {
  // The code is built asynchronously (it may carry the join proof, #88).
  await expect(page.getByTestId('activation-request-code')).toHaveValue(/^DAWA-REQ-/, {
    timeout: 30_000,
  });
  const requestCode = await page.getByTestId('activation-request-code').inputValue();
  expect(requestCode).toMatch(/^DAWA-REQ-/);
  const licence = issueForRequest(requestCode, opts);
  // The vendor sends the licence back as a short code or a file: use the code here.
  await page.getByTestId('licence-input').fill(encodeLicenceCode(licence));
  await page.getByTestId('licence-install').click();
  await page.getByTestId('eula-agree').check();
  await page.getByTestId('eula-name').fill('Olivia Owner');
  await page.getByTestId('eula-accept').click();
  return licence;
}

export async function installFromPanel(page: Page, licence: Licence): Promise<void> {
  await goTo(page, 'nav-licence');
  await page.getByTestId('licence-input').fill(JSON.stringify(licence));
  await page.getByTestId('licence-install').click();
}

/** The vendor adds another device (its request code) to an existing licence: the next revision. */
export function addDeviceToLicence(licence: Licence, requestCode: string): Licence {
  return activateDevice(licence, parseActivationRequestCode(requestCode), secretKeyHex, {
    nowMs: Date.now(),
    signerPublicKeyHex: vendorPublicKey(),
  });
}
