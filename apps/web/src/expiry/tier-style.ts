import type { ExpiryBannerTier } from '@dawa/core';
import type { IconName } from '../ui/Icon.js';

/** Words, an icon and a style hook per tier: colour is never the only signal. */
export const TIER_LOOK: Record<
  ExpiryBannerTier,
  { word: string; headline: string; icon: IconName }
> = {
  expired: { word: 'Expired', headline: 'Expired stock on the shelf', icon: 'warn' },
  urgent: { word: 'Within 1 month', headline: 'Stock expires within 1 month', icon: 'warn' },
  soon: { word: 'Within 2 months', headline: 'Stock expires within 2 months', icon: 'clock' },
  watch: { word: 'Within 3 months', headline: 'Stock is nearing expiry', icon: 'clock' },
};
