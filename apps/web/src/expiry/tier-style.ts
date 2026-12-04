import { TIER_TEXT, type ExpiryBannerTier } from '@dawa/core';
import type { IconName } from '../ui/Icon.js';

/** Words (from core, so they state the real limits), an icon and a style hook per tier. */
export const TIER_LOOK: Record<
  ExpiryBannerTier,
  { word: string; headline: string; icon: IconName }
> = {
  expired: { ...TIER_TEXT.expired, icon: 'warn' },
  urgent: { ...TIER_TEXT.urgent, icon: 'warn' },
  soon: { ...TIER_TEXT.soon, icon: 'clock' },
  watch: { ...TIER_TEXT.watch, icon: 'clock' },
};
