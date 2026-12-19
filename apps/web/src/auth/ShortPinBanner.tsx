import { Banner } from '../ui/components.js';
import { useAuth } from './context.js';
import { pinNoticeText, useShortPin } from './short-pin.js';

/** Asks someone to change their PIN: too short for their role, or not yet set on this till. */
export function ShortPinBanner() {
  const { user } = useAuth();
  const notice = useShortPin(user?.id);
  if (notice === null) return null;
  return (
    <Banner tone="low" data-testid="short-pin-banner">
      {pinNoticeText(notice)}
    </Banner>
  );
}
