import { lazy, Suspense, useState } from 'react';
import { Button } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { usePcLinkState } from './pc.js';

// The panel (and the QR code library) load only when someone opens it.
const PhoneLinkPanel = lazy(() =>
  import('./PhoneLinkPanel.js').then((m) => ({ default: m.PhoneLinkPanel })),
);

/**
 * "Use my phone": the phone becomes this computer's camera and barcode scanner (ADR-023). The
 * button opens a panel with the QR code. The phone needs no licence and holds nothing: every photo
 * and barcode it sends is encrypted on the phone and opened here.
 */
export function PhoneLinkButton({
  label = 'Use my phone',
  shortLabel,
  size = 'md',
  variant = 'secondary',
  testId = 'phone-link-btn',
  className,
  onOpen,
}: {
  label?: string;
  /** What the button shows when the full label is too long (the name for screen readers stays `label`). */
  shortLabel?: string;
  size?: 'sm' | 'md' | 'lg';
  variant?: 'secondary' | 'primary' | 'tonal' | 'ghost';
  testId?: string;
  className?: string;
  /** Called when the person opens the panel (a screen can arm itself, e.g. "photos are for this line"). */
  onOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const state = usePcLinkState();
  const connected = state.status === 'active' && state.phones > 0;
  return (
    <>
      <Button
        variant={variant}
        size={size}
        data-testid={testId}
        aria-label={connected ? `${label} (connected)` : label}
        title={connected ? `${label} (connected)` : label}
        data-connected={connected ? 'true' : undefined}
        // The phone link is for a computer; on a phone the phone's own camera button is the answer.
        className={className ? `ds-hide-xs ${className}` : 'ds-hide-xs'}
        onClick={() => {
          onOpen?.();
          setOpen(true);
        }}
      >
        <Icon name={connected ? 'check' : 'phone'} size={size === 'sm' ? 14 : 18} />
        <span className={shortLabel ? 'ds-hide-narrow' : undefined}>
          {connected ? 'Phone connected' : (shortLabel ?? label)}
        </span>
      </Button>
      {open && (
        <Suspense fallback={null}>
          <PhoneLinkPanel onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
