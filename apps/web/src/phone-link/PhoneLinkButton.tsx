import { lazy, Suspense, useState } from 'react';
import { Button } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';

// The panel (and the QR code library) load only when someone opens it.
const PhoneLinkPanel = lazy(() =>
  import('./PhoneLinkPanel.js').then((m) => ({ default: m.PhoneLinkPanel })),
);

export function PhoneScanLinkDialog({ label, onClose }: { label: string; onClose: () => void }) {
  return (
    <Suspense fallback={null}>
      <PhoneLinkPanel label={label} onClose={onClose} />
    </Suspense>
  );
}

/**
 * Opens a QR code for using another phone as a camera or barcode scanner (ADR-023).
 */
export function PhoneLinkButton({
  label = 'Scan with another phone',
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
  return (
    <>
      <Button
        variant={variant}
        size={size}
        data-testid={testId}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        // The phone link is for a computer; on a phone the phone's own camera button is the answer.
        className={className ? `ds-hide-xs ${className}` : 'ds-hide-xs'}
        onClick={() => {
          onOpen?.();
          setOpen(true);
        }}
      >
        <Icon name="phone" size={size === 'sm' ? 14 : 18} />
        <span className={shortLabel ? 'ds-hide-narrow' : undefined}>{shortLabel ?? label}</span>
      </Button>
      {open && <PhoneScanLinkDialog label={label} onClose={() => setOpen(false)} />}
    </>
  );
}
