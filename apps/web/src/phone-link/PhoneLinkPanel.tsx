import { useEffect, useMemo, useState } from 'react';
import { renderSVG } from 'uqr';
import { Banner, Button, Modal } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { getPcLink, usePcLinkState } from './pc.js';

function minutesLeft(expiresAt: number, now: number): string {
  const mins = Math.max(0, Math.ceil((expiresAt - now) / 60_000));
  return mins >= 90 ? `${String(Math.round(mins / 60))} hours` : `${String(mins)} minutes`;
}

export function PhoneLinkPanel({ label, onClose }: { label: string; onClose: () => void }) {
  const state = usePcLinkState();
  const link = getPcLink();
  const [now, setNow] = useState(() => Date.now());
  const [ending, setEnding] = useState(false);

  // Opening the panel gets a link going: carry on with this tab's, or open a new one.
  useEffect(() => {
    link.resume();
    link.boost();
    const s = link.getState();
    if (s.status === 'idle' || s.status === 'ended' || s.status === 'error') void link.start();
  }, [link]);
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const active = state.status === 'active' && state.expiresAt > now;
  const endedManually = state.status === 'idle' && ending;
  const url = active ? state.url : null;
  const qr = useMemo(() => (url ? renderSVG(url, { ecc: 'M', border: 2 }) : null), [url]);

  return (
    <Modal label={label} size="sm" data-testid="phone-link-panel">
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xl font-bold">{label}</h3>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </Button>
        </div>

        {(state.status === 'starting' || (state.status === 'idle' && !ending)) && (
          <p className="text-sm text-fg-2" data-testid="phone-link-starting">
            Getting the link ready…
          </p>
        )}

        {state.status === 'error' && (
          <>
            <Banner tone="expired" role="alert" data-testid="phone-link-error">
              {state.message}
            </Banner>
            <Button variant="primary" onClick={() => void link.start()}>
              Try again
            </Button>
          </>
        )}

        {(endedManually || state.status === 'ended' || (state.status === 'active' && !active)) && (
          <>
            <Banner tone="low" data-testid="phone-link-ended">
              {state.status === 'ended' && state.reason}
              {endedManually && 'The phone scan link has ended.'}
              {state.status === 'active' && 'The phone scan link has expired.'}
            </Banner>
            <Button
              variant="primary"
              data-testid="phone-link-restart"
              onClick={() => {
                setEnding(false);
                setNow(Date.now());
                void link.start();
              }}
            >
              Make a new QR code
            </Button>
          </>
        )}

        {active && (
          <>
            <div className="mx-auto w-56 rounded-[var(--r-lg)] bg-white p-2" aria-hidden={false}>
              {qr && (
                <div
                  data-testid="phone-link-qr"
                  role="img"
                  aria-label="QR code for your phone"
                  dangerouslySetInnerHTML={{ __html: qr }}
                />
              )}
            </div>
            <ol className="list-decimal space-y-1 pl-5 text-sm text-fg-2">
              <li>Open the camera on your phone and point it at this code.</li>
              <li>Tap the link. Allow the camera.</li>
              <li>Photograph invoices and pack labels, or scan barcodes: they appear here.</li>
            </ol>
            <p className="text-sm" role="status" data-testid="phone-link-status">
              {state.phones > 0
                ? `${String(state.phones)} phone${state.phones === 1 ? '' : 's'} paired for scans.`
                : 'Waiting for a phone to scan the QR code.'}
            </p>
            <p className="text-xs text-fg-3">
              {state.phones > 0 &&
                'To resume scanning, reopen the link on the phone while online. '}
              Link ends in {minutesLeft(state.expiresAt, now)}.
            </p>
            <details className="text-xs text-fg-3">
              <summary className="cursor-pointer">Cannot scan? Show the link</summary>
              <p className="mt-1 break-all select-all" data-testid="phone-link-url">
                {state.url}
              </p>
              <p className="mt-1">
                Anyone with this link can send to this computer. Keep it private.
              </p>
            </details>
            <p className="text-xs text-fg-3">
              This link sends only barcodes and photos to this computer. To use the pharmacy app on
              another device, add it in Devices &amp; sync.
            </p>
            <div className="flex flex-wrap justify-between gap-2">
              <Button
                variant="secondary"
                data-testid="phone-link-disconnect"
                disabled={ending}
                onClick={() => {
                  setEnding(true);
                  void link.disconnect();
                }}
              >
                {ending ? 'Ending link…' : 'End phone scan link'}
              </Button>
              <Button variant="primary" onClick={onClose}>
                Done
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
