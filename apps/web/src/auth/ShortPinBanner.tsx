import { Banner } from '../ui/components.js';
import { useAuth } from './context.js';
import { shortPinText, useShortPin } from './short-pin.js';

/** Asks the owner or a pharmacist with a short PIN to change it to 6 digits. */
export function ShortPinBanner() {
  const { user } = useAuth();
  const digits = useShortPin(user?.id);
  if (digits === null) return null;
  return (
    <Banner tone="low" data-testid="short-pin-banner">
      {shortPinText(digits)}
    </Banner>
  );
}
