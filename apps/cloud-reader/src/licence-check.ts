import { memoizeVerifyLicence } from '@dawa/licensing';

/**
 * `verifyLicence` for this isolate (R2-S4): a sync request checks the same licence up to three
 * times and every request of a pharmacy sends the same one, so each licence text is checked once
 * per isolate (pure: same text and keys, same answer; no clock involved).
 */
export const verifyLicenceOnce = memoizeVerifyLicence();
