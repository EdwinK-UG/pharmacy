import { lazy, Suspense, useState } from 'react';
import { PhoneScanLinkDialog } from '../phone-link/PhoneLinkButton.js';
import { Button } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { PopoverButton } from '../ui/Popover.js';

const PHONE_LABEL = 'Connect phone';

// A desktop till rarely opens the camera, so its code loads on the first tap, not before sign-in
// (review R3-P7).
const CameraScanner = lazy(() =>
  import('../ui/CameraScanner.js').then((m) => ({ default: m.CameraScanner })),
);

export function SellScanControl({
  isPhone,
  onDetected,
}: {
  isPhone: boolean;
  onDetected: (text: string) => void;
}) {
  const [dialog, setDialog] = useState<'phone' | 'camera' | null>(null);
  const camera = dialog === 'camera' && (
    <Suspense fallback={null}>
      <CameraScanner onDetected={onDetected} onClose={() => setDialog(null)} />
    </Suspense>
  );
  if (isPhone) {
    return (
      <div className="ds-sell-scan shrink-0">
        <Button
          data-testid="scan-camera-btn"
          className="ds-sell-scan-camera"
          aria-haspopup="dialog"
          onClick={(event) => {
            // Touch browsers may leave the search field focused when someone taps a button.
            event.currentTarget.focus({ preventScroll: true });
            setDialog('camera');
          }}
        >
          <Icon name="camera" />
          Scan with camera
        </Button>
        {camera}
      </div>
    );
  }

  return (
    <div className="ds-sell-scan flex shrink-0" role="group" aria-label="Scan a barcode">
      <Button
        data-testid="pos-phone-link"
        className="ds-sell-scan-main"
        aria-haspopup="dialog"
        onClick={() => setDialog('phone')}
      >
        <Icon name="phone" />
        {PHONE_LABEL}
      </Button>
      <PopoverButton
        icon="chevronDown"
        label="Scan options"
        testId="pos-scan-options"
        variant="secondary"
        disclosure
        className="ds-sell-scan-toggle"
      >
        {(close) => (
          <div className="flex flex-col">
            <button
              type="button"
              className="ds-menu-item"
              aria-haspopup="dialog"
              onClick={() => {
                close(true);
                setDialog('phone');
              }}
            >
              <Icon name="phone" size={16} />
              {PHONE_LABEL}
            </button>
            <button
              type="button"
              className="ds-menu-item"
              data-testid="scan-camera-btn"
              aria-haspopup="dialog"
              onClick={() => {
                close(true);
                setDialog('camera');
              }}
            >
              <Icon name="camera" size={16} />
              This camera
            </button>
          </div>
        )}
      </PopoverButton>
      {dialog === 'phone' && (
        <PhoneScanLinkDialog label={PHONE_LABEL} onClose={() => setDialog(null)} />
      )}
      {camera}
    </div>
  );
}
